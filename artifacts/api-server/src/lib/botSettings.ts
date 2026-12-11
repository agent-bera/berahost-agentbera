/**
 * Bera AI bot feature toggles.
 *
 * Single source of truth for the 12 on/off features Bera AI supports.
 * The bot side reads the SAME env names with the SAME defaults (its
 * commands flip them live in its own settings store); BeraHost only
 * surfaces them in the deploy form and the deployment Config tab, and
 * writes the chosen values as env vars ("1"/"0").
 *
 * Env values written by the platform only take effect when the bot
 * process (re)starts — PUT /deployments/:id/env merges into the stored
 * env but does NOT restart the bot. The bot's own WhatsApp commands
 * flip the same settings live without a restart once that bot update
 * lands.
 */

export interface BotSettingToggle {
  /** Env var name — must match the bot side exactly. */
  env: string;
  /** Short label shown next to the switch. */
  label: string;
  /** One-line description of what the feature does. */
  desc: string;
  /** Value used when the env var is unset. */
  default: boolean;
}

export const BERA_AI_SETTING_TOGGLES: BotSettingToggle[] = [
  { env: "BERA_STATUS_VIEW", label: "Status view", desc: "Auto-view statuses", default: true },
  { env: "BERA_STATUS_LIKE", label: "Status like", desc: "Auto-like statuses", default: false },
  { env: "BERA_CHATBERA", label: "ChatBera", desc: "AI replies as you", default: false },
  { env: "BERA_CHATBERA_GROUPS", label: "ChatBera in groups", desc: "ChatBera replies in groups too", default: false },
  { env: "BERA_ALLOW_VIEWONCE_RECOVERY", label: "View-once recovery", desc: "Recover view-once messages", default: false },
  { env: "BERA_ALLOW_DELETED_RECOVERY", label: "Deleted-message recovery", desc: "Recover deleted messages", default: false },
  { env: "BERA_ANTIDELETE_DEFAULT", label: "Anti-delete default", desc: "Anti-delete on by default in groups", default: false },
  { env: "BERA_ANTIEDIT_DEFAULT", label: "Anti-edit default", desc: "Anti-edit on by default in groups", default: false },
  { env: "BERA_AUTOBIO", label: "Auto-bio", desc: "Rotate the WhatsApp bio automatically", default: false },
  { env: "BERA_AUTOTYPING", label: "Auto-typing", desc: "Show typing while the bot composes a reply", default: true },
  { env: "BERA_AUTOREAD", label: "Auto-read", desc: "Mark incoming messages as read", default: false },
  { env: "BERA_AUTOREPLY", label: "Auto-reply", desc: "Reply automatically without a command", default: false },
];

/** A bot is a Bera AI bot when its repo is the cloud-bera repo. */
export function isBeraAiBot(repoUrl: string | null | undefined): boolean {
  return typeof repoUrl === "string" && repoUrl.toLowerCase().includes("cloud-bera");
}

/**
 * The toggles a bot template offers in the deploy form / Config tab.
 * Only Bera AI (cloud-bera) has any; every other bot gets an empty list.
 */
export function settingTogglesForBot(repoUrl: string | null | undefined): BotSettingToggle[] {
  return isBeraAiBot(repoUrl) ? BERA_AI_SETTING_TOGGLES : [];
}

/** Resolve one toggle's effective value from a stored env map. */
export function toggleValueFromEnv(
  env: Record<string, string> | null | undefined,
  toggle: BotSettingToggle,
): boolean {
  const raw = env?.[toggle.env];
  if (raw == null || raw.trim() === "") return toggle.default;
  const v = raw.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  if (v === "0" || v === "false" || v === "no" || v === "off") return false;
  return toggle.default;
}

/** Encode toggle choices as env vars ("1"/"0") for deploy / env PUT. */
export function toggleEnvVars(values: Record<string, boolean>): Record<string, string> {
  return Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v ? "1" : "0"]));
}
