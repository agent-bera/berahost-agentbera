import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BOT_LAUNCH_MARKER,
  isBotLaunchLine,
  isActiveDeploymentStatus,
  botPortForDeployment,
  isValidEnvKey,
  formatEnvFile,
  parsePsMetrics,
} from "./deploymentStatus.ts";

test("launch marker flips deploying -> running only at bot launch", () => {
  assert.equal(isBotLaunchLine(BOT_LAUNCH_MARKER), true);
  assert.equal(isBotLaunchLine(`  ${BOT_LAUNCH_MARKER}  `), true);
  // Install/clone output must NOT count as running.
  assert.equal(isBotLaunchLine("[BERAHOST] Cloning repository (shallow)..."), false);
  assert.equal(isBotLaunchLine("[BERAHOST] Restoring node_modules from cache (bot_2)..."), false);
  assert.equal(isBotLaunchLine("WARN deprecated fluent-ffmpeg@2.1.3"), false);
  // A bot printing the marker inside a longer line must not flip status early.
  assert.equal(isBotLaunchLine(`bot says ${BOT_LAUNCH_MARKER} soon`), false);
});

test("deploying counts as active for plan limits and start guard", () => {
  assert.equal(isActiveDeploymentStatus("running"), true);
  assert.equal(isActiveDeploymentStatus("deploying"), true);
  assert.equal(isActiveDeploymentStatus("stopped"), false);
  assert.equal(isActiveDeploymentStatus("crashed"), false);
  assert.equal(isActiveDeploymentStatus(null), false);
});

test("port formula wraps identically for alloc and cleanup", () => {
  assert.equal(botPortForDeployment(13), 3113);
  assert.equal(botPortForDeployment(4999), 8099);
  assert.equal(botPortForDeployment(5000), 3100);
  assert.equal(botPortForDeployment(5013), 3113);
});

test("env keys are validated", () => {
  assert.equal(isValidEnvKey("OWNER_NUMBER"), true);
  assert.equal(isValidEnvKey("_X1"), true);
  assert.equal(isValidEnvKey("1BAD"), false);
  assert.equal(isValidEnvKey("BAD-KEY"), false);
  assert.equal(isValidEnvKey("BAD KEY"), false);
  assert.equal(isValidEnvKey(""), false);
});

test("env file quoting prevents value injection", () => {
  const out = formatEnvFile({
    OWNER_NUMBER: "254116763755",
    GREETING: "hello # world",
    EVIL: 'x"\nINJECTED=1',
    "BAD-KEY": "dropped",
  });
  assert.match(out, /^OWNER_NUMBER="254116763755"$/m);
  assert.match(out, /^GREETING="hello # world"$/m);
  assert.match(out, /^EVIL="x\\"\\nINJECTED=1"$/m);
  assert.doesNotMatch(out, /^INJECTED=/m);
  assert.doesNotMatch(out, /BAD-KEY/);
});

test("ps metrics sum the whole process group", () => {
  const out = " 0.0  2048   1\n12.5 131072  11\n 1.5  6144   4\n";
  assert.deepEqual(parsePsMetrics(out), { cpu: 14, memMb: 136, threads: 16 });
  assert.deepEqual(parsePsMetrics(""), { cpu: 0, memMb: 0, threads: 0 });
  assert.deepEqual(parsePsMetrics("garbage line here"), { cpu: 0, memMb: 0, threads: 0 });
});
