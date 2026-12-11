// Minimal in-memory per-user rate limiter for API-key-write endpoints.
//
// Why this exists: the API-key equivalents of the session-only pairing,
// GitHub-connect and redeem-code endpoints accept secrets / codes, so a
// single key must not be able to hammer them (code guessing, token
// probing, log polling). The platform has no rate-limit middleware yet;
// this is a small, dependency-free sliding-window limiter keyed on the
// resolved user id (set by requireAny/requireAuth before this runs).
//
// Limits: this process is the only writer on a BeraHost host, so an
// in-memory map is correct here. Buckets reset on process restart and
// are NOT shared across processes — acceptable for abuse throttling,
// not a billing quota. Do not use it for anything quota-like.
import type { Request, Response, NextFunction } from "express";

type Bucket = number[]; // epoch-ms timestamps of allowed attempts in window
const buckets = new Map<string, Bucket>();

export function checkRateLimit(
  key: string,
  maxAttempts: number,
  windowMs: number,
  now = Date.now(),
): { allowed: boolean; retryAfterSeconds: number } {
  const cutoff = now - windowMs;
  let bucket = buckets.get(key);
  if (!bucket) {
    bucket = [];
    buckets.set(key, bucket);
  }
  // Drop attempts outside the window (in place, so the map stays small).
  let drop = 0;
  while (drop < bucket.length && bucket[drop]! <= cutoff) drop++;
  if (drop > 0) bucket.splice(0, drop);
  if (bucket.length >= maxAttempts) {
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((bucket[0]! + windowMs - now) / 1000),
    );
    return { allowed: false, retryAfterSeconds };
  }
  bucket.push(now);
  return { allowed: true, retryAfterSeconds: 0 };
}

/** Test helper: drop every bucket. */
export function __resetRateLimits(): void {
  buckets.clear();
}

/**
 * Express middleware. Must run AFTER requireAny/requireAuth so
 * (req as any).user is set; falls back to the client IP for
 * unauthenticated callers (which should already have been rejected).
 * Answers 429 with a Retry-After header when the bucket is full.
 */
export function apiRateLimit(action: string, maxAttempts: number, windowMs: number) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const user = (req as any).user;
    const key = `${action}:${user?.id ?? `ip:${req.ip ?? "unknown"}`}`;
    const result = checkRateLimit(key, maxAttempts, windowMs);
    if (!result.allowed) {
      res.setHeader("Retry-After", String(result.retryAfterSeconds));
      res.status(429).json({
        error: "Too many attempts. Wait a moment and try again.",
        retryAfterSeconds: result.retryAfterSeconds,
      });
      return;
    }
    next();
  };
}
