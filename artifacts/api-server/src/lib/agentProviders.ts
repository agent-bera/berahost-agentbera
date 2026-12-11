// Free-model provider ladder for Agent Bera — a TypeScript port of Bera
// AI's free-model brain (cloud-bera Library/actions/brain.js, PR #78),
// adapted to Agent Bera's single-prompt ChatProvider shape.
//
// The same ladders Bera AI uses, measured 2026-12-09:
//   coding seats (code/frontend/debug/replan — agent/build work):
//     OpenRouter Flint → Gemini Hydrogen → Groq 120B → OpenRouter Nemotron → Casper
//   summary seat (chat-like): Gemini Flash-Lite → Groq GPT-OSS-20B → Groq Qwen → Casper
//   router seat:               Gemini Flash-Lite → Groq GPT-OSS-20B → Groq Qwen → Casper
// Casper (apiz.xcasper.space, keyless, Bera's friend's service) is always
// LAST, exactly as in Bera AI — it is the fallback, never the first try.
//
// Keys are env-only and read AT CALL TIME: GEMINI_API_KEY, GROQ_API_KEY,
// OPENROUTER_API_KEY. A missing key means that provider is SKIPPED —
// never fetched, never erroring — so a host with no keys behaves exactly
// as before (Casper chains only). Keys are never logged, never included
// in error messages, and never persisted; provider errors are sanitised
// to a bare status/cause string.
//
// Differences from Bera AI's brain.js (deliberate):
//  - Gemini sends its key as the `x-goog-api-key` HEADER, not a `?key=`
//    URL parameter, so the key can never land in a log line or a URL.
//  - OpenRouter's HTTP-Referer names this repo (agent-bera), not cloud-bera.
//  - No console logging: skips/failures surface through the caller's
//    chain (agentAi.ts chatChain aggregates them into its error), and
//    freeProviderStatus() exposes the state for ops instead.
//  - Moonshot/Kimi stays FIRST when MOONSHOT_API_KEY is set — Bera's
//    2026-11-29 primary-brain decision — but that prepend lives in
//    agentAi.ts seatChain(), not here; this module is only the free
//    ladder that runs after it.
//
// Sensitive turns: Bera AI's rule, ported verbatim — anything carrying
// stored private data (people memory, user secrets) goes STRAIGHT to
// the Casper chain, because free tiers may retain/train on prompts
// (some OpenRouter free hosts may retain prompts). Agent Bera's
// pipeline sends no private data today (prompts carry env-var NAMES
// only, never values), so every current call runs non-sensitive; the
// flag exists for future callers (agentMemory context, user secrets)
// and is honoured in agentAi.ts seatChain({ sensitive: true }).
// Vision ladder (Bera AI): Gemini Flash-Lite → Groq Qwen → Casper Qwen.

export type FreeProviderName = "gemini" | "groq" | "openrouter";
export type FreeSlot = "lite" | "hard" | "fast" | "chat" | "coding";

export type AgentChatProvider = (prompt: string, timeoutMs: number) => Promise<string>;

const env = (name: string, fallback: string): string => {
  const v = process.env[name];
  return v == null || v === "" ? fallback : v;
};

const MODELS = {
  geminiLite: () => env("BERA_MODEL_GEMINI_LITE", "gemini-3.5-flash-lite"),
  geminiHard: () => env("BERA_MODEL_GEMINI_HARD", "gemini-4-hydrogen"),
  geminiVision: () => env("BERA_MODEL_GEMINI_VISION", "gemini-3.5-flash-lite"),
  groqChat: () => env("BERA_MODEL_GROQ_CHAT", "qwen/qwen3.8-27b"),
  groqFast: () => env("BERA_MODEL_GROQ_FAST", "openai/gpt-oss-20b"),
  groqHard: () => env("BERA_MODEL_GROQ_HARD", "openai/gpt-oss-120b"),
  openrouterCoding: () => env("BERA_MODEL_OPENROUTER_CODING", "recursive/flint-v1.1:free"),
  openrouterHard: () => env("BERA_MODEL_OPENROUTER_HARD", "nvidia/nemotron-3-ultra-550b-a55b:free"),
};

// Conservative daily caps, under the researched free limits
// (Flash-Lite ~500 RPD, Hydrogen ~20 RPD, Groq 1,000 RPD/model,
// OpenRouter 50 RPD account-wide).
const DAILY_CAPS: Record<string, number> = {
  "gemini:lite": 450,
  "gemini:hard": 18,
  "groq:chat": 900,
  "groq:fast": 900,
  "groq:hard": 900,
  "openrouter:coding": 40,
  "openrouter:hard": 40,
};

// Per-attempt caps (ms). A provider that has not answered by its cap is
// abandoned for the next one instead of holding the build hostage.
const ATTEMPT_CAPS: Record<string, number> = {
  "gemini:lite": 12000,
  "gemini:hard": 20000,
  "groq:fast": 8000,
  "groq:chat": 10000,
  "groq:hard": 12000,
  "openrouter:hard": 15000,
  "openrouter:coding": 20000,
};

const _usage = new Map<string, number>(); // "provider:slot:YYYY-MM-DD" -> count
const _cooldownUntil = new Map<string, number>(); // "provider:slot" -> epoch ms
let _fetch: typeof fetch = (...args) => fetch(...args);

/** Test hooks (mirror Bera AI's brain._setFetchForTests/_resetForTests). */
export function __setFetchForTests(fn: typeof fetch): void {
  _fetch = fn;
}
export function __resetFreeProvidersForTests(): void {
  _usage.clear();
  _cooldownUntil.clear();
  _fetch = (...args) => fetch(...args);
}

const _dayKey = (): string => new Date().toISOString().slice(0, 10);
const _slotKey = (provider: string, slot: string): string => `${provider}:${slot}`;

export class FreeProviderError extends Error {
  provider: string;
  status: number;
  retryAfter?: string;
  constructor(provider: string, status: number, message?: string) {
    super(message || `${provider} HTTP ${status}`);
    this.name = "FreeProviderError";
    this.provider = provider;
    this.status = status;
  }
}

function providerEnabled(provider: FreeProviderName): boolean {
  if (process.env.BERA_BRAIN_FREE === "0") return false;
  if (process.env[`BERA_BRAIN_${provider.toUpperCase()}`] === "0") return false;
  return true;
}

const KEY_NAME: Record<FreeProviderName, string> = {
  gemini: "GEMINI_API_KEY",
  groq: "GROQ_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
};

/** The env key for a provider, or null when it is not configured. Never logs. */
export function freeProviderKey(provider: FreeProviderName): string | null {
  return process.env[KEY_NAME[provider]] || null;
}

function capReached(provider: string, slot: string): boolean {
  const cap = DAILY_CAPS[_slotKey(provider, slot)];
  if (!cap) return false;
  return (_usage.get(`${_slotKey(provider, slot)}:${_dayKey()}`) || 0) >= cap;
}

function countUse(provider: string, slot: string): void {
  const key = `${_slotKey(provider, slot)}:${_dayKey()}`;
  _usage.set(key, (_usage.get(key) || 0) + 1);
}

function onCooldown(provider: string, slot: string): boolean {
  return (_cooldownUntil.get(_slotKey(provider, slot)) || 0) > Date.now();
}

function coolDown(provider: string, slot: string, retryAfterSec?: string | number): void {
  const ms = Math.min(Math.max(Number(retryAfterSec) || 60, 5), 3600) * 1000;
  _cooldownUntil.set(_slotKey(provider, slot), Date.now() + ms);
}

function modelFor(provider: FreeProviderName, slot: FreeSlot): string {
  if (provider === "gemini") return slot === "hard" ? MODELS.geminiHard() : MODELS.geminiLite();
  if (provider === "groq") return slot === "hard" ? MODELS.groqHard() : slot === "fast" ? MODELS.groqFast() : MODELS.groqChat();
  return slot === "coding" ? MODELS.openrouterCoding() : MODELS.openrouterHard();
}

/** Skip reasons that mean "do not even fetch": disabled, no key, daily cap, cooldown. */
function skipReason(provider: FreeProviderName, slot: FreeSlot): string | null {
  if (!providerEnabled(provider)) return "disabled";
  if (!freeProviderKey(provider)) return "no-key";
  if (capReached(provider, slot)) return "daily-cap";
  if (onCooldown(provider, slot)) return "cooldown";
  return null;
}

// --- Gemini (generateContent) ----------------------------------------------
async function geminiChat(prompt: string, slot: FreeSlot, timeoutMs: number): Promise<string> {
  const model = modelFor("gemini", slot);
  const key = freeProviderKey("gemini");
  if (!key) throw new FreeProviderError("gemini", 0, "Gemini is not configured");
  const cap = ATTEMPT_CAPS[_slotKey("gemini", slot)] ?? 15000;
  const res = await _fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }] }),
    signal: AbortSignal.timeout(Math.min(timeoutMs, cap)),
  });
  const data: any = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new FreeProviderError("gemini", res.status, data?.error?.message);
    err.retryAfter = res.headers?.get?.("retry-after") ?? undefined;
    throw err;
  }
  const text = (data?.candidates?.[0]?.content?.parts ?? [])
    .map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("").trim();
  if (!text) throw new FreeProviderError("gemini", 200, "empty response");
  return text;
}

// --- OpenAI-compatible chat (Groq, OpenRouter) ------------------------------
async function openAiChat(provider: "groq" | "openrouter", slot: FreeSlot, prompt: string, timeoutMs: number): Promise<string> {
  const model = modelFor(provider, slot);
  const key = freeProviderKey(provider);
  if (!key) throw new FreeProviderError(provider, 0, `${provider} is not configured`);
  const url = provider === "groq"
    ? "https://api.groq.com/openai/v1/chat/completions"
    : "https://openrouter.ai/api/v1/chat/completions";
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${key}`,
  };
  if (provider === "openrouter") {
    headers["HTTP-Referer"] = "https://github.com/agent-bera/berahost-agentbera";
    headers["X-Title"] = "Agent Bera";
  }
  const cap = ATTEMPT_CAPS[_slotKey(provider, slot)] ?? 15000;
  const res = await _fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: prompt }],
      max_tokens: 4096,
    }),
    signal: AbortSignal.timeout(Math.min(timeoutMs, cap)),
  });
  const data: any = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new FreeProviderError(provider, res.status, data?.error?.message);
    err.retryAfter = res.headers?.get?.("retry-after") ?? undefined;
    throw err;
  }
  const text = String(data?.choices?.[0]?.message?.content || "").trim();
  if (!text) throw new FreeProviderError(provider, 200, "empty response");
  return text;
}

// --- One ladder rung ---------------------------------------------------------
// A rung that is skipped returns "" (no fetch, no error) so the caller's
// chain moves to the next provider. A rung that is attempted and fails
// THROWS a sanitised FreeProviderError; the caller records it and fails
// over. 429 cools the rung down (Retry-After, clamped 5s–3600s);
// 503 (overloaded) cools it for 60s.
function ladderRung(provider: FreeProviderName, slot: FreeSlot): AgentChatProvider {
  return async (prompt, timeoutMs) => {
    if (skipReason(provider, slot)) return "";
    countUse(provider, slot);
    try {
      if (provider === "gemini") return await geminiChat(prompt, slot, timeoutMs);
      return await openAiChat(provider, slot, prompt, timeoutMs);
    } catch (e: any) {
      if (e instanceof FreeProviderError) {
        if (e.status === 429) coolDown(provider, slot, e.retryAfter);
        if (e.status === 503) coolDown(provider, slot, 60);
      }
      throw e;
    }
  };
}

// Bera AI's ladders, per seat kind. Coding seats are agent/build work,
// so they run the coding ladder (OpenRouter Flint first); the summary
// and router seats are chat-like and run the everyday ladder.
const CODING_LADDER: Array<[FreeProviderName, FreeSlot]> = [
  ["openrouter", "coding"],
  ["gemini", "hard"],
  ["groq", "hard"],
  ["openrouter", "hard"],
];
const CHAT_LADDER: Array<[FreeProviderName, FreeSlot]> = [
  ["gemini", "lite"],
  ["groq", "fast"],
  ["groq", "chat"],
];

export type AgentSeatKind = "code" | "frontend" | "debug" | "summary" | "replan" | "router";

/** The free-provider rungs for a seat, in Bera AI's order. The caller
 *  appends its Casper chain after these; Casper stays last. */
export function freeLadderForSeat(seat: AgentSeatKind): AgentChatProvider[] {
  const ladder = seat === "summary" || seat === "router" ? CHAT_LADDER : CODING_LADDER;
  return ladder.map(([provider, slot]) => ladderRung(provider, slot));
}

/** Ops status: which free providers are configured/enabled, their
 *  models, and whether each rung is capped or cooling down. Key VALUES
 *  are never included — only whether a key is set. */
export function freeProviderStatus(): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const [provider, slot] of [...CODING_LADDER, ...CHAT_LADDER]) {
    const key = `${provider}:${slot}`;
    if (out.some((r) => r.key === key)) continue;
    out.push({
      key,
      provider,
      slot,
      model: modelFor(provider, slot),
      keyConfigured: Boolean(freeProviderKey(provider)),
      enabled: providerEnabled(provider),
      dailyCap: DAILY_CAPS[key] ?? null,
      usedToday: _usage.get(`${key}:${_dayKey()}`) || 0,
      onCooldown: onCooldown(provider, slot),
    });
  }
  return out;
}

// --- Vision over the free ladder --------------------------------------------
// Bera AI vision ladder: Gemini Flash-Lite → Groq Qwen → (caller falls
// back to Casper Qwen). Returns "" when no free provider answers, so
// the caller keeps its existing Casper fallback. Image input is the
// same data-URI the callers already carry.
async function geminiVision(imageDataUri: string, query: string, timeoutMs: number): Promise<string> {
  const key = freeProviderKey("gemini");
  if (!key) return "";
  const model = MODELS.geminiVision();
  const m = imageDataUri.match(/^data:([^;]+);base64,(.+)$/);
  if (!m) return "";
  const res = await _fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: query }, { inline_data: { mime_type: m[1], data: m[2] } }] }],
    }),
    signal: AbortSignal.timeout(Math.min(timeoutMs, 15000)),
  });
  const data: any = await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 429) coolDown("gemini", "lite", res.headers?.get?.("retry-after") ?? undefined);
    return "";
  }
  return (data?.candidates?.[0]?.content?.parts ?? [])
    .map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("").trim();
}

async function groqVision(imageDataUri: string, query: string, timeoutMs: number): Promise<string> {
  const key = freeProviderKey("groq");
  if (!key) return "";
  const res = await _fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: MODELS.groqChat(),
      messages: [{ role: "user", content: [{ type: "text", text: query }, { type: "image_url", image_url: { url: imageDataUri } }] }],
      max_tokens: 1024,
    }),
    signal: AbortSignal.timeout(Math.min(timeoutMs, 12000)),
  });
  const data: any = await res.json().catch(() => null);
  if (!res.ok) return "";
  return String(data?.choices?.[0]?.message?.content || "").trim();
}

/** Vision via the free ladder (Gemini Flash-Lite, then Groq Qwen).
 *  "" means "no free provider answered" — the caller falls back to
 *  Casper Qwen exactly as before. Never throws. */
export async function visionViaFreeLadder(imageDataUri: string, query: string, timeoutMs = 45000): Promise<string> {
  if (!skipReason("gemini", "lite")) {
    try {
      const t = await geminiVision(imageDataUri, query, timeoutMs);
      if (t) return t;
    } catch { /* fall through to Groq */ }
  }
  if (!skipReason("groq", "chat")) {
    try {
      const t = await groqVision(imageDataUri, query, timeoutMs);
      if (t) return t;
    } catch { /* fall through to the caller's Casper fallback */ }
  }
  return "";
}
