import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  redactCommand,
  sanitizeActivity,
  formatElapsedMs,
  elapsedMsBetween,
  serializeActivityRow,
} from "./agentActivityEvidence";
import {
  freeLadderForSeat,
  freeProviderStatus,
  FreeProviderError,
  __setFetchForTests,
  __resetFreeProvidersForTests,
} from "./agentProviders";
import { agentBuildCreateLimit, resetAgentBuildCreateLimits } from "./agentBuildLimits";
import { seatChain } from "./agentAi";

const here = path.dirname(fileURLToPath(import.meta.url));
const readSrc = (rel: string): string => readFileSync(path.resolve(here, rel), "utf8");
const spec = readFileSync(path.resolve(here, "../../../../lib/api-spec/openapi.yaml"), "utf8");

// --- Activity evidence: pure helpers ---------------------------------------

test("redactCommand strips secret assignments but leaves plain commands alone", () => {
  assert.equal(
    redactCommand("node server.js DATABASE_URL=postgres://user:s3cr3t@host/db"),
    "node server.js DATABASE_URL=[REDACTED]",
  );
  assert.equal(redactCommand("npm install --omit=dev"), "npm install --omit=dev");
  assert.equal(redactCommand("node --check /tmp/work/server.js"), "node --check /tmp/work/server.js");
});

test("sanitizeActivity redacts known env-var values and caps runaway fields", () => {
  const envVars = { DATABASE_URL: "postgres://user:s3cr3t@host/db", NORMAL: "hello" };
  const out = sanitizeActivity(
    {
      kind: "test",
      label: "Endpoint tests",
      detail: `connecting with postgres://user:s3cr3t@host/db and ${"x".repeat(5000)}`,
      command: "npm install",
      commands: Array.from({ length: 30 }, (_, i) => ({ command: `cmd-${i}`, exitCode: 0, durationMs: 5 })),
      files: Array.from({ length: 150 }, (_, i) => `f${i}.js`),
    },
    envVars,
  );
  assert.ok(!out.detail!.includes("s3cr3t"), "the DATABASE_URL value must not survive");
  assert.ok(out.detail!.includes("[REDACTED]"));
  assert.ok(out.detail!.length <= 4000);
  assert.equal(out.commands!.length, 20);
  assert.equal(out.files!.length, 100);
  assert.equal(out.kind, "test");
});

test("formatElapsedMs renders mm:ss and h:mm:ss", () => {
  assert.equal(formatElapsedMs(0), "00:00");
  assert.equal(formatElapsedMs(65000), "01:05");
  assert.equal(formatElapsedMs(3661000), "1:01:01");
});

test("elapsedMsBetween measures finished builds createdAt->updatedAt and running builds createdAt->now", () => {
  assert.equal(elapsedMsBetween("2026-12-11T10:00:00.000Z", "2026-12-11T10:02:30.000Z"), 150000);
  const ms = elapsedMsBetween("2026-12-11T10:00:00.000Z", null, new Date("2026-12-11T10:01:00.000Z"));
  assert.equal(ms, 60000);
  assert.equal(elapsedMsBetween("not-a-date", "2026-12-11T10:02:30.000Z"), 0);
  assert.equal(elapsedMsBetween("2026-12-11T10:02:30.000Z", "2026-12-11T10:00:00.000Z"), 0);
});

test("serializeActivityRow returns the public shape with safe defaults", () => {
  const row = serializeActivityRow({ id: 7, buildId: 3, seq: 2, kind: "test", label: "Endpoint tests", files: null, commands: null, ok: true, createdAt: new Date("2026-12-11T10:00:00.000Z") });
  assert.equal(row.id, 7);
  assert.deepEqual(row.files, []);
  assert.deepEqual(row.commands, []);
  assert.equal(row.createdAt, "2026-12-11T10:00:00.000Z");
});

// --- Free-model ladder (Bera AI's brain.js, ported) -------------------------

const FREE_KEYS = ["GEMINI_API_KEY", "GROQ_API_KEY", "OPENROUTER_API_KEY", "BERA_BRAIN_FREE", "BERA_BRAIN_GEMINI", "BERA_BRAIN_GROQ", "BERA_BRAIN_OPENROUTER"];
const savedEnv: Record<string, string | undefined> = {};
function setEnv(env: Record<string, string>): void {
  for (const k of FREE_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  Object.assign(process.env, env);
}
function restoreEnv(): void {
  for (const k of FREE_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  __resetFreeProvidersForTests();
}

const geminiOk = (text: string) => ({
  ok: true, status: 200,
  headers: { get: () => null },
  json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }),
});
const openAiOk = (text: string) => ({
  ok: true, status: 200,
  headers: { get: () => null },
  json: async () => ({ choices: [{ message: { content: text } }] }),
});

test("no free keys: every ladder rung skips with zero fetches", async () => {
  setEnv({});
  try {
    let fetched = 0;
    __setFetchForTests(async () => { fetched++; throw new Error("must not fetch"); });
    for (const rung of freeLadderForSeat("code")) {
      assert.equal(await rung("hello", 5000), "");
    }
    assert.equal(fetched, 0);
  } finally { restoreEnv(); }
});

test("summary seat: Gemini Flash-Lite answers first, key in header not URL", async () => {
  setEnv({ GEMINI_API_KEY: "test-gemini-key" });
  try {
    const seen: Array<{ url: string; headers: any }> = [];
    __setFetchForTests(async (url: any, opts: any) => {
      seen.push({ url: String(url), headers: opts?.headers });
      return geminiOk("lite reply") as any;
    });
    const [first] = freeLadderForSeat("summary");
    assert.equal(await first("hello", 5000), "lite reply");
    assert.equal(seen.length, 1);
    assert.match(seen[0].url, /generativelanguage\.googleapis\.com/);
    assert.match(seen[0].url, /gemini-3\.5-flash-lite/);
    assert.ok(!seen[0].url.includes("test-gemini-key"), "key must never be in the URL");
    assert.ok(!seen[0].url.includes("key="), "key must never be a query param");
    assert.equal(seen[0].headers["x-goog-api-key"], "test-gemini-key");
  } finally { restoreEnv(); }
});

test("Gemini 429 fails over and cools down (second call skips without a fetch)", async () => {
  setEnv({ GEMINI_API_KEY: "test-gemini-key", GROQ_API_KEY: "test-groq-key" });
  try {
    let calls = 0;
    __setFetchForTests(async (url: any) => {
      calls++;
      if (String(url).includes("googleapis")) {
        return { ok: false, status: 429, headers: { get: () => "30" }, json: async () => ({ error: { message: "quota" } }) } as any;
      }
      return openAiOk("groq reply") as any;
    });
    const [gemini, groqFast] = freeLadderForSeat("summary");
    await assert.rejects(() => gemini("hello", 5000), (e: any) => e instanceof FreeProviderError && e.status === 429);
    assert.equal(await groqFast("hello", 5000), "groq reply");
    assert.equal(calls, 2);
    // Cooldown: the Gemini rung now skips without fetching.
    assert.equal(await gemini("hello", 5000), "");
    assert.equal(calls, 2);
  } finally { restoreEnv(); }
});

test("coding seat: OpenRouter Flint goes first when only its key is set", async () => {
  setEnv({ OPENROUTER_API_KEY: "test-or-key" });
  try {
    const urls: string[] = [];
    let bodies: any[] = [];
    __setFetchForTests(async (url: any, opts: any) => {
      urls.push(String(url));
      bodies.push(JSON.parse(opts.body));
      return openAiOk("flint code") as any;
    });
    const [first] = freeLadderForSeat("code");
    assert.equal(await first("build a site", 5000), "flint code");
    assert.equal(urls.length, 1);
    assert.match(urls[0], /openrouter\.ai/);
    assert.match(bodies[0].model, /flint/);
  } finally { restoreEnv(); }
});

test("freeProviderStatus reports key presence and models, never key values", () => {
  setEnv({ GROQ_API_KEY: "test-groq-key" });
  try {
    const status = freeProviderStatus();
    const groqHard = status.find((s) => s.key === "groq:hard");
    assert.equal(groqHard?.keyConfigured, true);
    assert.equal(groqHard?.model, "openai/gpt-oss-120b");
    assert.equal(status.find((s) => s.key === "gemini:lite")?.keyConfigured, false);
    assert.ok(!JSON.stringify(status).includes("test-groq-key"));
  } finally { restoreEnv(); }
});

test("seatChain: sensitive turns go straight to the Casper chain; normal turns add the free ladder", () => {
  setEnv({});
  try {
    // No free keys, no Moonshot key: base Casper chain is 4 providers.
    assert.equal(seatChain("code", { sensitive: true }).length, 4);
    // Non-sensitive adds the 4-rung coding ladder in front of the same 4.
    assert.equal(seatChain("code").length, 8);
    assert.equal(seatChain("summary").length, 7); // 3-rung chat ladder + 4
  } finally { restoreEnv(); }
});

// --- Build-create rate limit -------------------------------------------------

function mockRes(): any {
  const res: any = { headers: {} as Record<string, string>, statusCode: 0, body: null };
  res.setHeader = (k: string, v: string) => { res.headers[k] = v; };
  res.status = (code: number) => { res.statusCode = code; return res; };
  res.json = (body: any) => { res.body = body; return res; };
  return res;
}

test("agentBuildCreateLimit allows 10 builds per user per hour, then 429s with Retry-After", () => {
  resetAgentBuildCreateLimits();
  const req: any = { user: { id: 42 }, ip: "1.2.3.4" };
  let nextCalls = 0;
  const next = () => { nextCalls++; };
  for (let i = 0; i < 10; i++) {
    const res = mockRes();
    agentBuildCreateLimit(req as any, res, next);
    assert.equal(res.statusCode, 0, `attempt ${i + 1} must pass through`);
  }
  assert.equal(nextCalls, 10);
  const blocked = mockRes();
  agentBuildCreateLimit(req as any, blocked, next);
  assert.equal(blocked.statusCode, 429);
  assert.equal(blocked.body.code, "RATE_LIMITED");
  assert.ok(blocked.headers["Retry-After"]);
  assert.equal(nextCalls, 10);
  // Another user is unaffected.
  const other = mockRes();
  agentBuildCreateLimit({ user: { id: 43 }, ip: "1.2.3.4" } as any, other, next);
  assert.equal(nextCalls, 11);
  resetAgentBuildCreateLimits();
});

// --- Static wiring checks ----------------------------------------------------

test("agent-bera routes expose detail, activity, SSE stream, confirm and cancel", () => {
  const routes = readSrc("../routes/agentBera.ts");
  assert.ok(routes.includes('router.get("/agent-bera/builds/:id"'), "detail route must exist");
  assert.ok(routes.includes('router.get("/agent-bera/builds/:id/activity"'), "activity route must exist");
  assert.ok(routes.includes('router.get("/agent-bera/builds/:id/events"'), "SSE events route must exist");
  assert.ok(routes.includes('router.post("/agent-bera/builds/:id/confirm"'), "confirm route must exist");
  assert.ok(routes.includes('router.post("/agent-bera/builds/:id/cancel"'), "cancel route must exist");
  assert.ok(routes.includes('router.post("/agent-bera/builds", requireAny("write"), agentBuildCreateLimit'), "create must be rate-limited");
  assert.ok(routes.includes("elapsedMs"), "builds must expose real elapsedMs");
  assert.ok(routes.includes("planAgentBuild"), "create without confirm must plan only");
  assert.ok(routes.includes("reusePlan: true"), "confirm must run the confirmed plan");
  assert.ok(routes.includes("lastEventId"), "SSE must support reconnect-resume");
  assert.ok(routes.includes(": heartbeat"), "SSE must heartbeat");
  assert.ok(routes.includes("sseApiKeyFallback"), "SSE must accept an API key (EventSource cannot set headers)");
});

test("pipeline records real evidence in a jailed workspace with a scrubbed env", () => {
  const build = readSrc("./agentBuild.ts");
  assert.ok(build.includes("recordBuildActivity"), "pipeline must record activity rows");
  assert.ok(build.includes("gateEvidence"), "gates must collect command evidence");
  assert.ok(build.includes("ensureBuildWorkspace"), "work must run in a per-build workspace, not shared /tmp");
  assert.ok(build.includes("requestBuildCancel"), "cancel must be honoured at stage boundaries");
  assert.ok(build.includes("export async function planAgentBuild"), "plan-only run must exist");
  const test = readSrc("./agentTest.ts");
  assert.ok(test.includes("scrubbedChildEnv"), "test children must run with a scrubbed env");
  assert.ok(!test.includes("{ ...process.env"), "no test child may inherit the platform env");
  assert.ok(test.includes("evidence?: GateEvidence"), "testProject must accept an evidence collector");
  const events = readSrc("./agentBuildEvents.ts");
  assert.ok(events.includes("export function publishBuildEvent"), "event bus must publish");
  assert.ok(events.includes("export function replayBuildEvents"), "event bus must replay for resume");
  assert.ok(events.includes("export function subscribeBuildEvents"), "event bus must subscribe");
});

test("openapi documents every agent-bera endpoint and the event shapes", () => {
  for (const p of [
    "/agent-bera/builds", "/agent-bera/builds/{id}", "/agent-bera/builds/{id}/activity",
    "/agent-bera/builds/{id}/events", "/agent-bera/builds/{id}/confirm", "/agent-bera/builds/{id}/cancel",
    "/agent-bera/builds/{id}/retry", "/agent-bera/builds/{id}/edit",
    "/agent-bera/builds/{id}/env", "/agent-bera/builds/{id}/redeploy",
  ]) {
    assert.ok(spec.includes(`  ${p}:`), `spec must document ${p}`);
  }
  for (const s of ["AgentBuild:", "BuildActivity:", "BuildActivityList:", "AgentBuildEvent:", "CommandEvidence:", "AgentBuildCreateBody:"]) {
    assert.ok(spec.includes(`    ${s}`), `spec must define ${s}`);
  }
  assert.ok(spec.includes("lastEventId"), "spec must document SSE resume");
  assert.ok(spec.includes("command.finished"), "spec must document command event types");
});

test("web uses the live stream, not polling, and shows the confirm step", () => {
  const page = readSrc("../../../berahost/src/pages/agent-bera.tsx");
  assert.ok(page.includes("new EventSource(`/api/agent-bera/builds/${streamBuildId}/events`)"), "page must stream build events");
  assert.ok(!page.includes("setInterval(load"), "page must not poll the build list");
  assert.ok(page.includes("/api/agent-bera/builds/${build.id}/activity"), "timeline must read real activity rows");
  assert.ok(page.includes("Confirm &amp; build"), "awaiting-confirmation builds must offer Confirm");
  assert.ok(page.includes("elapsedMs"), "finished builds must show the server-measured worked-for time");
});
