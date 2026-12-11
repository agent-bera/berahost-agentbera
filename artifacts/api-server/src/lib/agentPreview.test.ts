import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  PREVIEW_TTL_MS,
  previewPath,
  isPreviewExpired,
  startPreview,
  stopPreview,
  getPreview,
  waitPreviewDecision,
  resolvePreviewDecision,
} from "./agentPreview.ts";

test("preview TTL is 30 minutes", () => {
  assert.equal(PREVIEW_TTL_MS, 30 * 60 * 1000);
});

test("previewPath is the API proxy path, never a raw port", () => {
  assert.equal(previewPath(42), "/api/agent-bera/builds/42/preview");
  assert.ok(!previewPath(42).includes("127.0.0.1"));
  assert.ok(!previewPath(42).includes(":"));
});

test("isPreviewExpired honours the expiry instant", () => {
  const expiresAt = new Date("2026-12-11T12:30:00.000Z");
  assert.equal(isPreviewExpired({ expiresAt }, new Date("2026-12-11T12:29:59.999Z")), false);
  assert.equal(isPreviewExpired({ expiresAt }, new Date("2026-12-11T12:30:00.000Z")), true);
  assert.equal(isPreviewExpired({ expiresAt }, new Date("2026-12-11T13:00:00.000Z")), true);
});

test("resolvePreviewDecision on a build with no preview returns false", () => {
  assert.equal(resolvePreviewDecision(987654, "publish"), false);
  assert.equal(getPreview(987654), null);
});

test("waitPreviewDecision on a build with no preview resolves expired at once", async () => {
  assert.equal(await waitPreviewDecision(987653), "expired");
});

// A minimal app for the live-preview tests: answers /api/health and
// serves a page at /. Written to a throwaway dir per test.
async function makeAppDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-preview-test-"));
  await fs.writeFile(
    path.join(dir, "server.js"),
    [
      "const http = require('http');",
      "const server = http.createServer((req, res) => {",
      "  if (req.url === '/api/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true })); return; }",
      "  res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<html><body>preview app</body></html>');",
      "});",
      "server.listen(Number(process.env.PORT || 3000), '127.0.0.1');",
      "",
    ].join("\n"),
  );
  return dir;
}

const dirs: string[] = [];
const previewBuilds: number[] = [];
afterEach(async () => {
  for (const id of previewBuilds.splice(0)) stopPreview(id);
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

test("startPreview boots the app and serves it on its port; stopPreview kills it", async () => {
  const dir = await makeAppDir();
  dirs.push(dir);
  const buildId = 700001;
  previewBuilds.push(buildId);
  const preview = await startPreview(buildId, 1, dir, {});
  assert.ok(preview.port >= 20000 && preview.port < 40000);
  assert.equal(preview.expiresAt.getTime() - preview.startedAt.getTime(), PREVIEW_TTL_MS);
  const page = await fetch(`http://127.0.0.1:${preview.port}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /preview app/);
  const health = await fetch(`http://127.0.0.1:${preview.port}/api/health`);
  assert.equal(health.status, 200);
  assert.equal(getPreview(buildId)?.port, preview.port);
  assert.equal(stopPreview(buildId), true);
  assert.equal(getPreview(buildId), null);
  await assert.rejects(fetch(`http://127.0.0.1:${preview.port}/`, { signal: AbortSignal.timeout(3000) }));
});

test("preview decision: publish resolves the waiter; cancel resolves it too", async () => {
  const dir = await makeAppDir();
  dirs.push(dir);
  const buildId = 700002;
  previewBuilds.push(buildId);
  await startPreview(buildId, 1, dir, {});
  const waiting = waitPreviewDecision(buildId);
  assert.equal(resolvePreviewDecision(buildId, "publish"), true);
  assert.equal(await waiting, "publish");
  // A second decision is ignored — the first one wins.
  assert.equal(resolvePreviewDecision(buildId, "cancel"), false);
  // A fresh preview's waiter resolves cancel.
  const dir2 = await makeAppDir();
  dirs.push(dir2);
  const buildId2 = 700003;
  previewBuilds.push(buildId2);
  await startPreview(buildId2, 1, dir2, {});
  const waiting2 = waitPreviewDecision(buildId2);
  assert.equal(resolvePreviewDecision(buildId2, "cancel"), true);
  assert.equal(await waiting2, "cancel");
});

test("preview expiry stops the server and resolves the waiter as expired", async () => {
  const dir = await makeAppDir();
  dirs.push(dir);
  const buildId = 700004;
  previewBuilds.push(buildId);
  const preview = await startPreview(buildId, 1, dir, {}, { ttlMs: 150 });
  const waiting = waitPreviewDecision(buildId);
  assert.equal(await waiting, "expired");
  assert.equal(getPreview(buildId), null);
  await assert.rejects(fetch(`http://127.0.0.1:${preview.port}/`, { signal: AbortSignal.timeout(3000) }));
});

test("startPreview throws when the app never answers health — nothing to preview", async () => {
  const dir = await makeAppDir();
  dirs.push(dir);
  await fs.writeFile(
    path.join(dir, "server.js"),
    "throw new Error('boom on boot');\n",
  );
  await assert.rejects(startPreview(700005, 1, dir, {}), /did not start/);
  assert.equal(getPreview(700005), null);
});
