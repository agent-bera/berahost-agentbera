import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  MANAGED_PUBLIC_URL,
  isBackendOrigin,
  publicBaseUrl,
  publicUrlFor,
  withRequestOrigin,
} from "./publicUrl.ts";

const NEW_HOST = "https://berahost-fbeiqtj7.manus.space";
const OLD_HOST = "https://berahost-gbyspbc3.manus.space";
const BACKEND = "https://c3q3ydjk3b-nwzcgflirq-ue.a.run.app";

function req(host: string, protocol = "https", forwardedHost?: string) {
  const headers: Record<string, string> = { host };
  if (forwardedHost) headers["x-forwarded-host"] = forwardedHost;
  return {
    protocol,
    get: (name: string) => headers[name.toLowerCase()],
  };
}

afterEach(() => {
  delete process.env.PUBLIC_URL;
  delete process.env.FRONTEND_URL;
  delete process.env.REPLIT_DOMAINS;
});

test("default public URL is the current managed host, never the old host", () => {
  assert.equal(MANAGED_PUBLIC_URL, NEW_HOST);
  assert.equal(publicBaseUrl(), NEW_HOST);
  assert.equal(publicUrlFor("site-d505be35610dd8"), `${NEW_HOST}/web/site-d505be35610dd8`);
});

test("a configured backend (*.run.app) origin is ignored, not minted", () => {
  process.env.PUBLIC_URL = `${BACKEND}/`;
  assert.equal(publicBaseUrl(), NEW_HOST);
  assert.equal(publicUrlFor("site-abc"), `${NEW_HOST}/web/site-abc`);
  assert.ok(!publicUrlFor("site-abc").includes("run.app"));
});

test("a configured public manus.space origin is honoured", () => {
  process.env.PUBLIC_URL = "https://berahost-example.manus.space/";
  assert.equal(publicBaseUrl(), "https://berahost-example.manus.space");
});

test("isBackendOrigin recognises Cloud Run backend origins only", () => {
  assert.equal(isBackendOrigin("c3q3ydjk3b-nwzcgflirq-ue.a.run.app"), true);
  assert.equal(isBackendOrigin(`${BACKEND}/web/site-1`), true);
  assert.equal(isBackendOrigin("berahost-fbeiqtj7.manus.space"), false);
  assert.equal(isBackendOrigin(OLD_HOST), false);
});

test("withRequestOrigin never rebases onto a backend request host", () => {
  const stored = `${OLD_HOST}/web/site-d505be35610dd8`;
  // The app calls the API through the backend host: Host is run.app.
  assert.equal(withRequestOrigin(stored, req("c3q3ydjk3b-nwzcgflirq-ue.a.run.app")), stored);
  // Same for a live-check URL minted on the old host.
  assert.equal(
    withRequestOrigin(`${OLD_HOST}/web/site-1`, req("x-y.a.run.app")),
    `${OLD_HOST}/web/site-1`,
  );
});

test("withRequestOrigin rebases onto a public request host, preferring X-Forwarded-Host", () => {
  const stored = `${OLD_HOST}/web/site-d505be35610dd8`;
  assert.equal(
    withRequestOrigin(stored, req("berahost-fbeiqtj7.manus.space")),
    `${NEW_HOST}/web/site-d505be35610dd8`,
  );
  // Behind the proxy the raw Host is the backend, but X-Forwarded-Host
  // carries the browser-facing host — that one wins.
  assert.equal(
    withRequestOrigin(
      stored,
      req("c3q3ydjk3b-nwzcgflirq-ue.a.run.app", "https", "berahost-fbeiqtj7.manus.space"),
    ),
    `${NEW_HOST}/web/site-d505be35610dd8`,
  );
});

test("withRequestOrigin passes null/relative/unparseable values through", () => {
  assert.equal(withRequestOrigin(null, req("berahost-fbeiqtj7.manus.space")), null);
  assert.equal(withRequestOrigin("/web/site-1", req("berahost-fbeiqtj7.manus.space")), "/web/site-1");
  assert.equal(withRequestOrigin("not a url", req("berahost-fbeiqtj7.manus.space")), "not a url");
});
