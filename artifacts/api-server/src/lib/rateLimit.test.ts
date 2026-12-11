import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { checkRateLimit, __resetRateLimits } from "./rateLimit.ts";

beforeEach(() => __resetRateLimits());

test("allows up to maxAttempts inside the window, then blocks", () => {
  const now = 1_000_000;
  for (let i = 0; i < 5; i++) {
    assert.equal(checkRateLimit("u:1:redeem", 5, 60_000, now).allowed, true);
  }
  const blocked = checkRateLimit("u:1:redeem", 5, 60_000, now);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSeconds > 0);
  assert.ok(blocked.retryAfterSeconds <= 60);
});

test("allows again once the window slides past", () => {
  assert.equal(checkRateLimit("u:1:redeem", 1, 1_000, 0).allowed, true);
  assert.equal(checkRateLimit("u:1:redeem", 1, 1_000, 500).allowed, false);
  assert.equal(checkRateLimit("u:1:redeem", 1, 1_000, 1_001).allowed, true);
});

test("tracks buckets independently per key (per user / action)", () => {
  assert.equal(checkRateLimit("u:1:redeem", 1, 60_000, 0).allowed, true);
  assert.equal(checkRateLimit("u:2:redeem", 1, 60_000, 0).allowed, true);
  assert.equal(checkRateLimit("u:1:github-token", 1, 60_000, 0).allowed, true);
  assert.equal(checkRateLimit("u:1:redeem", 1, 60_000, 0).allowed, false);
});

test("reports a retry delay no larger than the window", () => {
  checkRateLimit("u:9:paircode", 1, 30_000, 5_000);
  const blocked = checkRateLimit("u:9:paircode", 1, 30_000, 6_000);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterSeconds, 29);
});
