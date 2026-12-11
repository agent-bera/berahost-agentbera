// ─── Bera AI (cloud-bera) reconnect backoff ────────────────────────────────
// cloud-bera's Connection/start.js reconnects on a FIXED delay after every
// disconnect: 8 s on 515 (WA requested restart), 6 s on 408 (pre-key upload
// timeout / "Connection Closed"), 5 s generic. During a 515 / pre-key storm
// the bot re-handshakes every few seconds, WhatsApp answers 429s, Baileys
// transactions roll back, and the storm feeds itself.
//
// The platform cannot change the bot's in-process timing with env vars (the
// bot has no knob for it), so on deploy it patches Connection/start.js with
// the transform below — the same marker-guarded, all-or-nothing approach as
// the gifted-baileys AES-GCM patch in botProcess.ts. The patch only applies
// to files containing the exact cloud-bera patterns; every other bot is
// untouched, and a re-patch is a no-op (marker present).
//
// IMPORTANT: patchReconnectBackoff must stay self-contained (string literals
// only — no imports, no module-level references). The deploy-time patch
// script is generated from it via Function.prototype.toString(), so the unit
// test and the deployed patch can never drift apart.

export const RECONNECT_BACKOFF_MARKER = "__BERAHOST_RECONNECT_BACKOFF__";

/**
 * Consecutive-reconnect backoff, mirroring the formula the patch injects
 * into the bot: first retry keeps the bot's own delay, then ×2 per
 * failure, capped at 120 s.
 */
export function reconnectBackoffMs(delayMs: number, attempt: number): number {
  const base = Math.max(1000, delayMs || 5000);
  const n = Math.max(1, Math.floor(attempt) || 1);
  return Math.min(base * Math.pow(2, n - 1), 120_000);
}

/**
 * Apply the backoff patch to cloud-bera Connection/start.js source.
 * Returns the patched source, or null when the file is not a patchable
 * cloud-bera start.js (patterns missing) or is already patched.
 * All-or-nothing: if any replacement fails, the original is returned
 * untouched (null) rather than a half-patched file.
 */
export function patchReconnectBackoff(source: string): string | null {
  if (typeof source !== "string") return null;
  const marker = "__BERAHOST_RECONNECT_BACKOFF__";
  if (source.indexOf(marker) !== -1) return null;
  const headOld =
    "const scheduleReconnect = (delayMs = 5000) => {\n" +
    "    if (_reconnecting) return\n" +
    "    _reconnecting = true";
  const headNew =
    "// " + marker + " — BERAHOST: consecutive reconnects back off\n" +
    "// exponentially (base delay x 2^(n-1), capped at 120s) instead of retrying\n" +
    "// every 5-8s forever. A 515 / pre-key storm otherwise hammers WhatsApp into\n" +
    "// 429s. Counter resets on successful connect (see 'open' handler below).\n" +
    "let _bhReconnectAttempts = 0\n" +
    "const scheduleReconnect = (delayMs = 5000) => {\n" +
    "    if (_reconnecting) return\n" +
    "    _reconnecting = true\n" +
    "    _bhReconnectAttempts += 1\n" +
    "    const backoffMs = Math.min(Math.max(1000, delayMs || 5000) * Math.pow(2, _bhReconnectAttempts - 1), 120000)\n" +
    "    if (_bhReconnectAttempts > 1) console.log('[BERAHOST] Reconnect attempt ' + _bhReconnectAttempts + ' — waiting ' + Math.round(backoffMs / 1000) + 's (exponential backoff, cap 120s)')";
  const tailOld =
    "            scheduleReconnect(15000)\n" +
    "        })\n" +
    "    }, delayMs)";
  const tailNew =
    "            scheduleReconnect(15000)\n" +
    "        })\n" +
    "    }, backoffMs)";
  const openOld =
    "        if (connection === 'open') {\n" +
    "            _isOnline = true";
  const openNew =
    "        if (connection === 'open') {\n" +
    "            _isOnline = true\n" +
    "            if (typeof _bhReconnectAttempts !== 'undefined') _bhReconnectAttempts = 0";
  if (source.indexOf(headOld) === -1) return null;
  if (source.indexOf(tailOld) === -1) return null;
  if (source.indexOf(openOld) === -1) return null;
  return source
    .replace(headOld, headNew)
    .replace(tailOld, tailNew)
    .replace(openOld, openNew);
}
