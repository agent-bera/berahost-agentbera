// Pure deployment-lifecycle helpers (no DB / process imports) so status
// transitions can be unit-tested without booting the API server.

/** Echoed by the deploy shell script immediately before the bot start command. */
export const BOT_LAUNCH_MARKER = "[BERAHOST] Launching bot...";

/**
 * True only for the platform's own launch marker line. The deploy shell runs
 * clone/cache-restore/npm-install/patches BEFORE this line, so a deployment
 * must stay "deploying" until it appears — flipping to "running" at spawn
 * time showed RUNNING (with PID/uptime) during npm install.
 */
export function isBotLaunchLine(line: string): boolean {
  return line.trim() === BOT_LAUNCH_MARKER;
}

/** Statuses that occupy a plan slot / count as an active deployment. */
export function isActiveDeploymentStatus(status: string | null | undefined): boolean {
  return status === "running" || status === "deploying";
}

const PORT_START = 3100;
const PORT_RANGE = 5000;

/** Deterministic per-deployment port. Single source of truth for alloc + cleanup. */
export function botPortForDeployment(deploymentId: number): number {
  return PORT_START + (deploymentId % PORT_RANGE);
}

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function isValidEnvKey(key: string): boolean {
  return ENV_KEY_RE.test(key);
}

/**
 * Serialize env vars for a .env file. Values are double-quoted with escapes
 * so spaces, '#', quotes and newlines in a value cannot break parsing or
 * inject extra variables into the bot's environment.
 */
export function formatEnvFile(envVars: Record<string, string>): string {
  return Object.entries(envVars)
    .filter(([key]) => isValidEnvKey(key))
    .map(([key, value]) => {
      const escaped = String(value)
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"')
        .replace(/\n/g, "\\n")
        .replace(/\r/g, "\\r");
      return `${key}="${escaped}"`;
    })
    .join("\n") + "\n";
}

/** Database env keys that must never leak from the platform into a bot. */
export const DATABASE_ENV_KEYS = [
  "DATABASE_URL",
  "PGHOST",
  "PGPORT",
  "PGUSER",
  "PGPASSWORD",
  "PGDATABASE",
] as const;

/**
 * Database env for a bot spawn: ONLY values the user explicitly set on the
 * deployment pass through. The platform's own DATABASE_URL/PG* (its
 * production database) must never leak into a bot, so unset keys are forced
 * undefined — but a user-set value is theirs and must be honoured (silently
 * stripping it broke bots that keep state/auth in their own database).
 */
export function userDatabaseEnv(
  envVars: Record<string, string>,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const key of DATABASE_ENV_KEYS) {
    out[key] = envVars[key] ? envVars[key] : undefined;
  }
  return out;
}

export interface PsMetrics {
  cpu: number;
  memMb: number;
  threads: number;
}

/**
 * Sum `ps -o %cpu=,rss=,nlwp=` rows. The bot runs as a process group
 * (bash leader + npm/node children); measuring only the bash PID reported
 * ~0 MB RAM for a live bot, so callers pass the whole group and we sum it.
 */
export function parsePsMetrics(output: string): PsMetrics {
  let cpu = 0;
  let rssKb = 0;
  let threads = 0;
  for (const line of output.split("\n")) {
    const parts = line.trim().split(/\s+/).filter(Boolean).map(Number);
    if (parts.length < 3 || parts.some((n) => Number.isNaN(n))) continue;
    cpu += parts[0];
    rssKb += parts[1];
    threads += parts[2];
  }
  return {
    cpu: +cpu.toFixed(1),
    memMb: Math.round(rssKb / 1024),
    threads,
  };
}
