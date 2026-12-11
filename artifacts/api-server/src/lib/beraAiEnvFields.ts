/**
 * Bera AI deploy-time env fields.
 *
 * Single source of truth for the per-field settings Bera AI offers in the
 * deploy form and the deployment Config tab. This REPLACES the earlier
 * 12-toggle BERA_* list (platform commit c42937a): Bera approved the
 * per-field design on 2026-12-11 — identity fields, true/false feature
 * switches, and masked AI-key fields, fitted into his usual flow
 * (configure his number, deploy).
 *
 * Rules (confirmed design):
 * - Deploy env = starting values only. The bot's DB wins after the first
 *   run; the bot's own WhatsApp commands are the live control.
 * - Anti-delete stays per-chat via .antidelete — there is NO global toggle.
 * - Booleans are written as env vars "true"/"false" (the bot side parses
 *   them with `value === 'true'`).
 * - Empty text/secret fields are NOT sent, so the bot's built-in defaults
 *   apply instead of blank strings.
 *
 * Only Bera AI (cloud-bera) has any fields; every other bot gets [].
 */

export type BeraAiEnvFieldType = "boolean" | "text" | "secret";

export interface BeraAiEnvField {
  /** Env var name — must match the bot side exactly. */
  env: string;
  /** How the deploy form renders it: switch, plain input, or masked input. */
  type: BeraAiEnvFieldType;
  /** Short label shown next to the input. */
  label: string;
  /** One-line description of what the setting does. */
  desc: string;
  /** Starting value when the user leaves the field alone. */
  default?: string | boolean;
  /** True when the deploy form must refuse to submit while this is empty. */
  required?: boolean;
}

export const BERA_AI_ENV_FIELDS: BeraAiEnvField[] = [
  // ── Identity ──────────────────────────────────────────────────────────
  {
    env: "OWNER_NUMBER",
    type: "text",
    label: "Owner number",
    desc: "Your WhatsApp number with country code, e.g. 254712345678. Also used as the pairing number.",
    required: true,
  },
  {
    env: "PREFIX",
    type: "text",
    label: "Command prefix",
    desc: "Character before commands, e.g. . for .ping",
    default: ".",
  },
  {
    env: "BOT_NAME",
    type: "text",
    label: "Bot name",
    desc: "Name the bot uses for itself",
    default: "Bera AI",
  },
  {
    env: "OWNER_NAME",
    type: "text",
    label: "Owner name",
    desc: "Your name, used by the bot when it talks about you",
    default: "Bera",
  },
  {
    env: "BOT_TIMEZONE",
    type: "text",
    label: "Bot timezone",
    desc: "Timezone for time-based replies, e.g. Africa/Nairobi",
    default: "Africa/Nairobi",
  },
  {
    env: "BOT_LANG",
    type: "text",
    label: "Bot language",
    desc: "Default reply language: en, sw, or sheng",
    default: "en",
  },
  // ── Features (true/false switches) ────────────────────────────────────
  {
    env: "AUTO_STATUS_VIEW",
    type: "boolean",
    label: "Auto-view statuses",
    desc: "View your contacts' statuses automatically",
    default: true,
  },
  {
    env: "AUTO_STATUS_LIKE",
    type: "boolean",
    label: "Auto-like statuses",
    desc: "Like your contacts' statuses automatically",
    default: false,
  },
  {
    env: "AUTO_TYPING",
    type: "boolean",
    label: "Auto-typing",
    desc: "Show typing while the bot composes a reply",
    default: true,
  },
  {
    env: "AUTO_BIO",
    type: "boolean",
    label: "Auto-bio",
    desc: "Rotate the WhatsApp bio automatically",
    default: false,
  },
  {
    env: "AUTO_READ",
    type: "boolean",
    label: "Auto-read",
    desc: "Mark incoming messages as read",
    default: false,
  },
  {
    env: "ANTI_CALL",
    type: "boolean",
    label: "Anti-call",
    desc: "Reject incoming WhatsApp calls automatically",
    default: false,
  },
  {
    env: "CHATBERA",
    type: "boolean",
    label: "ChatBera",
    desc: "AI replies as you",
    default: true,
  },
  {
    env: "NO_PREFIX",
    type: "boolean",
    label: "No prefix",
    desc: "Allow commands without the prefix",
    default: false,
  },
  {
    env: "PUBLIC_MODE",
    type: "boolean",
    label: "Public mode",
    desc: "Anyone can use the bot, not just the owner",
    default: false,
  },
  {
    env: "VIEWONCE_RECOVERY",
    type: "boolean",
    label: "View-once recovery",
    desc: "Recover view-once messages",
    default: false,
  },
  // ── AI keys (masked inputs) ───────────────────────────────────────────
  {
    env: "GROQ_API_KEY",
    type: "secret",
    label: "Groq API key",
    desc: "AI provider key — leave blank if unused",
  },
  {
    env: "GEMINI_API_KEY",
    type: "secret",
    label: "Gemini API key",
    desc: "AI provider key — leave blank if unused",
  },
  {
    env: "OPENAI_API_KEY",
    type: "secret",
    label: "OpenAI API key",
    desc: "AI provider key — leave blank if unused",
  },
  {
    env: "OPENROUTER_API_KEY",
    type: "secret",
    label: "OpenRouter API key",
    desc: "AI provider key — leave blank if unused",
  },
  {
    env: "NICK_API",
    type: "secret",
    label: "Nick API",
    desc: "Nick AI service credential — leave blank if unused",
  },
  {
    env: "NICK_API_KEY",
    type: "secret",
    label: "Nick API key",
    desc: "Nick AI service key — leave blank if unused",
  },
  {
    env: "GITHUB_TOKEN",
    type: "secret",
    label: "GitHub token",
    desc: "Used by the bot for GitHub actions — leave blank if unused",
  },
];

/** A bot is a Bera AI bot when its repo is the cloud-bera repo. */
export function isBeraAiBot(repoUrl: string | null | undefined): boolean {
  return typeof repoUrl === "string" && repoUrl.toLowerCase().includes("cloud-bera");
}

/**
 * The env fields a bot template offers in the deploy form / Config tab.
 * Only Bera AI (cloud-bera) has any; every other bot gets an empty list.
 */
export function envFieldsForBot(repoUrl: string | null | undefined): BeraAiEnvField[] {
  return isBeraAiBot(repoUrl) ? BERA_AI_ENV_FIELDS : [];
}

/** Resolve one boolean field's effective value from a stored env map. */
export function booleanFieldValueFromEnv(
  env: Record<string, string> | null | undefined,
  field: BeraAiEnvField,
): boolean {
  const raw = env?.[field.env];
  if (raw == null || raw.trim() === "") {
    return typeof field.default === "boolean" ? field.default : false;
  }
  const v = raw.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  if (v === "0" || v === "false" || v === "no" || v === "off") return false;
  return typeof field.default === "boolean" ? field.default : false;
}

/** Resolve one text/secret field's effective value from a stored env map. */
export function textFieldValueFromEnv(
  env: Record<string, string> | null | undefined,
  field: BeraAiEnvField,
): string {
  const raw = env?.[field.env];
  if (raw != null && raw.trim() !== "") return raw;
  return typeof field.default === "string" ? field.default : "";
}

/**
 * Encode field choices as env vars for deploy / env PUT.
 * Booleans always go out as "true"/"false"; empty text/secret fields are
 * dropped so the bot's built-in defaults apply.
 */
export function envVarsFromFieldValues(
  values: Record<string, string | boolean>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const field of BERA_AI_ENV_FIELDS) {
    const v = values[field.env];
    if (field.type === "boolean") {
      const b =
        typeof v === "boolean"
          ? v
          : typeof field.default === "boolean"
            ? field.default
            : false;
      out[field.env] = b ? "true" : "false";
    } else if (typeof v === "string" && v.trim() !== "") {
      out[field.env] = v.trim();
    }
  }
  return out;
}
