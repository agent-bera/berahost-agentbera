// Agent Bera local preview — "preview locally first".
//
// After Gate 1 passes, the sandbox server that just proved the app
// works is KEPT ALIVE instead of killed, and the user gets to open it
// in their browser before anything is published to GitHub or deployed.
// Nothing publishes while a preview is waiting: the pipeline pauses
// at status "awaiting_preview" until the user publishes, cancels, or
// the preview expires.
//
// The preview server is the same throwaway sandbox the gate booted:
// same jailed workspace, same scrubbed environment (only PATH/HOME/
// TMPDIR plus the app's own env vars — platform secrets are never
// visible to the generated code), same health check. The browser
// reaches it through GET /agent-bera/builds/:id/preview, which proxies
// to the sandbox port on localhost — the port itself is never exposed.
//
// Lifetime: 30 minutes (PREVIEW_TTL_MS). Publishing, cancelling, or
// expiry kills the server. A platform restart ends every preview: the
// child processes die with it, and a build left in "awaiting_preview"
// can be retried — its plan is still stored on the row.

import { spawn, type ChildProcess } from "child_process";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The preview child's environment: MINIMAL by construction, the same
// rule as the test gate (lib/agentTest.ts) — only PATH/HOME/TMPDIR
// plus the app's own env vars and the few values the preview itself
// sets (PORT, NODE_ENV). Generated code can never read a platform
// secret from its environment, because it is not there. Duplicated
// here (rather than imported) so this module stays dependency-free
// and unit-testable without the AI/provider import chain.
function scrubbedChildEnv(cwd: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: cwd,
    TMPDIR: cwd,
    LANG: "C.UTF-8",
    TERM: "dumb",
    ...extra,
  };
}

async function waitForServer(port: number, child: ChildProcess, timeoutMs = 25000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) return false;
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(3000) });
      if (r.status > 0) return true;
    } catch { /* not up yet */ }
    await sleep(500);
  }
  return false;
}

export const PREVIEW_TTL_MS = 30 * 60 * 1000;

export type PreviewDecision = "publish" | "cancel" | "expired";

export interface Preview {
  buildId: number;
  userId: number;
  port: number;
  dir: string;
  startedAt: Date;
  expiresAt: Date;
}

interface PreviewEntry extends Preview {
  child: ChildProcess;
  timer: NodeJS.Timeout;
  resolveDecision: (d: PreviewDecision) => void;
  decisionSettled: boolean;
  settledDecision: PreviewDecision | null;
}

const previews = new Map<number, PreviewEntry>();

function settle(entry: PreviewEntry, decision: PreviewDecision): void {
  if (entry.decisionSettled) return;
  entry.decisionSettled = true;
  entry.settledDecision = decision;
  entry.resolveDecision(decision);
}

/** The public path a preview is served on (proxied by the API). */
export function previewPath(buildId: number): string {
  return `/api/agent-bera/builds/${buildId}/preview`;
}

/** True when a preview record is past its expiry. Pure, for tests. */
export function isPreviewExpired(preview: { expiresAt: Date }, now: Date = new Date()): boolean {
  return now.getTime() >= preview.expiresAt.getTime();
}

/** The live preview for a build, or null when there is none / it expired. */
export function getPreview(buildId: number): Preview | null {
  const entry = previews.get(buildId);
  if (!entry) return null;
  if (isPreviewExpired(entry)) {
    stopPreview(buildId);
    return null;
  }
  return {
    buildId: entry.buildId,
    userId: entry.userId,
    port: entry.port,
    dir: entry.dir,
    startedAt: entry.startedAt,
    expiresAt: entry.expiresAt,
  };
}

/** Kill a preview server and drop its record. Safe to call twice. */
export function stopPreview(buildId: number): boolean {
  const entry = previews.get(buildId);
  if (!entry) return false;
  previews.delete(buildId);
  clearTimeout(entry.timer);
  try { entry.child.kill("SIGKILL"); } catch { /* already dead */ }
  return true;
}

/**
 * Wait for the user's preview decision. Resolves "publish" when the
 * publish endpoint is called, "cancel" on cancel, "expired" when the
 * TTL runs out. Never rejects.
 */
export function waitPreviewDecision(buildId: number): Promise<PreviewDecision> {
  const entry = previews.get(buildId);
  if (!entry) return Promise.resolve("expired");
  return new Promise<PreviewDecision>((resolve) => {
    entry.resolveDecision = (d) => resolve(d);
    // If the decision was already settled before this waiter attached
    // (publish/cancel arriving between start and await), resolve at
    // once with the decision that was actually made.
    if (entry.decisionSettled && entry.settledDecision) resolve(entry.settledDecision);
  });
}

/** Resolve a waiting preview decision from a route (publish / cancel). Returns false when there is no preview, or one was already made. */
export function resolvePreviewDecision(buildId: number, decision: Exclude<PreviewDecision, "expired">): boolean {
  const entry = previews.get(buildId);
  if (!entry || entry.decisionSettled) return false;
  settle(entry, decision);
  return true;
}

/**
 * Boot the already-tested project in its sandbox workspace and keep it
 * running as this build's preview. Kills any previous preview for the
 * build first. Throws when the server does not answer /api/health —
 * the pipeline treats that as a failed build, never as a reason to
 * publish blind.
 */
export async function startPreview(
  buildId: number,
  userId: number,
  dir: string,
  envVars: Record<string, string> = {},
  opts?: { ttlMs?: number },
): Promise<Preview> {
  stopPreview(buildId);
  const ttlMs = opts?.ttlMs ?? PREVIEW_TTL_MS;
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, ["server.js"], {
    cwd: dir,
    env: scrubbedChildEnv(dir, { ...envVars, PORT: String(port), NODE_ENV: "test" }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const up = await waitForServer(port, child);
  if (!up) {
    try { child.kill("SIGKILL"); } catch { /* already dead */ }
    throw new Error("The preview server did not start — the app passed its endpoint tests but would not boot for preview, so nothing was published.");
  }
  const startedAt = new Date();
  const expiresAt = new Date(startedAt.getTime() + ttlMs);
  let entry: PreviewEntry;
  const timer = setTimeout(() => {
    // Expiry ends the preview even if nobody is watching: kill the
    // server, then resolve the waiting pipeline as expired.
    stopPreview(buildId);
    settle(entry, "expired");
  }, ttlMs);
  // A crashed preview server ends the wait the same way a TTL does —
  // the pipeline must never hang forever on a dead preview.
  child.once("exit", () => {
    if (previews.get(buildId) === entry && !entry.decisionSettled) {
      stopPreview(buildId);
      settle(entry, "expired");
    }
  });
  entry = {
    buildId, userId, port, dir, startedAt, expiresAt, child, timer,
    resolveDecision: () => {},
    decisionSettled: false,
    settledDecision: null,
  };
  previews.set(buildId, entry);
  return { buildId, userId, port, dir, startedAt, expiresAt };
}
