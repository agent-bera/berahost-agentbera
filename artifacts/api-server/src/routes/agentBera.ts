import http from "http";
import { Router } from "express";
import { db, agentBuildsTable, usersTable, webDeploymentsTable } from "@workspace/db";
import { and, desc, eq, inArray } from "drizzle-orm";
import { requireAny } from "../middlewares/requireAuth";
import { getPlan, isSubscriptionActive } from "../lib/subscriptions";
import { decryptGithubToken, withRequestOrigin } from "../lib/github";
import { publicUrlFor } from "../lib/publicUrl";
import { getPreview, resolvePreviewDecision } from "../lib/agentPreview";
import { runAgentBuild, runAgentEdit, planAgentBuild, requestBuildCancel } from "../lib/agentBuild";
import { listBuildActivity, countBuildActivity } from "../lib/agentBuildActivity";
import { agentBuildCreateLimit } from "../lib/agentBuildLimits";
import { replayBuildEvents, subscribeBuildEvents } from "../lib/agentBuildEvents";
import { elapsedMsBetween } from "../lib/agentActivityEvidence";
import { assertPublicUrl } from "../lib/agentExplore";
import { startWebDeployment } from "../lib/webProcess";
import { logger } from "../lib/logger";

const router = Router();
function publicUrl(slug: string) {
  return publicUrlFor(slug);
}

// Same entitlement rule as web deployments: an active subscription, with
// the plan's web-app allowance as the ceiling.
async function activeUser(userId: number) {
  const [user] = await db.select().from(usersTable).where(eq(usersTable.id, userId));
  if (!user || user.isBanned || user.deletedAt) return null;
  if (user.isAdmin) return { user, plan: { id: "admin", name: "Administrator", maxDeployments: 9999, maxBots: 9999, maxWebApps: 9999, priceKes: 0, features: ["Administrator access"] } };
  return isSubscriptionActive(user) ? { user, plan: getPlan(user.subscriptionPlan) } : null;
}

function serialize(build: any, deployment?: { slug: string; status: string } | null, req?: { protocol: string; get(name: string): string | undefined }) {
  // A build whose deployment has come up is live, even if the build's own
  // wait loop timed out before it saw the deployment running.
  const live = Boolean(deployment && deployment.status === "running");
  // URLs are rebased onto the requesting host at read time: the public
  // origin changes across redeploys, and previously minted URLs (and the
  // live check's stored URL) would otherwise point at a dead host.
  const liveCheck = build.liveCheck && typeof build.liveCheck === "object"
    ? { ...build.liveCheck, url: withRequestOrigin(build.liveCheck.url, req) }
    : build.liveCheck ?? null;
  // Real elapsed "worked for" time, from the row's own timestamps:
  // finished builds measure createdAt -> updatedAt; a build still
  // running measures createdAt -> now. The web timer uses this value
  // for finished builds instead of recomputing from clocks.
  const status = live && ["deploying", "verifying"].includes(build.status) ? "live" : build.status;
  const finished = ["live", "failed", "cancelled"].includes(status);
  return {
    id: build.id,
    prompt: build.prompt,
    name: build.name,
    status,
    error: build.error,
    plan: build.plan ?? null,
    // Only the variable NAMES are ever returned — values are secrets and
    // stay server-side (sandbox tests + the deployment's env).
    envVarKeys: build.envVars && typeof build.envVars === "object" ? Object.keys(build.envVars) : [],
    testResults: build.testResults ?? null,
    liveCheck,
    buildLog: build.buildLog ?? null,
    parentId: build.parentId ?? null,
    builtinDb: Boolean(build.builtinDb),
    apiUrl: (build as any).apiUrl ?? null,
    repoUrl: build.repoUrl,
    repoFullName: build.repoFullName,
    webDeploymentId: build.webDeploymentId,
    // Local preview (null unless the build is waiting at
    // "awaiting_preview" with a live sandbox server). The URL is the
    // API proxy path — never the sandbox port itself — rebased onto
    // the requesting host like every other public link.
    previewUrl: (build as any).previewUrl ? withRequestOrigin((build as any).previewUrl, req) : null,
    previewExpiresAt: (build as any).previewExpiresAt?.toISOString?.() ?? (build as any).previewExpiresAt ?? null,
    deploymentStatus: deployment?.status ?? null,
    publicUrl: deployment ? withRequestOrigin(publicUrl(deployment.slug), req) : null,
    createdAt: build.createdAt?.toISOString?.() ?? build.createdAt,
    updatedAt: build.updatedAt?.toISOString?.() ?? null,
    elapsedMs: elapsedMsBetween(build.createdAt, finished ? build.updatedAt : null, new Date())
  };
}

async function deploymentsById(ids: number[]) {
  if (!ids.length) return new Map<number, { slug: string; status: string }>();
  const rows = await db.select({ id: webDeploymentsTable.id, slug: webDeploymentsTable.slug, status: webDeploymentsTable.status })
    .from(webDeploymentsTable).where(inArray(webDeploymentsTable.id, ids));
  return new Map(rows.map(r => [r.id, { slug: r.slug, status: r.status }]));
}

router.get("/agent-bera/builds", requireAny("read"), async (req, res): Promise<void> => {
  const user = (req as any).user;
  const builds = await db.select().from(agentBuildsTable).where(eq(agentBuildsTable.userId, user.id)).orderBy(desc(agentBuildsTable.createdAt));
  const deps = await deploymentsById(builds.map(b => b.webDeploymentId).filter((x): x is number => typeof x === "number"));
  res.json(builds.map(b => serialize(b, b.webDeploymentId ? deps.get(b.webDeploymentId) : null, req)));
});

// Task detail: one build with its evidence count, so a client can open a
// task without listing everything.
router.get("/agent-bera/builds/:id", requireAny("read"), async (req, res): Promise<void> => {
  const user = (req as any).user;
  const id = Number(req.params.id);
  const [build] = await db.select().from(agentBuildsTable).where(and(eq(agentBuildsTable.id, id), eq(agentBuildsTable.userId, user.id)));
  if (!build) { res.status(404).json({ error: "Build not found." }); return; }
  const deps = await deploymentsById(build.webDeploymentId ? [build.webDeploymentId] : []);
  const activityCount = await countBuildActivity(build.id).catch(() => 0);
  res.json({ ...serialize(build, build.webDeploymentId ? deps.get(build.webDeploymentId) : null, req), activityCount });
});

// Activity log: the build's structured evidence rows (command + exit
// code + duration + files touched), oldest first, plus the real elapsed
// "worked for" time. This is the durable record the live stream replays
// from after a restart — the stream itself is in-process only.
router.get("/agent-bera/builds/:id/activity", requireAny("read"), async (req, res): Promise<void> => {
  const user = (req as any).user;
  const id = Number(req.params.id);
  const [build] = await db.select().from(agentBuildsTable).where(and(eq(agentBuildsTable.id, id), eq(agentBuildsTable.userId, user.id)));
  if (!build) { res.status(404).json({ error: "Build not found." }); return; }
  const activities = await listBuildActivity(build.id);
  const finished = ["live", "failed", "cancelled"].includes(build.status);
  res.json({
    buildId: build.id,
    status: build.status,
    elapsedMs: elapsedMsBetween(build.createdAt, finished ? build.updatedAt : null, new Date()),
    activities,
  });
});

// SSE auth fallback, this route only: EventSource cannot set request
// headers, so an API-key client may pass ?apiKey= — the key is copied
// into the x-api-key header BEFORE requireAny runs, and is resolved by
// the exact same lookup as the header. Session-cookie clients (the web
// app) and header clients are unaffected. Prefer the header; the query
// form exists only because EventSource gives no other way to send a key.
function sseApiKeyFallback(req: any, _res: any, next: () => void): void {
  const q = req.query?.apiKey;
  if (!req.session?.userId && !req.headers["x-api-key"] && !req.headers["authorization"] && typeof q === "string" && q) {
    req.headers["x-api-key"] = q;
  }
  next();
}

// Live event stream (SSE): plan, command started/finished with exit
// code, file read/written, test/build results, error, publish, deploy,
// live URL — emitted as the agent does them, not polled. Reconnect
// resume: pass ?lastEventId=<id> (or the Last-Event-ID header, which
// EventSource sends automatically) and the server replays buffered
// events with a higher id before streaming live ones. A 15s heartbeat
// comment keeps idle connections and proxies from closing the stream.
// Auth: session cookie, x-api-key / Authorization: Bearer header, or
// ?apiKey= (see sseApiKeyFallback). Scope: read.
router.get("/agent-bera/builds/:id/events", sseApiKeyFallback, requireAny("read"), async (req, res): Promise<void> => {
  const user = (req as any).user;
  const id = Number(req.params.id);
  const [build] = await db.select().from(agentBuildsTable).where(and(eq(agentBuildsTable.id, id), eq(agentBuildsTable.userId, user.id)));
  if (!build) { res.status(404).json({ error: "Build not found." }); return; }
  const rawLast = (req.query as any)?.lastEventId ?? req.headers["last-event-id"];
  const lastEventId = Number(Array.isArray(rawLast) ? rawLast[0] : rawLast);
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  const send = (event: { id: number; type: string; data: Record<string, unknown> }) => {
    res.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify({ buildId: id, ...event.data })}\n\n`);
  };
  // Resume: replay what this process buffered after the client's last id.
  for (const event of replayBuildEvents(id, Number.isFinite(lastEventId) ? lastEventId : 0)) send(event);
  // Snapshot: a fresh subscriber with nothing buffered still learns the
  // current state immediately instead of waiting for the next step.
  // Sent directly (not published): it is a read-time snapshot, not a
  // recorded step, so it must not enter the replay buffer.
  if (!Number.isFinite(lastEventId) || lastEventId <= 0) {
    send({ id: 0, type: "status", data: { status: build.status, snapshot: true } });
  }
  const unsubscribe = subscribeBuildEvents(id, (event) => {
    try { send(event); } catch { /* client gone — close handler cleans up */ }
  });
  const heartbeat = setInterval(() => {
    try { res.write(": heartbeat\n\n"); } catch { /* client gone */ }
  }, 15000);
  req.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
});

// Shared env-var validation: an object of KEY: value pairs, names like
// shell identifiers, values capped. Returns null + message on bad input.
function validateEnvVars(raw: unknown): { envVars: Record<string, string> } | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "envVars must be an object of KEY: value pairs." };
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 30) return { error: "At most 30 environment variables per build." };
  const envVars: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key)) return { error: `Invalid environment variable name: ${key}` };
    if (typeof value !== "string" || value.length > 4096) return { error: `Invalid value for ${key} — values are text up to 4,096 characters.` };
    envVars[key] = value;
  }
  return { envVars };
}

router.post("/agent-bera/builds", requireAny("write"), agentBuildCreateLimit, async (req, res): Promise<void> => {
  const user = (req as any).user;
  const entitlement = await activeUser(user.id);
  if (!entitlement) { res.status(402).json({ error: "An active monthly subscription is required before Agent Bera can build for you." }); return; }
  const prompt = String(req.body?.prompt || "").trim();
  if (prompt.length < 8) { res.status(400).json({ error: "Describe the website you want in a sentence or two." }); return; }
  if (prompt.length > 2000) { res.status(400).json({ error: "That description is too long — keep it under 2,000 characters." }); return; }
  const token = decryptGithubToken(entitlement.user.githubAccessTokenEncrypted);
  if (!token) { res.status(409).json({ error: "Connect GitHub first — Agent Bera publishes the site it builds to your GitHub account.", code: "GITHUB_NOT_CONNECTED" }); return; }

  // Capacity: finished deployments plus builds already in flight must stay
  // within the plan's web-app allowance — a build becomes a deployment.
  // Awaiting-confirmation builds reserve a slot too: confirming one
  // immediately becomes a deployment.
  const existing = await db.select({ id: webDeploymentsTable.id }).from(webDeploymentsTable).where(eq(webDeploymentsTable.userId, user.id));
  const inFlight = await db.select({ id: agentBuildsTable.id }).from(agentBuildsTable)
    .where(and(eq(agentBuildsTable.userId, user.id), inArray(agentBuildsTable.status, ["awaiting_confirm", "planning", "generating", "testing", "publishing", "deploying", "verifying"])));
  if (existing.length + inFlight.length >= entitlement.plan.maxWebApps) {
    res.status(403).json({ error: `${entitlement.plan.name} supports up to ${entitlement.plan.maxWebApps} web apps.`, limit: entitlement.plan.maxWebApps });
    return;
  }

  // Optional environment variables for the built app (e.g. DATABASE_URL).
  // The agent plans and codes around the variable NAMES; the values are
  // passed to the sandbox endpoint tests and stored on the deployment,
  // and are never returned by the API again.
  let envVars: Record<string, string> = {};
  if (req.body?.envVars !== undefined) {
    const checked = validateEnvVars(req.body.envVars);
    if ("error" in checked) { res.status(400).json({ error: checked.error }); return; }
    envVars = checked.envVars;
  }
  const builtinDb = req.body?.useBuiltinDb === true;
  if (builtinDb && envVars.DATABASE_URL) { res.status(400).json({ error: "Choose either a built-in database or your own DATABASE_URL, not both." }); return; }
  let apiUrl: string | null = null;
  if (req.body?.apiUrl !== undefined && String(req.body.apiUrl).trim() !== "") {
    try { apiUrl = (await assertPublicUrl(String(req.body.apiUrl))).toString(); }
    catch (e: any) { res.status(400).json({ error: e?.message || "That API URL cannot be used." }); return; }
  }

  const name = prompt.replace(/\s+/g, " ").slice(0, 60);
  // Confirm-first: a build is NOT executed on creation unless the caller
  // explicitly confirms it (confirm: true — the caller's own approval,
  // e.g. an automation that already showed the user the plan). The
  // default path plans only and stops at "awaiting_confirm": the user
  // reads the plan (resources + endpoints) and confirms with
  // POST /builds/:id/confirm before anything is generated, tested,
  // published to GitHub or deployed. Nothing destructive happens
  // before that confirmation.
  const confirmed = req.body?.confirm === true;
  const [build] = await db.insert(agentBuildsTable).values({ userId: user.id, prompt, name, status: confirmed ? "planning" : "awaiting_confirm", envVars, builtinDb, apiUrl } as any).returning();
  if (confirmed) {
    runAgentBuild(build.id).catch((err) => logger.error({ err, buildId: build.id }, "Agent Bera build crashed"));
  } else {
    planAgentBuild(build.id).catch((err) => logger.error({ err, buildId: build.id }, "Agent Bera plan-only run crashed"));
  }
  res.status(202).json(serialize(build, null, req));
});

// Confirm a planned build: the user has read the stored plan and
// approves the full run — generate, test, publish to GitHub, deploy,
// live-check — executing the confirmed plan exactly as stored.
router.post("/agent-bera/builds/:id/confirm", requireAny("write"), async (req, res): Promise<void> => {
  const user = (req as any).user;
  const id = Number(req.params.id);
  const [build] = await db.select().from(agentBuildsTable).where(and(eq(agentBuildsTable.id, id), eq(agentBuildsTable.userId, user.id)));
  if (!build) { res.status(404).json({ error: "Build not found." }); return; }
  if (build.status !== "awaiting_confirm") { res.status(400).json({ error: `Only a build waiting for confirmation can be confirmed (this one is "${build.status}").` }); return; }
  const entitlement = await activeUser(user.id);
  if (!entitlement) { res.status(402).json({ error: "An active monthly subscription is required before Agent Bera can build for you." }); return; }
  const token = decryptGithubToken(entitlement.user.githubAccessTokenEncrypted);
  if (!token) { res.status(409).json({ error: "Connect GitHub first — Agent Bera publishes the site it builds to your GitHub account.", code: "GITHUB_NOT_CONNECTED" }); return; }
  const [updated] = await db.update(agentBuildsTable).set({ status: "planning", updatedAt: new Date() }).where(eq(agentBuildsTable.id, id)).returning();
  runAgentBuild(id, { reusePlan: true }).catch((err) => logger.error({ err, buildId: id }, "Agent Bera build crashed"));
  res.status(202).json(serialize(updated, null, req));
});

// Publish a build that is waiting at its local preview: the user has
// opened the preview, is happy with it, and approves sending it to
// GitHub + deploying it. The waiting pipeline resumes at the publish
// step; the preview server is stopped as it resumes. A build whose
// preview already expired reports 409 — retry it to preview again.
router.post("/agent-bera/builds/:id/publish", requireAny("write"), async (req, res): Promise<void> => {
  const user = (req as any).user;
  const id = Number(req.params.id);
  const [build] = await db.select().from(agentBuildsTable).where(and(eq(agentBuildsTable.id, id), eq(agentBuildsTable.userId, user.id)));
  if (!build) { res.status(404).json({ error: "Build not found." }); return; }
  if (build.status !== "awaiting_preview") { res.status(400).json({ error: `Only a build waiting at its local preview can be published (this one is "${build.status}").` }); return; }
  if (!getPreview(id)) { res.status(409).json({ error: "The local preview has expired — nothing was published. Retry the build to preview it again." }); return; }
  const entitlement = await activeUser(user.id);
  if (!entitlement) { res.status(402).json({ error: "An active monthly subscription is required before Agent Bera can publish." }); return; }
  const token = decryptGithubToken(entitlement.user.githubAccessTokenEncrypted);
  if (!token) { res.status(409).json({ error: "Connect GitHub first — Agent Bera publishes the site it builds to your GitHub account.", code: "GITHUB_NOT_CONNECTED" }); return; }
  resolvePreviewDecision(id, "publish");
  const [updated] = await db.select().from(agentBuildsTable).where(eq(agentBuildsTable.id, id));
  res.status(202).json(serialize(updated, null, req));
});

// Local preview proxy: GET /agent-bera/builds/:id/preview[/...] serves
// the build's still-running sandbox server through the API, so the user
// opens the app in their browser without ever learning (or reaching)
// the sandbox port. Only the build's owner, only while the preview is
// live — after publish / cancel / expiry this is a 404. The sandbox
// runs generated code with a scrubbed environment, and the proxy only
// ever dials the registered localhost port for this build (never a
// user-supplied host), so it cannot be used as an open proxy.
router.use("/agent-bera/builds/:id/preview", sseApiKeyFallback, requireAny("read"), (req, res): void => {
  const user = (req as any).user;
  const id = Number(req.params.id);
  void (async () => {
    const [build] = await db.select().from(agentBuildsTable).where(and(eq(agentBuildsTable.id, id), eq(agentBuildsTable.userId, user.id)));
    if (!build) { res.status(404).json({ error: "Build not found." }); return; }
    const preview = getPreview(id);
    if (!preview) { res.status(404).json({ error: "No local preview is running for this build — it may have expired, or the build already moved on to publishing." }); return; }
    const subpath = (req.url && req.url !== "" ? req.url : "/").split("?")[0] || "/";
    const query = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "";
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v !== "string") continue;
      const lk = k.toLowerCase();
      if (["host", "connection", "content-length"].includes(lk)) continue;
      headers[lk] = v;
    }
    const upstream = http.request(
      { host: "127.0.0.1", port: preview.port, path: subpath + query, method: req.method, headers },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers as Record<string, string>);
        upRes.pipe(res);
      },
    );
    upstream.on("error", () => {
      if (!res.headersSent) res.status(502).json({ error: "The preview server stopped responding." });
      else res.end();
    });
    req.pipe(upstream);
  })().catch(() => {
    if (!res.headersSent) res.status(500).json({ error: "Could not load the preview." });
  });
});

// Cancel a build. Awaiting confirmation: finalised at once — nothing was
// ever built, published or deployed. In flight: the pipeline is flagged
// and stops at its next stage boundary (before the next side effect),
// finalising itself as "cancelled"; the row reports "cancelling" until
// then. A live or already-finished build cannot be cancelled.
router.post("/agent-bera/builds/:id/cancel", requireAny("write"), async (req, res): Promise<void> => {
  const user = (req as any).user;
  const id = Number(req.params.id);
  const [build] = await db.select().from(agentBuildsTable).where(and(eq(agentBuildsTable.id, id), eq(agentBuildsTable.userId, user.id)));
  if (!build) { res.status(404).json({ error: "Build not found." }); return; }
  if (build.status === "awaiting_confirm") {
    const [updated] = await db.update(agentBuildsTable).set({ status: "cancelled", error: "Cancelled before confirmation — nothing was built, published or deployed.", updatedAt: new Date() }).where(eq(agentBuildsTable.id, id)).returning();
    res.json(serialize(updated, null, req));
    return;
  }
  if (build.status === "awaiting_preview") {
    // The pipeline is parked waiting on the preview decision — resolve
    // it as cancelled so it stops (and kills the preview server)
    // instead of waiting out the 30-minute TTL. Finalised directly
    // (not "cancelling"): if the platform restarted since the preview
    // started, no pipeline is waiting to finalise it, and the build
    // must not be left stuck — cancel then retry is the recovery path.
    resolvePreviewDecision(id, "cancel");
    const [updated] = await db.update(agentBuildsTable).set({ status: "cancelled", error: "Cancelled at the local preview — nothing was published or deployed.", previewUrl: null, previewExpiresAt: null, updatedAt: new Date() }).where(eq(agentBuildsTable.id, id)).returning();
    res.json(serialize(updated, null, req));
    return;
  }
  if (!["planning", "generating", "testing", "publishing", "deploying", "verifying", "cancelling"].includes(build.status)) {
    res.status(400).json({ error: `A build in state "${build.status}" cannot be cancelled.` });
    return;
  }
  requestBuildCancel(id);
  const [updated] = await db.update(agentBuildsTable).set({ status: "cancelling", updatedAt: new Date() }).where(eq(agentBuildsTable.id, id)).returning();
  res.json(serialize(updated, null, req));
});

// Edit an existing live app in place. The edit is its own build row
// (parentId -> the original) that reuses the original's repo, deployment,
// plan and env vars; runAgentEdit applies the same test gate before
// anything is pushed.
router.post("/agent-bera/builds/:id/edit", requireAny("write"), async (req, res): Promise<void> => {
  const user = (req as any).user;
  const entitlement = await activeUser(user.id);
  if (!entitlement) { res.status(402).json({ error: "An active monthly subscription is required before Agent Bera can edit for you." }); return; }
  const instruction = String(req.body?.instruction || "").trim();
  if (instruction.length < 3) { res.status(400).json({ error: "Describe the change you want in a sentence." }); return; }
  if (instruction.length > 1000) { res.status(400).json({ error: "That instruction is too long — keep it under 1,000 characters." }); return; }
  const token = decryptGithubToken(entitlement.user.githubAccessTokenEncrypted);
  if (!token) { res.status(409).json({ error: "Connect GitHub first — Agent Bera updates the app in your GitHub account.", code: "GITHUB_NOT_CONNECTED" }); return; }
  const parentId = Number(req.params.id);
  const [parent] = await db.select().from(agentBuildsTable).where(and(eq(agentBuildsTable.id, parentId), eq(agentBuildsTable.userId, user.id)));
  if (!parent) { res.status(404).json({ error: "Build not found." }); return; }
  const root = parent.parentId ? await db.select().from(agentBuildsTable).where(eq(agentBuildsTable.id, parent.parentId)).then(r => r[0]) : parent;
  if (!root?.repoFullName || !root.webDeploymentId) { res.status(409).json({ error: "This app is not live yet — only a live app can be edited." }); return; }
  const [edit] = await db.insert(agentBuildsTable).values({
    userId: user.id,
    prompt: instruction,
    name: root.name,
    status: "planning",
    parentId: root.id,
    plan: root.plan as any,
    envVars: root.envVars as any,
    builtinDb: root.builtinDb,
    apiUrl: (root as any).apiUrl ?? null,
    repoUrl: root.repoUrl,
    repoFullName: root.repoFullName,
    webDeploymentId: root.webDeploymentId
  }).returning();
  runAgentEdit(edit.id).catch((err) => logger.error({ err, buildId: edit.id }, "Agent Bera edit crashed"));
  res.status(202).json(serialize(edit, null, req));
});

// Replace a live app's environment variables and restart it with the new
// set. Values are write-only: the response carries names only, like every
// other build response. The built-in DATABASE_URL (when the app has one)
// is platform-managed and cannot be removed here.
router.patch("/agent-bera/builds/:id/env", requireAny("write"), async (req, res): Promise<void> => {
  const user = (req as any).user;
  const entitlement = await activeUser(user.id);
  if (!entitlement) { res.status(402).json({ error: "An active monthly subscription is required to change an app's variables." }); return; }
  const checked = validateEnvVars(req.body?.envVars);
  if ("error" in checked) { res.status(400).json({ error: checked.error }); return; }
  const id = Number(req.params.id);
  const [build] = await db.select().from(agentBuildsTable).where(and(eq(agentBuildsTable.id, id), eq(agentBuildsTable.userId, user.id)));
  if (!build) { res.status(404).json({ error: "Build not found." }); return; }
  const root = build.parentId ? await db.select().from(agentBuildsTable).where(eq(agentBuildsTable.id, build.parentId)).then(r => r[0]) : build;
  if (!root?.webDeploymentId) { res.status(409).json({ error: "This app has no deployment yet — variables are set when it is built." }); return; }
  const next: Record<string, string> = { ...checked.envVars };
  const current = root.envVars && typeof root.envVars === "object" ? root.envVars as Record<string, string> : {};
  if (root.builtinDb && current.DATABASE_URL && !next.DATABASE_URL) next.DATABASE_URL = current.DATABASE_URL;
  if ((root as any).apiUrl) next.EXTERNAL_API_URL = String((root as any).apiUrl);
  await db.update(agentBuildsTable).set({ envVars: next, updatedAt: new Date() }).where(eq(agentBuildsTable.id, root.id));
  await db.update(webDeploymentsTable).set({ envVars: next, status: "queued", updatedAt: new Date() }).where(eq(webDeploymentsTable.id, root.webDeploymentId));
  startWebDeployment(root.webDeploymentId).catch((err) => logger.error({ err, webDeploymentId: root.webDeploymentId }, "Agent Bera env-change restart failed"));
  const [updated] = await db.select().from(agentBuildsTable).where(eq(agentBuildsTable.id, root.id));
  const [dep] = await db.select({ slug: webDeploymentsTable.slug, status: webDeploymentsTable.status }).from(webDeploymentsTable).where(eq(webDeploymentsTable.id, root.webDeploymentId));
  res.json(serialize(updated, dep ?? null, req));
});

// Redeploy an app that is already published: the same fresh clone +
// install + restart the web-deployments Start button performs, driven
// from the build card. No new repository is created and no new
// deployment row — the build's existing deployment is re-cloned from
// its repository as it stands now, so repo changes (an Agent Bera edit,
// or a fix pushed to GitHub directly) go live with one click.
router.post("/agent-bera/builds/:id/redeploy", requireAny("write"), async (req, res): Promise<void> => {
  const user = (req as any).user;
  const id = Number(req.params.id);
  const [build] = await db.select().from(agentBuildsTable).where(and(eq(agentBuildsTable.id, id), eq(agentBuildsTable.userId, user.id)));
  if (!build) { res.status(404).json({ error: "Build not found." }); return; }
  if (!build.webDeploymentId) { res.status(400).json({ error: "This build has no deployment yet — there is nothing to redeploy." }); return; }
  const entitlement = await activeUser(user.id);
  if (!entitlement) { res.status(402).json({ error: "Your subscription is inactive. Renew to redeploy this app." }); return; }
  await db.update(webDeploymentsTable).set({ expiresAt: entitlement.user.subscriptionExpiresAt, status: "queued", updatedAt: new Date() }).where(eq(webDeploymentsTable.id, build.webDeploymentId));
  startWebDeployment(build.webDeploymentId).catch((err) => logger.error({ err, webDeploymentId: build.webDeploymentId }, "Agent Bera redeploy failed"));
  const [updated] = await db.select().from(agentBuildsTable).where(eq(agentBuildsTable.id, id));
  const [dep] = await db.select({ slug: webDeploymentsTable.slug, status: webDeploymentsTable.status }).from(webDeploymentsTable).where(eq(webDeploymentsTable.id, build.webDeploymentId));
  res.json(serialize(updated, dep ?? null, req));
});

// Retry a build that failed — or was cancelled — BEFORE anything was
// published (the pre-publish gate stopped it, or the user cancelled it):
// the SAME build row goes back through the pipeline, so repeated
// attempts stop piling up new cards, and a repository is only ever
// created by the run that passes. A build that already published has a
// repo — it is changed with Edit and restarted with Redeploy, never
// retried. A cancelled build that already has a plan reuses it. The
// previous attempt's log is kept, with a separator line marking the new
// attempt; runAgentBuild appends below it.
router.post("/agent-bera/builds/:id/retry", requireAny("write"), async (req, res): Promise<void> => {
  const user = (req as any).user;
  const id = Number(req.params.id);
  const [build] = await db.select().from(agentBuildsTable).where(and(eq(agentBuildsTable.id, id), eq(agentBuildsTable.userId, user.id)));
  if (!build) { res.status(404).json({ error: "Build not found." }); return; }
  if (build.status !== "failed" && build.status !== "cancelled") { res.status(400).json({ error: "Only a failed or cancelled build can be retried." }); return; }
  if (build.repoUrl) { res.status(400).json({ error: "This build already published a repository — use Edit to change it or Redeploy to restart it." }); return; }
  const entitlement = await activeUser(user.id);
  if (!entitlement) { res.status(402).json({ error: "An active monthly subscription is required before Agent Bera can retry this build." }); return; }
  const buildLog = `${build.buildLog ? `${build.buildLog}\n` : ""}— Retry requested —`;
  const [updated] = await db.update(agentBuildsTable).set({
    status: "planning",
    error: null,
    testResults: null,
    liveCheck: null,
    buildLog,
    updatedAt: new Date()
  }).where(eq(agentBuildsTable.id, id)).returning();
  runAgentBuild(id, { reusePlan: Boolean(build.plan) }).catch((err) => logger.error({ err, buildId: id }, "Agent Bera build crashed"));
  res.status(202).json(serialize(updated, null, req));
});

export default router;
