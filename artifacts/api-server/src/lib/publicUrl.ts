// Public origin for BeraHost links (deployment public URLs, OAuth callbacks,
// live-check URLs).
//
// The platform runs behind the Manus front door
// (https://berahost-fbeiqtj7.manus.space), but the API server itself runs on a
// Cloud Run backend origin (*.run.app). Two failure modes bit us:
//
//  1. Hardcoded fallbacks still pointed at the OLD host
//     (berahost-gbyspbc3.manus.space), which no longer serves the platform.
//  2. Rebasing a stored URL onto the *request's* Host header produced the
//     backend origin: behind the proxy the Host header is the run.app
//     backend, so deployment links came out as
//     https://<...>.a.run.app/web/<slug> — and that URL 404s.
//
// Rules, in priority order:
//   - An explicitly configured PUBLIC_URL / FRONTEND_URL / REPLIT_DOMAINS
//     wins, unless it is itself a backend (*.run.app) origin — a backend
//     origin is never the public front door, so it is ignored.
//   - Otherwise the request's public host wins, but only when it is not a
//     backend origin. The proxy forwards the browser-facing host in
//     X-Forwarded-Host, which takes precedence over the raw Host header.
//   - Otherwise the managed host below is the default.
//
// This module is deliberately dependency-free (no DB, no logger) so unit
// tests can import it without provisioning anything.

export const MANAGED_PUBLIC_URL = "https://berahost-fbeiqtj7.manus.space";

type OriginRequest = {
  protocol: string;
  get(name: string): string | undefined;
};

/** True for Cloud Run / Manus backend origins — never a public front door. */
export function isBackendOrigin(hostOrUrl: string): boolean {
  const host = (() => {
    try {
      return new URL(hostOrUrl).hostname;
    } catch {
      return hostOrUrl.split(":")[0];
    }
  })().toLowerCase();
  return host === "run.app" || host.endsWith(".run.app");
}

function cleanBase(value: string | undefined): string {
  return (value || "").trim().replace(/\/$/, "");
}

function configuredBase(env: NodeJS.ProcessEnv = process.env): string {
  const candidates = [
    env.PUBLIC_URL,
    env.FRONTEND_URL,
    env.REPLIT_DOMAINS
      ? `https://${env.REPLIT_DOMAINS.split(",")[0].trim()}`
      : "",
  ];
  for (const candidate of candidates) {
    const base = cleanBase(candidate);
    if (!base) continue;
    // A backend origin in config (e.g. PUBLIC_URL set to the run.app URL
    // by the host) must not leak into public links.
    if (isBackendOrigin(base)) continue;
    return base;
  }
  return "";
}

/** The host the current request arrived on, preferring X-Forwarded-Host. */
export function requestHost(request?: OriginRequest): string {
  if (!request) return "";
  const forwarded = request.get("x-forwarded-host") || request.get("X-Forwarded-Host");
  const host = (forwarded ? forwarded.split(",")[0].trim() : "") || request.get("host") || "";
  return host;
}

/**
 * The base origin public links should be minted on. Prefers an explicitly
 * configured non-backend origin, then a non-backend request host, then the
 * managed host. Never returns a *.run.app origin.
 */
export function publicBaseUrl(request?: OriginRequest): string {
  const configured = configuredBase();
  if (configured) return configured;
  const host = requestHost(request);
  if (host && !isBackendOrigin(host)) {
    const protocol = request?.protocol || "https";
    return `${protocol}://${host}`.replace(/\/$/, "");
  }
  return MANAGED_PUBLIC_URL;
}

export function publicUrlFor(slug: string, request?: OriginRequest): string {
  return `${publicBaseUrl(request)}/web/${slug}`;
}

// The platform's public origin changes when it is redeployed under a new
// host, but URLs minted earlier (deployment publicUrls, a build's stored
// live-check URL) keep the old origin baked in — and the old host may no
// longer serve at all. At read time, rebase any absolute URL onto the
// origin of the request being served, so links always point at the host
// the user is actually on. Null, relative or unparseable values, requests
// without a usable host, and requests whose host is a backend (*.run.app)
// origin pass through unchanged — rebasing onto the backend origin is
// exactly the bug that produced 404ing deployment links.
export function withRequestOrigin<T extends string | null | undefined>(
  storedUrl: T,
  request?: OriginRequest,
): T {
  if (!storedUrl || !request) return storedUrl;
  const host = requestHost(request);
  if (!host || isBackendOrigin(host)) return storedUrl;
  try {
    const url = new URL(storedUrl);
    const origin = new URL(`${request.protocol}://${host}`);
    url.protocol = origin.protocol;
    url.hostname = origin.hostname;
    url.port = origin.port;
    return url.toString() as T;
  } catch {
    return storedUrl;
  }
}
