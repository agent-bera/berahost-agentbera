import crypto from "crypto";
import fs from "fs/promises";
import path from "path";
import { db, agentBuildsTable, usersTable, webDeploymentsTable } from "@workspace/db";
import { eq, desc, isNull, ne, and } from "drizzle-orm";
import { createGithubRepositoryWithRetry, createRepositoryFile, getRepositoryFile, upsertRepositoryFile, decryptGithubToken, githubRepoUrl } from "./github";
import { publicUrlFor, publicBaseUrl } from "./publicUrl";
import { startPreview, stopPreview, getPreview, waitPreviewDecision, previewPath, type PreviewDecision } from "./agentPreview";
import { planProject, planProjectCompact, assessPlanCoverage, generateProjectFiles, repairBackendServer, repairSyntaxWindow, syntaxErrorLine, repairFrontend, editProjectFiles, ensurePlatformWiring, ensurePlannedRoutes, GENERATED_STORE, slugify, type AgentProjectPlan } from "./agentAi";
import { writeProjectFiles, testProject, runLiveCheck, type TestReport, type LiveCheckReport } from "./agentTest";
import { provisionBuiltinDb } from "./agentDb";
import { exploreExternalApi, type ExploredApi } from "./agentExplore";
import { generateSlug, startWebDeployment } from "./webProcess";
import { logger } from "./logger";
import { recordBuildActivity, ensureBuildWorkspace, buildWorkspaceRoot } from "./agentBuildActivity";
import { publishBuildEvent } from "./agentBuildEvents";
import type { GateEvidence } from "./agentActivityEvidence";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// Mint-time public URL for a deployment slug — see ./publicUrl: never a
// *.run.app backend origin, defaults to the current managed host.
export { publicUrlFor };

async function setBuild(id: number, patch: Record<string, any>): Promise<void> {
  await db.update(agentBuildsTable).set({ ...patch, updatedAt: new Date() }).where(eq(agentBuildsTable.id, id)).catch(() => {});
  // Every status transition is also a live-stream event, so SSE clients
  // learn about it the moment it is persisted — no polling.
  if (patch && typeof patch.status === "string") {
    publishBuildEvent(id, { type: "status", data: { status: patch.status } });
  }
}

function failureSummary(report: TestReport): string {
  return report.results.filter(r => !r.ok).map(r => `${r.name}: ${r.detail}`).join("\n") + "\n" + report.log;
}

// --- Cancellation ----------------------------------------------------------
// POST /agent-bera/builds/:id/cancel marks a build here (and persists
// status "cancelling"); the pipeline checks the flag at every stage
// boundary and stops before the next side effect — nothing is published
// or deployed after a cancel. A build cancelled while awaiting
// confirmation never starts at all (the route finalises it directly).
const cancelledBuilds = new Set<number>();

export function requestBuildCancel(buildId: number): void {
  cancelledBuilds.add(buildId);
}

export function clearBuildCancel(buildId: number): void {
  cancelledBuilds.delete(buildId);
}

class BuildCancelledError extends Error {
  constructor() { super("Cancelled by you before this step ran — nothing after the cancel point was published or deployed."); this.name = "BuildCancelledError"; }
}

function throwIfCancelled(buildId: number): void {
  if (cancelledBuilds.has(buildId)) throw new BuildCancelledError();
}

// --- Activity evidence -----------------------------------------------------
// One GateEvidence collector per test-gate run: every shell command the
// gate runs (node --check, npm install, smoke-load) is streamed live as
// a command.finished event the moment it exits, and the whole set is
// persisted on the build's activity row when the gate returns.
function gateEvidence(buildId: number): GateEvidence {
  return {
    commands: [],
    onCommand: (cmd) => {
      publishBuildEvent(buildId, {
        type: "command.finished",
        data: { command: cmd.command, exitCode: cmd.exitCode, durationMs: cmd.durationMs, timedOut: cmd.timedOut ?? false },
      });
    },
  };
}

async function recordGate(
  buildId: number,
  userId: number,
  label: string,
  report: TestReport,
  evidence: GateEvidence,
  durationMs: number,
  envVars: Record<string, string>,
): Promise<void> {
  const passed = report.results.filter(r => r.ok).length;
  await recordBuildActivity(buildId, userId, {
    kind: "test",
    label,
    detail: `${passed}/${report.results.length} checks passed` +
      (report.ok ? "" : ` — failing: ${report.results.filter(r => !r.ok).map(r => r.name).join(", ")}`),
    commands: evidence.commands,
    durationMs,
    ok: report.ok,
  }, envVars);
}

// --- Planning (shared by the full run and the confirm-first plan run) ------
// Plan + integrity guard: when the planner's JSON is too long for one AI
// reply it truncates, parsing fails, and planProject falls back to a
// one-resource keyword guess; on a multi-resource request the build then
// generates the WRONG app (seen live, builds 10/11). The guard compares
// the plan against the resources the prompt itself demands, re-plans once
// in a compact format, and throws if the plan still falls short.
async function runPlanning(
  prompt: string,
  envKeys: string[],
  planContext: { history?: string; externalApi?: { url: string; excerpt: string } },
  note: (line: string) => Promise<void>,
): Promise<AgentProjectPlan> {
  let plan: AgentProjectPlan = await planProject(prompt, envKeys, planContext);
  let coverage = assessPlanCoverage(plan, prompt);
  if (coverage.incomplete) {
    const coveredText = coverage.covered.length ? coverage.covered.join(", ") : (plan.resources.map(r => r.name).join(", ") || "nothing");
    await note(`Plan check: the first plan only covered ${coveredText}; the request also requires ${coverage.missing.join(", ")}. Re-planning with a compact plan format…`);
    plan = await planProjectCompact(prompt, coverage.demanded, envKeys, planContext);
    coverage = assessPlanCoverage(plan, prompt);
    if (coverage.incomplete) {
      const stillCovered = coverage.covered.length ? coverage.covered.join(", ") : (plan.resources.map(r => r.name).join(", ") || "part of the request");
      await note(`Plan check: the compact plan still does not cover ${coverage.missing.join(", ")} — stopping at planning`);
      throw new Error(`The planner could only cover ${stillCovered}, but this app also needs ${coverage.missing.join(", ")}, so the build was stopped at planning instead of generating the wrong app. Try splitting the request or rephrasing it.`);
    }
  }
  return plan;
}

// Fix S: apply ensurePlannedRoutes to a file set and log what the
// platform completed. Returns the (possibly new) server.js content;
// call sites assign it exactly where they assign the wiring layer's
// output for the page. Idempotent — an already-treated server adds
// nothing and logs nothing.
async function applyPlannedRoutes(files: Record<string, string>, plan: AgentProjectPlan, note: (line: string) => Promise<void>): Promise<string> {
  const completed = ensurePlannedRoutes(files, plan);
  if (completed.added.length) {
    await note(`Platform completed ${completed.added.length} missing API route(s) with canonical handlers: ${completed.added.join(", ")}`);
  }
  return completed.files["server.js"];
}

function envOf(build: any): Record<string, string> {
  return build.envVars && typeof build.envVars === "object" && !Array.isArray(build.envVars) ? build.envVars as Record<string, string> : {};
}

// Wait until a deployment reports running; returns its slug, or null when
// it is still starting after the wait (the build then stays "deploying").
async function waitForDeployment(deploymentId: number, timeoutMs = 300000): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(6000);
    const [dep] = await db.select({ status: webDeploymentsTable.status, slug: webDeploymentsTable.slug }).from(webDeploymentsTable).where(eq(webDeploymentsTable.id, deploymentId));
    if (!dep) return null;
    if (dep.status === "running") return dep.slug;
    if (["failed", "crashed", "stopped"].includes(dep.status)) {
      throw new Error("The app passed its endpoint tests and was published, but its BeraHost deployment failed to start. Open the deployment to see its build log.");
    }
  }
  return null;
}

async function restartDeployment(deploymentId: number): Promise<void> {
  await db.update(webDeploymentsTable).set({ status: "queued", updatedAt: new Date() }).where(eq(webDeploymentsTable.id, deploymentId));
  startWebDeployment(deploymentId).catch((err) => logger.error({ err, webDeploymentId: deploymentId }, "Agent Bera web deployment restart failed"));
}

function liveFailureText(live: LiveCheckReport): string {
  const parts = live.checks.filter(c => !c.ok).map(c => `${c.name}: ${c.detail}`);
  if (live.browser.consoleErrors?.length) parts.push(`Browser console errors: ${live.browser.consoleErrors.join(" | ")}`);
  if (live.browser.flow && !live.browser.flow.ok) parts.push(`Browser interaction: ${live.browser.flow.detail}`);
  if (live.browser.vision && live.browser.vision.ok === false) parts.push(`Vision check: ${live.browser.vision.issues.join("; ") || live.browser.vision.detail}`);
  return parts.join("\n") || "The live check failed without a specific failing check.";
}

type VerifyCtx = {
  buildId: number;
  userId: number;
  prompt: string;
  plan: AgentProjectPlan;
  envVars: Record<string, string>;
  token: string;
  repoFullName: string;
  deploymentId: number;
  files: Record<string, string>;
  note: (line: string) => Promise<void>;
};

// Post-deploy verification with ONE repair attempt: when the live check
// fails, the backend is repaired against the live failures, the repair
// must pass the same sandbox gate as a fresh build, and only then is it
// pushed to the repo and redeployed. A repair that fails the gate changes
// nothing — the original live check stays on the build, honestly.
async function verifyWithRepair(ctx: VerifyCtx, slug: string): Promise<LiveCheckReport> {
  const url = publicUrlFor(slug);
  // Give the proxy a moment to route the freshly started app.
  await sleep(5000);
  let live = await runLiveCheck(url, ctx.plan.endpoints);
  if (live.ok) return live;
  await ctx.note(`Live check failed at ${url} — attempting one post-deploy repair`);
  let tmpDir: string | null = null;
  try {
    const repaired = await repairBackendServer(ctx.prompt, ctx.plan, ctx.files["server.js"], "The app is DEPLOYED and live, but its live verification failed:\n" + liveFailureText(live), Object.keys(ctx.envVars));
    const candidate = { ...ctx.files, "server.js": repaired };
    const wsRoot = await ensureBuildWorkspace(ctx.userId, ctx.buildId);
    tmpDir = path.join(wsRoot, "live-repair");
    await fs.mkdir(tmpDir, { recursive: true });
    await writeProjectFiles(tmpDir, candidate);
    const repairEvidence = gateEvidence(ctx.buildId);
    const repairStarted = Date.now();
    const gate = await testProject(tmpDir, candidate, ctx.plan.endpoints, ctx.envVars, ctx.plan, { evidence: repairEvidence });
    await recordGate(ctx.buildId, ctx.userId, "Endpoint tests (post-deploy repair)", gate, repairEvidence, Date.now() - repairStarted, ctx.envVars);
    if (!gate.ok) {
      await ctx.note("Post-deploy repair did not pass the endpoint tests, so the live app was left unchanged");
      return live;
    }
    await upsertRepositoryFile(ctx.token, ctx.repoFullName, "server.js", repaired, "Fix live verification failures (Agent Bera post-deploy repair)");
    ctx.files["server.js"] = repaired;
    await ctx.note("Post-deploy repair passed its tests — redeploying");
    await restartDeployment(ctx.deploymentId);
    const slug2 = await waitForDeployment(ctx.deploymentId);
    if (!slug2) return live;
    await sleep(5000);
    live = await runLiveCheck(publicUrlFor(slug2), ctx.plan.endpoints);
    await ctx.note(live.ok ? `Live check passed after repair at ${publicUrlFor(slug2)}` : "Live check still reports problems after the repair — see the build card");
    return live;
  } catch (e: any) {
    await ctx.note(`Post-deploy repair could not run: ${String(e?.message || e)}`);
    return live;
  } finally {
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

// The full Agent Bera pipeline:
// plan -> generate a full-stack project (Express backend + API-driven
// frontend, reviewer pass included) -> TEST it in a sandbox (syntax,
// install, boot, every planned API endpoint) with a repair loop -> only
// then publish to a NEW repo in the user's own GitHub account -> deploy
// as a web deployment the user owns -> verify the live URL (HTTP + API +
// real browser), repairing once after deploy if verification fails.
// With opts.reusePlan the confirmed plan stored on the build row is
// executed as-is (the confirm-first flow: planAgentBuild planned it and
// the user approved it); otherwise the pipeline plans from the prompt.
export async function runAgentBuild(buildId: number, opts?: { reusePlan?: boolean }): Promise<void> {
  const [build] = await db.select().from(agentBuildsTable).where(eq(agentBuildsTable.id, buildId));
  if (!build) return;
  const reusePlan = opts?.reusePlan === true && !!build.plan;
  // Seed the log from the row: a fresh build has none, but a RETRY
  // (routes/agentBera.ts) deliberately keeps the previous attempt's log
  // — separator line included — and this run appends below it instead
  // of wiping it with the first note.
  const lines: string[] = build.buildLog ? String(build.buildLog).split("\n") : [];
  const note = async (line: string) => { lines.push(`[${new Date().toISOString()}] ${line}`); await setBuild(buildId, { buildLog: lines.join("\n") }); };
  let tmpDir: string | null = null;
  try {
    const [user] = await db.select().from(usersTable).where(eq(usersTable.id, build.userId));
    const token = decryptGithubToken(user?.githubAccessTokenEncrypted);
    if (!user || !token) throw new Error("GitHub is not connected for this account. Connect GitHub, then start the build again.");

    // The user's environment variables for this app (e.g. DATABASE_URL).
    // The agent plans and codes around the NAMES; the values go to the
    // sandbox tests and the deployment, and are never logged or returned.
    const envVars: Record<string, string> = envOf(build);

    // Built-in database: provision an isolated Postgres role + schema in
    // the platform cluster and use its connection string as DATABASE_URL.
    if ((build as any).builtinDb && !envVars.DATABASE_URL) {
      const provisioned = await provisionBuiltinDb(buildId);
      if (provisioned) {
        envVars.DATABASE_URL = provisioned.connectionString;
        await setBuild(buildId, { envVars });
        await note("Built-in database provisioned (isolated Postgres schema for this app)");
      }
    }
    // Memory: the user's earlier apps, so a request like "like my
    // coffee app, but for a salon" plans against what they already have.
    let history: string | undefined;
    try {
      const past = await db.select({ prompt: agentBuildsTable.prompt, plan: agentBuildsTable.plan, status: agentBuildsTable.status })
        .from(agentBuildsTable)
        .where(and(eq(agentBuildsTable.userId, build.userId), isNull(agentBuildsTable.parentId), ne(agentBuildsTable.id, buildId)))
        .orderBy(desc(agentBuildsTable.id)).limit(8);
      const lines = past.filter(b => b.plan).map(b => {
        const pl = b.plan as AgentProjectPlan;
        return `- "${pl.appName}" (${b.status}): ${pl.summary} Resources: ${pl.resources.map(r => r.name).join(", ") || pl.resource}.`;
      });
      if (lines.length) history = lines.join("\n");
    } catch { /* memory is an aid, never a blocker */ }

    // External API: explore what the user pointed at BEFORE planning,
    // so the plan and the code are built against what it really returns.
    let explored: ExploredApi | undefined;
    if ((build as any).apiUrl) {
      explored = await exploreExternalApi(String((build as any).apiUrl));
      envVars.EXTERNAL_API_URL = String((build as any).apiUrl);
      await note(`Explored the external API at ${explored.url} — HTTP ${explored.status}, ${explored.contentType || "unknown type"}, learned from ${explored.probed.length} URL(s)`);
    }
    const envKeys = Object.keys(envVars);

    // 1. Plan — or reuse the plan the user already confirmed (the
    // confirm-first flow). A reused plan is executed exactly as
    // approved; it is never re-planned.
    await setBuild(buildId, { status: "planning" });
    throwIfCancelled(buildId);
    let plan: AgentProjectPlan;
    if (reusePlan) {
      plan = build.plan as AgentProjectPlan;
      await setBuild(buildId, { name: plan.appName || build.name });
      await note(`Plan confirmed: ${plan.appName} — ${plan.resources.length} resource(s), ${plan.endpoints.length} API endpoints (${plan.endpoints.map(e => `${e.method} ${e.path}`).join(", ")})`);
    } else {
      const planContext = { history, externalApi: explored ? { url: explored.url, excerpt: explored.excerpt } : undefined };
      plan = await runPlanning(build.prompt, envKeys, planContext, note);
      await setBuild(buildId, { plan, name: plan.appName || build.name });
      await note(`Plan: ${plan.appName} — ${plan.resources.length} resource(s), ${plan.endpoints.length} API endpoints (${plan.endpoints.map(e => `${e.method} ${e.path}`).join(", ")})`);
    }
    await recordBuildActivity(buildId, build.userId, {
      kind: "plan",
      label: `Plan: ${plan.appName}`,
      detail: `${plan.resources.length} resource(s) (${plan.resources.map(r => r.name).join(", ")}), ${plan.endpoints.length} API endpoint(s): ${plan.endpoints.map(e => `${e.method} ${e.path}`).join(", ")}${plan.summary ? ` — ${plan.summary}` : ""}`,
      ok: true,
    }, envVars);
    if (envKeys.length) await note(`Environment variables provided: ${envKeys.join(", ")}`);

    // 2. Generate the full-stack project
    await setBuild(buildId, { status: "generating" });
    const base = slugify(plan.appName || build.prompt.split(/\s+/).slice(0, 5).join(" "));
    const files = await generateProjectFiles(build.prompt, plan, base, envKeys, note);
    // Fix M: the platform injects its guaranteed wiring layer into
    // the page before the first gate — the model's page keeps its
    // design, but the data layer no longer depends on the model
    // remembering to write it. Idempotent; re-applied before every
    // gate below so a repair that replaces the page cannot lose it.
    files["public/index.html"] = ensurePlatformWiring(files["public/index.html"], plan);
    // Fix S: the same guarantee for the backend — planned CRUD routes
    // the generator omitted are completed with canonical handlers
    // before the first gate (build 31's missing enquiries routes
    // survived three AI repair rounds; they do not survive this).
    files["server.js"] = await applyPlannedRoutes(files, plan, note);
    await note(`Generated ${Object.keys(files).length} files: ${Object.keys(files).join(", ")}`);
    await recordBuildActivity(buildId, build.userId, {
      kind: "generate",
      label: `Generated ${Object.keys(files).length} files`,
      detail: Object.keys(files).join(", "),
      files: Object.keys(files),
      ok: true,
    }, envVars);
    throwIfCancelled(buildId);

    // 3. Test in a sandbox — nothing publishes unless this passes
    await setBuild(buildId, { status: "testing" });
    // Per-build jailed workspace (not the shared /tmp): generated files,
    // npm install and the booted test server all live here, and the
    // directory is removed when the run ends.
    const wsRoot = await ensureBuildWorkspace(build.userId, buildId);
    tmpDir = path.join(wsRoot, "work");
    await fs.mkdir(tmpDir, { recursive: true });
    await writeProjectFiles(tmpDir, files);
    // Fresh-build gates run the Auth hygiene probe STRICT: a brand-new
    // server that echoes a password must not publish. (Edit gates in
    // runAgentEdit deliberately call testProject without the flag —
    // there the probe is a non-failing warning, so a pre-existing echo
    // in a published server cannot fail a page-only edit.)
    let gateEvidenceRun = gateEvidence(buildId);
    let gateStarted = Date.now();
    let report = await testProject(tmpDir, files, plan.endpoints, envVars, plan, { strictAuthHygiene: true, evidence: gateEvidenceRun });
    await recordGate(buildId, build.userId, "Endpoint tests", report, gateEvidenceRun, Date.now() - gateStarted, envVars);
    await setBuild(buildId, { testResults: report });
    await note(`Endpoint tests: ${report.results.filter(r => r.ok).length}/${report.results.length} checks passed`);
    // Repair loop: always repair from the BEST version seen so far, and
    // never let a worse repair replace it — a regeneration that breaks
    // previously-passing endpoints is discarded, not kept.
    let bestFiles = { ...files };
    let bestReport = report;
    const score = (r: TestReport) => r.results.filter(x => x.ok).length;
    // Targeted syntax repair gets the first attempt at a syntax
    // failure: node --check names the exact line, so patching that
    // window converges where whole-file regenerations oscillated
    // (builds 10/11). At most two window attempts per build; anything
    // else — and every non-syntax failure — uses the full-file repair
    // below, unchanged.
    let syntaxWindowAttempts = 0;
    // Frontend wiring repair: when the ONLY failing check is the
    // wiring gate — the backend fully green but the page never calls
    // it (build 13's brochure) — the round is spent on the frontend,
    // not on another backend regeneration. At most two attempts per
    // build; a page still unwired after that fails the build
    // unpublished, with the wiring detail in the error.
    let frontendAttempts = 0;
    for (let round = 1; round <= 3 && !bestReport.ok; round++) {
      const wiringCheck = bestReport.results.find(r => !r.ok && r.name === "Frontend wiring");
      const wiringOnly = !!wiringCheck && bestReport.results.every(r => r.ok || r.name === "Frontend wiring");
      let candidate: Record<string, string> | null = null;
      if (wiringCheck && wiringOnly && frontendAttempts < 2) {
        frontendAttempts++;
        await note(`Repair round ${round}: fixing the frontend wiring (${wiringCheck.detail.slice(0, 220)})`);
        const repairedHtml = await repairFrontend(build.prompt, plan, bestFiles["public/index.html"], wiringCheck.detail).catch(() => null);
        if (repairedHtml) candidate = { ...bestFiles, "public/index.html": repairedHtml };
      }
      if (!candidate) {
        const syntaxCheck = bestReport.results.find(r => !r.ok && /^Syntax: server\.js$/i.test(r.name));
        const syntaxLine = syntaxCheck && syntaxWindowAttempts < 2 ? syntaxErrorLine(syntaxCheck.detail) : null;
        if (syntaxCheck && syntaxLine !== null) {
          syntaxWindowAttempts++;
          await note(`Repair round ${round}: targeted syntax fix at line ${syntaxLine} (window patch)`);
          const patched = await repairSyntaxWindow(plan, bestFiles["server.js"], syntaxCheck.detail).catch(() => null);
          if (patched) candidate = { ...bestFiles, "server.js": patched };
        }
      }
      if (!candidate) {
        await note(`Repair round ${round}: fixing the failing checks in the backend`);
        candidate = { ...bestFiles, "server.js": await repairBackendServer(build.prompt, plan, bestFiles["server.js"], failureSummary(bestReport), envKeys) };
      }
      // Fix M: whichever file the repair replaced, the page that
      // reaches the gate carries the platform wiring layer.
      if (candidate) candidate["public/index.html"] = ensurePlatformWiring(candidate["public/index.html"], plan);
      // Fix S: and whichever server the repair produced, its planned
      // routes are complete before the gate re-runs.
      if (candidate) candidate["server.js"] = await applyPlannedRoutes(candidate, plan, note);
      await writeProjectFiles(tmpDir, { "server.js": candidate["server.js"], "public/index.html": candidate["public/index.html"] });
      gateEvidenceRun = gateEvidence(buildId);
      gateStarted = Date.now();
      report = await testProject(tmpDir, candidate, plan.endpoints, envVars, plan, { strictAuthHygiene: true, evidence: gateEvidenceRun });
      await recordGate(buildId, build.userId, `Endpoint tests after repair ${round}`, report, gateEvidenceRun, Date.now() - gateStarted, envVars);
      await note(`Endpoint tests after repair ${round}: ${score(report)}/${report.results.length} checks passed`);
      if (score(report) > score(bestReport)) { bestFiles = candidate; bestReport = report; }
      await setBuild(buildId, { testResults: bestReport });
      await recordBuildActivity(buildId, build.userId, {
        kind: "repair",
        label: `Repair round ${round}`,
        detail: `Repaired from the best version seen so far; ${score(report)}/${report.results.length} checks pass after this round.`,
        files: ["server.js", "public/index.html"],
        ok: report.ok,
      }, envVars);
      throwIfCancelled(buildId);
    }
    report = bestReport;
    Object.assign(files, bestFiles);
    if (!report.ok) {
      const failed = report.results.filter(r => !r.ok).map(r => r.name).join(", ");
      const wiring = report.results.find(r => !r.ok && r.name === "Frontend wiring");
      throw new Error(`The build failed its pre-publish endpoint tests (${failed}), so nothing was published.${wiring ? ` Frontend wiring: ${wiring.detail}` : ""} The failing checks are listed on the build.`);
    }

    // 3b. Preview locally first — the gate passed, so the app works in
    // the sandbox. Keep that sandbox server alive and let the user open
    // it before anything is published to GitHub or deployed. The
    // pipeline pauses here at "awaiting_preview" until the user
    // publishes (POST /builds/:id/publish), cancels, or the preview
    // expires (30 minutes). A build cancelled during testing never
    // reaches this point, and nothing below runs before the decision.
    throwIfCancelled(buildId);
    await setBuild(buildId, { status: "awaiting_preview" });
    const preview = await startPreview(buildId, build.userId, tmpDir, envVars);
    const previewUrl = `${publicBaseUrl()}${previewPath(buildId)}`;
    await setBuild(buildId, { previewUrl, previewExpiresAt: preview.expiresAt });
    await note(`Preview ready — open ${previewUrl} to try the app running locally. It stays up for 30 minutes; publish from the preview card when you are happy with it, or cancel to stop. Nothing has been published to GitHub yet.`);
    await recordBuildActivity(buildId, build.userId, {
      kind: "preview",
      label: `Preview ready at ${previewUrl}`,
      detail: `The app passed its endpoint tests and is running in a local preview (expires ${preview.expiresAt.toISOString()}). Publish from the preview card to send it to GitHub, or cancel — nothing is published before you decide.`,
      ok: true,
    }, envVars);
    publishBuildEvent(buildId, { type: "preview", data: { previewUrl, previewExpiresAt: preview.expiresAt.toISOString() } });
    const decision: PreviewDecision = await waitPreviewDecision(buildId);
    // The preview server's job is done either way — publish reads the
    // generated files from memory, not from the preview process.
    stopPreview(buildId);
    await setBuild(buildId, { previewUrl: null, previewExpiresAt: null });
    if (decision === "cancel") {
      throw new BuildCancelledError();
    }
    if (decision === "expired") {
      throw new Error("The local preview expired after 30 minutes without approval, so nothing was published. Retry the build to preview it again.");
    }

    // 4. Publish to a fresh repo under the user's GitHub account. The
    // helper logs every failed creation attempt to the build log with
    // GitHub's real status + message and retries 422s (name taken) with
    // -2 / -3 suffixed names; the error rethrown here always carries
    // GitHub's detail, never a bare "Repository creation failed."
    // The cancel check sits BEFORE any publish side effect: a build
    // cancelled during testing never creates a repo.
    throwIfCancelled(buildId);
    await setBuild(buildId, { status: "publishing" });
    let repo: Awaited<ReturnType<typeof createGithubRepositoryWithRetry>>;
    try {
      // The repo's GitHub "About" is the plan's own summary of the app —
      // never the user's raw prompt (which reads like a dumped instruction
      // and truncates mid-word). Fall back to a short branded line.
      const aboutText = String(plan.summary || "").replace(/\s+/g, " ").trim();
      let repoDescription = aboutText;
      if (repoDescription.length > 200) {
        const cut = repoDescription.lastIndexOf(" ", 200);
        repoDescription = repoDescription.slice(0, cut > 40 ? cut : 200).trim();
      }
      if (!repoDescription) repoDescription = `${plan.appName || "Web app"} — built with Agent Bera on BeraHost`;
      repo = await createGithubRepositoryWithRetry(token, `${base}-${crypto.randomBytes(2).toString("hex")}`, repoDescription, note);
    } catch (e: any) {
      throw new Error(`GitHub repo creation failed: ${String(e?.message || e)}`);
    }
    files["package.json"] = JSON.stringify({ ...JSON.parse(files["package.json"]), name: repo.name }, null, 2);
    for (const pathInRepo of Object.keys(files)) {
      await createRepositoryFile(token, repo.fullName, pathInRepo, files[pathInRepo], `Add ${pathInRepo} (built by Agent Bera)`);
    }
    await setBuild(buildId, { repoUrl: `https://github.com/${repo.fullName}`, repoFullName: repo.fullName });
    await note(`Published to github.com/${repo.fullName}`);
    await recordBuildActivity(buildId, build.userId, {
      kind: "publish",
      label: `Published to github.com/${repo.fullName}`,
      detail: `${Object.keys(files).length} file(s) pushed to the new repository.`,
      files: Object.keys(files),
      ok: true,
    }, envVars);
    throwIfCancelled(buildId);

    // 5. Create the web deployment (same shape as POST /web-deployments;
    // the platform installs dependencies and runs the start command)
    await setBuild(buildId, { status: "deploying" });
    const displayName = plan.appName || build.name || build.prompt.replace(/\s+/g, " ").slice(0, 60);
    const [row] = await db.insert(webDeploymentsTable).values({
      userId: build.userId,
      repoUrl: githubRepoUrl(repo.fullName),
      githubRepoId: repo.id,
      githubFullName: repo.fullName,
      githubPrivate: repo.private,
      branch: repo.defaultBranch || "main",
      customName: displayName.slice(0, 100),
      slug: generateSlug(),
      buildCommand: null,
      startCommand: "node server.js",
      envVars,
      expiresAt: user.subscriptionExpiresAt,
      status: "queued",
      autoDeploy: false
    }).returning();
    await setBuild(buildId, { webDeploymentId: row.id });
    await recordBuildActivity(buildId, build.userId, {
      kind: "deploy",
      label: `Deployment #${row.id} created`,
      detail: `BeraHost deployment for github.com/${repo.fullName} (start: node server.js).`,
      ok: true,
    }, envVars);
    startWebDeployment(row.id).catch((err) => logger.error({ err, webDeploymentId: row.id }, "Agent Bera web deployment start failed"));

    // 6. Wait for it to come up, then verify the live deployment
    const liveSlug = await waitForDeployment(row.id);
    if (liveSlug) {
      await setBuild(buildId, { status: "verifying" });
      const live = await verifyWithRepair({ buildId, userId: build.userId, prompt: build.prompt, plan, envVars, token, repoFullName: repo.fullName, deploymentId: row.id, files, note }, liveSlug);
      await setBuild(buildId, { liveCheck: live });
      await note(live.ok ? `Live check passed at ${publicUrlFor(liveSlug)}` : `Live check reported problems at ${publicUrlFor(liveSlug)} — see the build card`);
      await recordBuildActivity(buildId, build.userId, {
        kind: "verify",
        label: live.ok ? `Live check passed at ${publicUrlFor(liveSlug)}` : `Live check reported problems at ${publicUrlFor(liveSlug)}`,
        detail: live.checks.map(c => `${c.ok ? "✓" : "✗"} ${c.name}: ${c.detail}`).join("\n"),
        ok: live.ok,
      }, envVars);
      await setBuild(buildId, { status: "live" });
    }
    // If the deployment is still starting after the wait, the build stays
    // in "deploying" — the builds endpoint reports it as live as soon as
    // the deployment runs.
  } catch (e: any) {
    const cancelled = e instanceof BuildCancelledError;
    // A failure while a preview is waiting (or starting) must not leave
    // a live preview server or a stale preview link on the row.
    stopPreview(buildId);
    await setBuild(buildId, { status: cancelled ? "cancelled" : "failed", error: String(e?.message || e), previewUrl: null, previewExpiresAt: null });
    await recordBuildActivity(buildId, build.userId, {
      kind: "error",
      label: cancelled ? "Build cancelled" : "Build failed",
      detail: String(e?.message || e).slice(0, 2000),
      ok: false,
    });
    if (!cancelled) logger.error({ err: e, buildId }, "Agent Bera build failed");
  } finally {
    clearBuildCancel(buildId);
    // Never delete the workspace while a preview server is still
    // running from it — the preview pause above owns the directory
    // until publish / cancel / expiry stops the server.
    if (tmpDir && !getPreview(buildId)) await fs.rm(buildWorkspaceRoot(build.userId, buildId), { recursive: true, force: true }).catch(() => {});
  }
}

// Plan-only run for the confirm-first flow (POST /agent-bera/builds
// without confirm: true): explore + plan + the coverage guard, then
// STOP with the plan stored and status "awaiting_confirm". Nothing is
// generated, tested, published or deployed — the user reads the plan
// and confirms (POST /builds/:id/confirm) before any of that happens.
// No database is provisioned here either: provisioning is a side
// effect that belongs to the confirmed run.
export async function planAgentBuild(buildId: number): Promise<void> {
  const [build] = await db.select().from(agentBuildsTable).where(eq(agentBuildsTable.id, buildId));
  if (!build || build.status !== "awaiting_confirm") return;
  const lines: string[] = build.buildLog ? String(build.buildLog).split("\n") : [];
  const note = async (line: string) => { lines.push(`[${new Date().toISOString()}] ${line}`); await setBuild(buildId, { buildLog: lines.join("\n") }); };
  try {
    const [user] = await db.select().from(usersTable).where(eq(usersTable.id, build.userId));
    const token = decryptGithubToken(user?.githubAccessTokenEncrypted);
    if (!user || !token) throw new Error("GitHub is not connected for this account. Connect GitHub, then start the build again.");
    const envVars: Record<string, string> = envOf(build);
    let history: string | undefined;
    try {
      const past = await db.select({ prompt: agentBuildsTable.prompt, plan: agentBuildsTable.plan, status: agentBuildsTable.status })
        .from(agentBuildsTable)
        .where(and(eq(agentBuildsTable.userId, build.userId), isNull(agentBuildsTable.parentId), ne(agentBuildsTable.id, buildId)))
        .orderBy(desc(agentBuildsTable.id)).limit(8);
      const lines = past.filter(b => b.plan).map(b => {
        const pl = b.plan as AgentProjectPlan;
        return `- "${pl.appName}" (${b.status}): ${pl.summary} Resources: ${pl.resources.map(r => r.name).join(", ") || pl.resource}.`;
      });
      if (lines.length) history = lines.join("\n");
    } catch { /* memory is an aid, never a blocker */ }
    let explored: ExploredApi | undefined;
    if ((build as any).apiUrl) {
      explored = await exploreExternalApi(String((build as any).apiUrl));
      await note(`Explored the external API at ${explored.url} — HTTP ${explored.status}, ${explored.contentType || "unknown type"}, learned from ${explored.probed.length} URL(s)`);
    }
    const envKeys = Object.keys(envVars);
    const planContext = { history, externalApi: explored ? { url: explored.url, excerpt: explored.excerpt } : undefined };
    const plan = await runPlanning(build.prompt, envKeys, planContext, note);
    await setBuild(buildId, { plan, name: plan.appName || build.name });
    await note(`Plan: ${plan.appName} — ${plan.resources.length} resource(s), ${plan.endpoints.length} API endpoints (${plan.endpoints.map(e => `${e.method} ${e.path}`).join(", ")})`);
    await recordBuildActivity(buildId, build.userId, {
      kind: "plan",
      label: `Plan: ${plan.appName}`,
      detail: `${plan.resources.length} resource(s) (${plan.resources.map(r => r.name).join(", ")}), ${plan.endpoints.length} API endpoint(s): ${plan.endpoints.map(e => `${e.method} ${e.path}`).join(", ")}${plan.summary ? ` — ${plan.summary}` : ""} — waiting for your confirmation before anything is built or published.`,
      ok: true,
    }, envVars);
  } catch (e: any) {
    await setBuild(buildId, { status: "failed", error: String(e?.message || e) });
    await recordBuildActivity(buildId, build.userId, {
      kind: "error",
      label: "Planning failed",
      detail: String(e?.message || e).slice(0, 2000),
      ok: false,
    });
    logger.error({ err: e, buildId }, "Agent Bera plan-only run failed");
  }
}

// Edit an existing app in place: read the app's current code back from its
// repo, apply the user's instruction file-by-file (each edited file is
// validated on its own; a bad edit keeps the current file), run the same
// pre-publish test gate, then update the SAME repo and restart the SAME
// deployment. A failed gate changes nothing.
export async function runAgentEdit(buildId: number): Promise<void> {
  const [build] = await db.select().from(agentBuildsTable).where(eq(agentBuildsTable.id, buildId));
  if (!build || !build.parentId) return;
  const lines: string[] = [];
  const note = async (line: string) => { lines.push(`[${new Date().toISOString()}] ${line}`); await setBuild(buildId, { buildLog: lines.join("\n") }); };
  let tmpDir: string | null = null;
  try {
    const [parent] = await db.select().from(agentBuildsTable).where(eq(agentBuildsTable.id, build.parentId));
    if (!parent?.repoFullName || !parent.webDeploymentId) throw new Error("The original build has no repo or deployment to edit.");
    const [user] = await db.select().from(usersTable).where(eq(usersTable.id, build.userId));
    const token = decryptGithubToken(user?.githubAccessTokenEncrypted);
    if (!user || !token) throw new Error("GitHub is not connected for this account. Connect GitHub, then try the edit again.");
    const plan = (build.plan || parent.plan) as AgentProjectPlan | null;
    if (!plan) throw new Error("The original build has no plan to test the edit against.");
    const envVars = envOf(build);
    if ((build as any).apiUrl) envVars.EXTERNAL_API_URL = String((build as any).apiUrl);
    const envKeys = Object.keys(envVars);

    await note(`Edit requested for ${parent.name || parent.repoFullName}: ${build.prompt}`);
    // Throwaway database for the edit's gates (Fix P): the edit row
    // inherits the parent's env, whose DATABASE_URL is the LIVE app's
    // database — so the gate's endpoint tests used to run against
    // production data, and their DELETE tests removed real seed rows
    // (build 13's schema lost id 1 from users and products; edit
    // build 23 then failed the id routes with 404 on both servers).
    // When the parent has a built-in DB, provision a scratch one for
    // THIS edit build and point every gate run below (initial, repair
    // loop, server-preservation fallback, post-deploy verification)
    // at it instead. The deployment's own env is never touched — only
    // this local envVars copy used for testProject calls.
    if ((parent as any).builtinDb) {
      const scratch = await provisionBuiltinDb(buildId).catch(() => null);
      if (scratch?.connectionString) {
        envVars.DATABASE_URL = scratch.connectionString;
        await setBuild(buildId, { envVars });
        await note("Edit checks are running against a throwaway database, so the live app's data is untouched.");
      } else if (envVars.DATABASE_URL && envVars.DATABASE_URL.includes(`agent_app_${buildId}`)) {
        // A previous run of this same edit already provisioned its
        // throwaway database and persisted the string on this row —
        // provisioning is one-shot (a repeat call returns null), and
        // the gates are still pointed at the scratch DB.
        await note("Edit checks are running against a throwaway database, so the live app's data is untouched.");
      } else {
        await note("A throwaway database could not be provisioned for this edit, so its checks are running against the app's live database.");
      }
    }
    const serverFile = await getRepositoryFile(token, parent.repoFullName, "server.js");
    const frontFile = await getRepositoryFile(token, parent.repoFullName, "public/index.html");
    const pkgFile = await getRepositoryFile(token, parent.repoFullName, "package.json").catch(() => null);
    if (!serverFile || !frontFile) throw new Error("Could not read the app's current code from GitHub, so the edit was not applied.");

    await setBuild(buildId, { status: "generating" });
    const edited = await editProjectFiles(build.prompt, plan, { server: serverFile.content, frontend: frontFile.content }, envKeys);
    const files: Record<string, string> = {
      "package.json": pkgFile?.content || JSON.stringify({ name: slugify(plan.appName || "app"), version: "1.0.0", private: true, scripts: { start: "node server.js" }, dependencies: { express: "^4.19.2", pg: "^8.12.0" } }, null, 2),
      "server.js": edited.server,
      "lib/store.js": GENERATED_STORE,
      "public/index.html": edited.frontend
    };
    // Fix M: the edited page gets the platform wiring layer before
    // its gate, exactly like a fresh build. (The `changed` check
    // below compares `edited` against the originals, so injection
    // alone never counts as the user's edit.)
    files["public/index.html"] = ensurePlatformWiring(files["public/index.html"], plan);
    // Fix S: the edited server likewise reaches its gate with every
    // planned route present (canonical handlers for absent ones).
    files["server.js"] = await applyPlannedRoutes(files, plan, note);
    const changed = [
      ...(edited.server !== serverFile.content ? ["server.js"] : []),
      ...(edited.frontend !== frontFile.content ? ["public/index.html"] : [])
    ];
    await note(changed.length ? `Edited files: ${changed.join(", ")}` : "The edit produced no changes to the app's files");
    if (!changed.length) throw new Error("The edit did not produce a valid change to the app, so nothing was updated.");

    // Same gate as a fresh build — an edit that breaks the API never ships.
    await setBuild(buildId, { status: "testing" });
    const editWsRoot = await ensureBuildWorkspace(build.userId, buildId);
    tmpDir = path.join(editWsRoot, "work");
    await fs.mkdir(tmpDir, { recursive: true });
    await writeProjectFiles(tmpDir, files);
    let editEvidence = gateEvidence(buildId);
    let editGateStarted = Date.now();
    let report = await testProject(tmpDir, files, plan.endpoints, envVars, plan, { evidence: editEvidence });
    await recordGate(buildId, build.userId, "Endpoint tests (edit)", report, editEvidence, Date.now() - editGateStarted, envVars);
    let bestFiles = { ...files };
    let bestReport = report;
    const score = (r: TestReport) => r.results.filter(x => x.ok).length;
    // Same frontend-wiring branch as the fresh-build loop: an edit
    // whose only failing check is the wiring gate spends its round on
    // the frontend (at most two attempts), not the backend.
    let frontendAttempts = 0;
    for (let round = 1; round <= 2 && !bestReport.ok; round++) {
      const wiringCheck = bestReport.results.find(r => !r.ok && r.name === "Frontend wiring");
      const wiringOnly = !!wiringCheck && bestReport.results.every(r => r.ok || r.name === "Frontend wiring");
      let candidate: Record<string, string> | null = null;
      if (wiringCheck && wiringOnly && frontendAttempts < 2) {
        frontendAttempts++;
        await note(`Repair round ${round}: fixing the frontend wiring (${wiringCheck.detail.slice(0, 220)})`);
        const repairedHtml = await repairFrontend(build.prompt, plan, bestFiles["public/index.html"], wiringCheck.detail).catch(() => null);
        if (repairedHtml) candidate = { ...bestFiles, "public/index.html": repairedHtml };
      }
      if (!candidate) {
        await note(`Repair round ${round}: fixing the failing checks in the edited backend`);
        candidate = { ...bestFiles, "server.js": await repairBackendServer(build.prompt, plan, bestFiles["server.js"], failureSummary(bestReport), envKeys) };
      }
      if (candidate) candidate["public/index.html"] = ensurePlatformWiring(candidate["public/index.html"], plan);
      if (candidate) candidate["server.js"] = await applyPlannedRoutes(candidate, plan, note);
      await writeProjectFiles(tmpDir, { "server.js": candidate["server.js"], "public/index.html": candidate["public/index.html"] });
      editEvidence = gateEvidence(buildId);
      editGateStarted = Date.now();
      report = await testProject(tmpDir, candidate, plan.endpoints, envVars, plan, { evidence: editEvidence });
      await recordGate(buildId, build.userId, `Endpoint tests after repair ${round} (edit)`, report, editEvidence, Date.now() - editGateStarted, envVars);
      if (score(report) > score(bestReport)) { bestFiles = candidate; bestReport = report; }
      await setBuild(buildId, { testResults: bestReport });
    }
    report = bestReport;
    Object.assign(files, bestFiles);
    await setBuild(buildId, { testResults: report });
    if (!report.ok) {
      // Server-preservation fallback: editProjectFiles regenerates
      // BOTH files even for a page-only ask, and a regenerated backend
      // that hangs or crashes must not kill an edit whose page is
      // good (edit build 16: the wiring fix died because the new
      // server never answered /api/health). When the failure is on
      // backend grounds — server.js syntax, boot, or the endpoint
      // checks — and the edit did produce a different page, re-run
      // the gate ONCE with the ORIGINAL published server.js and the
      // edited frontend. If that set passes, only the page changes.
      const endpointNames = new Set(plan.endpoints.map(e => e.name || `${e.method} ${e.path}`));
      const backendGrounds = report.results.some(r => !r.ok && (r.name === "Syntax: server.js" || r.name === "Server boots" || endpointNames.has(r.name)));
      const frontendChanged = files["public/index.html"] !== frontFile.content;
      if (backendGrounds && frontendChanged) {
        const failingNames = report.results.filter(r => !r.ok).map(r => r.name).join(", ");
        await note(`The edited backend failed its checks (${failingNames}). Re-checking the gate with the original server kept and only the page changed…`);
        const fallbackFiles: Record<string, string> = { ...files, "server.js": serverFile.content };
        // Fix M composes with the fallback: whichever server the set
        // carries, its page is the wired one.
        fallbackFiles["public/index.html"] = ensurePlatformWiring(fallbackFiles["public/index.html"], plan);
        // Fix S composes the same way: the ORIGINAL server kept by
        // the fallback may itself be missing planned routes (that is
        // often why the app needs an edit), so it is completed too.
        fallbackFiles["server.js"] = await applyPlannedRoutes(fallbackFiles, plan, note);
        await writeProjectFiles(tmpDir, { "server.js": fallbackFiles["server.js"], "public/index.html": fallbackFiles["public/index.html"] });
        const fallbackEvidence = gateEvidence(buildId);
        const fallbackStarted = Date.now();
        const fallbackReport = await testProject(tmpDir, fallbackFiles, plan.endpoints, envVars, plan, { evidence: fallbackEvidence });
        await recordGate(buildId, build.userId, "Endpoint tests (edit, original server kept)", fallbackReport, fallbackEvidence, Date.now() - fallbackStarted, envVars);
        if (fallbackReport.ok) {
          await note("The edited backend failed its checks, so the original server was kept and only the page changed.");
          Object.assign(files, fallbackFiles);
          report = fallbackReport;
          await setBuild(buildId, { testResults: report });
        } else {
          const fallbackFailing = fallbackReport.results.filter(r => !r.ok).map(r => r.name).join(", ");
          await note(`The original-server re-check also failed (${fallbackFailing}), so the edit was not applied.`);
        }
      }
    }
    if (!report.ok) {
      const failed = report.results.filter(r => !r.ok).map(r => r.name).join(", ");
      const wiring = report.results.find(r => !r.ok && r.name === "Frontend wiring");
      throw new Error(`The edit failed its endpoint tests (${failed}), so the live app was left unchanged.${wiring ? ` Frontend wiring: ${wiring.detail}` : ""}`);
    }

    await setBuild(buildId, { status: "publishing" });
    await upsertRepositoryFile(token, parent.repoFullName, "server.js", files["server.js"], `Edit: ${build.prompt.slice(0, 80)} (Agent Bera)`);
    await upsertRepositoryFile(token, parent.repoFullName, "public/index.html", files["public/index.html"], `Edit: ${build.prompt.slice(0, 80)} (Agent Bera)`);
    await upsertRepositoryFile(token, parent.repoFullName, "lib/store.js", files["lib/store.js"], "Update the Agent Bera data store");
    await note(`Updated github.com/${parent.repoFullName}`);
    await recordBuildActivity(buildId, build.userId, {
      kind: "publish",
      label: `Updated github.com/${parent.repoFullName}`,
      detail: `Edited files pushed: ${changed.join(", ")}.`,
      files: changed,
      ok: true,
    }, envVars);

    await setBuild(buildId, { status: "deploying" });
    await restartDeployment(parent.webDeploymentId);
    const liveSlug = await waitForDeployment(parent.webDeploymentId);
    if (liveSlug) {
      await setBuild(buildId, { status: "verifying" });
      const live = await verifyWithRepair({ buildId, userId: build.userId, prompt: build.prompt, plan, envVars, token, repoFullName: parent.repoFullName, deploymentId: parent.webDeploymentId, files, note }, liveSlug);
      await setBuild(buildId, { liveCheck: live });
      await recordBuildActivity(buildId, build.userId, {
        kind: "verify",
        label: live.ok ? `Live check passed at ${publicUrlFor(liveSlug)}` : `Live check reported problems at ${publicUrlFor(liveSlug)}`,
        detail: live.checks.map(c => `${c.ok ? "✓" : "✗"} ${c.name}: ${c.detail}`).join("\n"),
        ok: live.ok,
      }, envVars);
      await setBuild(buildId, { status: "live" });
    }
  } catch (e: any) {
    await setBuild(buildId, { status: "failed", error: String(e?.message || e) });
    await recordBuildActivity(buildId, build.userId, {
      kind: "error",
      label: "Edit failed",
      detail: String(e?.message || e).slice(0, 2000),
      ok: false,
    });
    logger.error({ err: e, buildId }, "Agent Bera edit failed");
  } finally {
    if (tmpDir) await fs.rm(buildWorkspaceRoot(build.userId, buildId), { recursive: true, force: true }).catch(() => {});
  }
}
