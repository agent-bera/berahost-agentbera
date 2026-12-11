// Per-user rate limit for Agent Bera build creation (POST
// /agent-bera/builds). The generic /api/agent/* limiter does not cover
// the legacy build routes, and a build is the most expensive thing a
// user can ask for (AI planning + generation + npm install + a live
// deployment), so creation gets its own small bucket: 10 builds per
// user per hour by default (AGENT_BUILD_CREATE_MAX /
// AGENT_BUILD_CREATE_WINDOW_MS override it). In-memory, per process —
// correct here because this process is the only writer on a BeraHost
// host; buckets reset on restart and are NOT shared across processes.
// This is abuse throttling, not a billing quota: the plan's web-app
// allowance is still enforced separately in the route.
import type { Request, Response, NextFunction } from "express";

type Bucket = number[]; // epoch-ms timestamps of allowed attempts in window
const buckets = new Map<string, Bucket>();

export function agentBuildCreateLimitConfig(): { max: number; windowMs: number } {
  const max = Number(process.env.AGENT_BUILD_CREATE_MAX);
  const windowMs = Number(process.env.AGENT_BUILD_CREATE_WINDOW_MS);
  return {
    max: Number.isFinite(max) && max > 0 ? Math.floor(max) : 10,
    windowMs: Number.isFinite(windowMs) && windowMs > 0 ? Math.floor(windowMs) : 3_600_000,
  };
}

/** Test helper: drop every bucket. */
export function resetAgentBuildCreateLimits(): void {
  buckets.clear();
}

/** Express middleware. Runs AFTER requireAny so (req as any).user is
 *  set; falls back to the client IP for unauthenticated callers (which
 *  should already have been rejected). Answers 429 with Retry-After
 *  and a typed body when the bucket is full. */
export function agentBuildCreateLimit(req: Request, res: Response, next: NextFunction): void {
  const { max, windowMs } = agentBuildCreateLimitConfig();
  const user = (req as any).user;
  const key = `agent-build-create:${user?.id ?? `ip:${req.ip ?? "unknown"}`}`;
  const now = Date.now();
  let bucket = buckets.get(key);
  if (!bucket) {
    bucket = [];
    buckets.set(key, bucket);
  }
  const cutoff = now - windowMs;
  let drop = 0;
  while (drop < bucket.length && bucket[drop]! <= cutoff) drop++;
  if (drop > 0) bucket.splice(0, drop);
  if (buckets.size > 10_000) {
    for (const [k, b] of buckets) if (!b.length || b[b.length - 1]! <= cutoff) buckets.delete(k);
  }
  if (bucket.length >= max) {
    const retryAfterSeconds = Math.max(1, Math.ceil((bucket[0]! + windowMs - now) / 1000));
    res.setHeader("Retry-After", String(retryAfterSeconds));
    res.status(429).json({
      error: `Too many Agent Bera builds — limit is ${max} per ${Math.round(windowMs / 60000)} minute(s). Retry after ${retryAfterSeconds}s.`,
      code: "RATE_LIMITED",
      retryAfterSeconds,
    });
    return;
  }
  bucket.push(now);
  next();
}
