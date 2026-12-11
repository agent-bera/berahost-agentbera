import { test } from "node:test";
import assert from "node:assert/strict";
import { isConnectionReplaced } from "./connectionReplaced.ts";

// Genuine signals — must match.
const POSITIVE: string[] = [
  "Connection Replaced (error 440): another device logged in with this session.",
  "connection replaced",
  "ERROR: connectionreplaced",
  "stream errored out (conflict)",
  "Stream Errored: conflict — connection replaced by another device",
  "stream error 440",
  "error 440: connection replaced",
  "WhatsApp stream errored, code 440, socket closed",
  "disconnected: 440 conflict",
];

test("isConnectionReplaced matches genuine connection-replaced signals", () => {
  for (const line of POSITIVE) {
    assert.equal(isConnectionReplaced(line), true, line);
  }
});

// False positives that must NOT match — the deployment-4 incident was
// pnpm's "reused 440" counter tripping the old bare includes("440") check.
const NEGATIVE: string[] = [
  "Progress: resolved 458, reused 440, downloaded 0, added 0",
  "Progress: resolved 440, reused 0, downloaded 0, added 0",
  "reused 440",
  "port 440",
  "440",
  "error 4400",
  "1440 minutes",
  "count 4400",
  "listening on port 1440",
  "npm install still running... (440s elapsed)",
  "resolved 440 packages",
  "",
];

test("isConnectionReplaced ignores bare 440 counts and neighbouring numbers", () => {
  for (const line of NEGATIVE) {
    assert.equal(isConnectionReplaced(line), false, line);
  }
});

test("isConnectionReplaced handles non-string input without throwing", () => {
  assert.equal(isConnectionReplaced(null as unknown as string), false);
  assert.equal(isConnectionReplaced(undefined as unknown as string), false);
});
