import { test } from "node:test";
import assert from "node:assert/strict";
import {
  patchReconnectBackoff,
  reconnectBackoffMs,
  RECONNECT_BACKOFF_MARKER,
} from "./reconnectBackoff.ts";

// Fixture: the real shapes from cloud-bera Connection/start.js
// (scheduleReconnect definition + the 'open' handler head). Kept minimal
// but verbatim so a drift in the bot's code fails loudly here instead of
// silently no-op'ing the deploy-time patch.
const FIXTURE = [
  "let _reconnecting  = false",
  "",
  "const scheduleReconnect = (delayMs = 5000) => {",
  "    if (_reconnecting) return",
  "    _reconnecting = true",
  "    setTimeout(async () => {",
  "        _reconnecting = false",
  "        await closeActiveConn()",
  "        startBot().catch(e => {",
  "            console.error('[FATAL]', e.message)",
  "            scheduleReconnect(15000)",
  "        })",
  "    }, delayMs)",
  "}",
  "",
  "        if (connection === 'open') {",
  "            _isOnline = true",
  "            if (!global.botReadyAt) global.botReadyAt = Math.floor(Date.now() / 1000)",
  "        }",
  "",
].join("\n");

test("reconnectBackoffMs: first retry keeps the bot delay, then doubles, capped at 120s", () => {
  assert.equal(reconnectBackoffMs(8000, 1), 8000);
  assert.equal(reconnectBackoffMs(8000, 2), 16000);
  assert.equal(reconnectBackoffMs(8000, 3), 32000);
  assert.equal(reconnectBackoffMs(8000, 5), 120000); // 128000 capped
  assert.equal(reconnectBackoffMs(5000, 1), 5000);
  assert.equal(reconnectBackoffMs(6000, 4), 48000);
  assert.equal(reconnectBackoffMs(15000, 4), 120000);
});

test("patch applies to the real cloud-bera shape and is idempotent", () => {
  const patched = patchReconnectBackoff(FIXTURE);
  assert.ok(patched, "expected the fixture to patch");
  assert.ok(patched!.includes(RECONNECT_BACKOFF_MARKER));
  assert.ok(patched!.includes("let _bhReconnectAttempts = 0"));
  assert.ok(patched!.includes("}, backoffMs)"));
  assert.ok(!patched!.includes("}, delayMs)"));
  assert.ok(patched!.includes("Math.pow(2, _bhReconnectAttempts - 1), 120000)"));
  assert.ok(patched!.includes("if (typeof _bhReconnectAttempts !== 'undefined') _bhReconnectAttempts = 0"));
  // Original behaviour preserved: first retry still uses the given delay.
  assert.ok(patched!.includes("scheduleReconnect(15000)"));
  // Second application is a no-op.
  assert.equal(patchReconnectBackoff(patched!), null);
});

test("patch returns null when the file is not a patchable cloud-bera start.js", () => {
  assert.equal(patchReconnectBackoff("const x = 1;\n"), null);
  assert.equal(patchReconnectBackoff(""), null);
  // Missing the 'open' handler: all-or-nothing, no half patch.
  const partial = FIXTURE.split("\n").slice(0, 13).join("\n");
  assert.equal(patchReconnectBackoff(partial), null);
});

test("patchReconnectBackoff is self-contained (safe to stringify into the deploy-time .cjs)", () => {
  const src = patchReconnectBackoff.toString();
  assert.ok(!src.includes("RECONNECT_BACKOFF_MARKER"), "must use literals, not module constants");
  assert.ok(!src.includes("require("), "must not import anything");
  assert.ok(!src.includes("import "), "must not import anything");
});
