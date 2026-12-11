// Detect a genuine WhatsApp "Connection Replaced" (error 440) signal in a
// bot's stdout line.
//
// The old check was a bare `lower.includes("440")`, which false-flagged
// any line containing the digits 440 — e.g. pnpm's `Progress: resolved 458,
// reused 440` — and then skipped auto-restart for a healthy deployment.
// This matcher only fires on an actual connection-replaced signal:
//
//   - the words "connection replaced" (or "connectionreplaced")
//   - "stream errored" together with "conflict" (Baileys' conflict signal)
//   - the token 440 as a whole number AND next to a connection-context
//     word (stream / conflict / disconnect / socket / connection / replaced
//     / logged in), e.g. "stream error 440" or "error 440: connection replaced"
//
// It must NOT fire on 4400 / 1440, on bare counts ("reused 440", "port 440"),
// or on any other line that merely contains the digits.

const CONTEXT_WORDS = [
  "stream",
  "conflict",
  "disconnect",
  "socket",
  "connection",
  "replaced",
  "logged in",
  "another device",
];

function hasWholeToken440(lower: string): boolean {
  // Whole-number token: not preceded or followed by another digit.
  return /(?:^|[^0-9])440(?:[^0-9]|$)/.test(lower);
}

function hasContextWord(lower: string): boolean {
  return CONTEXT_WORDS.some((w) => lower.includes(w));
}

export function isConnectionReplaced(line: string): boolean {
  const lower = String(line ?? "").toLowerCase();
  if (!lower) return false;
  if (lower.includes("connection replaced") || lower.includes("connectionreplaced")) {
    return true;
  }
  if (lower.includes("stream errored") && lower.includes("conflict")) {
    return true;
  }
  if (hasWholeToken440(lower) && hasContextWord(lower)) {
    return true;
  }
  return false;
}
