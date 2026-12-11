import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const spec = readFileSync(path.resolve(here, "../../../../lib/api-spec/openapi.yaml"), "utf8");
const authRoutes = readFileSync(path.resolve(here, "../routes/auth.ts"), "utf8");
const referralsRoutes = readFileSync(path.resolve(here, "../routes/referrals.ts"), "utf8");
const leaderboardRoutes = readFileSync(path.resolve(here, "../routes/leaderboard.ts"), "utf8");

/**
 * Contract guard for the v1.1.2 native-app auth + parity widening.
 * Route-level tests need a live database, which this repo's test
 * command does not have — so this file pins the wiring instead: the
 * endpoint must exist in the router AND be documented in the spec.
 * If someone removes either half, this fails loudly.
 */
test("POST /auth/login-key exists in the router and the spec", () => {
  assert.ok(authRoutes.includes('router.post("/auth/login-key"'), "auth.ts must register /auth/login-key");
  assert.ok(authRoutes.includes('generateApiKey()'), "login-key must mint an API key");
  assert.ok(authRoutes.includes('name: "BeraHost app"'), "login-key must name the key 'BeraHost app'");
  assert.ok(spec.includes("  /auth/login-key:"), "spec must document /auth/login-key");
  assert.ok(spec.includes("operationId: loginKey"), "spec must name the operation loginKey");
  assert.ok(spec.includes("LoginKeyResponse:"), "spec must define the LoginKeyResponse schema");
});

test("register accepts a display name in code and spec", () => {
  assert.ok(authRoutes.includes("displayName"), "auth.ts register must accept displayName");
  const registerBody = spec.slice(spec.indexOf("    RegisterBody:"));
  assert.ok(registerBody.includes("displayName:"), "RegisterBody must document displayName");
});

test("auth/me, profile and change-password accept API keys", () => {
  assert.ok(authRoutes.includes('router.get("/auth/me", requireAny("read")'), "/auth/me must use requireAny(read)");
  assert.ok(authRoutes.includes('router.put("/auth/profile", requireAny("write")'), "/auth/profile must use requireAny(write)");
  assert.ok(authRoutes.includes('router.post("/auth/change-password", requireAny("write")'), "/auth/change-password must use requireAny(write)");
});

test("referral claiming and my-score accept API keys", () => {
  assert.ok(
    referralsRoutes.includes('router.post("/referrals/rewards/:id/claim",requireAny("write")'),
    "reward claim must use requireAny(write)",
  );
  assert.ok(
    leaderboardRoutes.includes('router.get("/leaderboard/my-score", requireAny("read")'),
    "my-score must use requireAny(read)",
  );
});

test("admin-only routes stay session-only", () => {
  assert.ok(authRoutes.includes('requireAuth, requireAdmin'), "admin set-password must stay session+admin");
});
