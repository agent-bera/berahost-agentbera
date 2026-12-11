// Agent Bera build activity evidence — PURE helpers (no database, no
// imports beyond the dependency-free secret redactor), so they are unit
// testable with plain node:test and reusable anywhere a step is recorded.
//
// Every string that reaches the activity table passes through here:
// commands, details and outputs are redacted (env-var values and tokens
// never stored) and capped, so the timeline can show REAL rows — command
// + exit code + duration + files touched — without ever leaking a secret.
import { redactLogSecrets } from "./redact";

/** One real shell command the agent ran, with its outcome. */
export interface CommandEvidence {
  command: string;
  exitCode: number | null;
  durationMs: number;
  timedOut?: boolean;
}

/** One activity row to record for a build step. */
export interface BuildActivityInput {
  kind: string;
  label: string;
  detail?: string | null;
  command?: string | null;
  exitCode?: number | null;
  durationMs?: number | null;
  files?: string[] | null;
  commands?: CommandEvidence[] | null;
  ok?: boolean | null;
}

const MAX_DETAIL = 4000;
const MAX_COMMAND = 1000;
const MAX_COMMANDS = 20;
const MAX_FILES = 100;

function cap(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) : s;
}

/** Evidence a test gate run collects about the real commands it ran:
 *  every shell command with its exit code and duration. The caller
 *  (lib/agentBuild.ts) persists this on the build's activity row and
 *  streams each finished command live — the timeline shows real rows,
 *  not prose. Commands are fixed shapes (node --check, npm install,
 *  node -e smoke-load); they carry no secrets, and are still redacted
 *  at record time by sanitizeActivity. */
export interface GateEvidence {
  commands: CommandEvidence[];
  onCommand?: (cmd: CommandEvidence) => void;
}

/** Redact a single command string: secret assignments and any known env-var values. */
export function redactCommand(command: string, envVars?: Record<string, string> | null): string {
  return cap(redactLogSecrets(command, envVars ?? null), MAX_COMMAND);
}

/** Redact + cap one activity entry before persistence. */
export function sanitizeActivity(input: BuildActivityInput, envVars?: Record<string, string> | null): BuildActivityInput {
  const commands = (input.commands ?? []).slice(0, MAX_COMMANDS).map((c) => ({
    command: redactCommand(String(c.command ?? ""), envVars),
    exitCode: typeof c.exitCode === "number" ? c.exitCode : null,
    durationMs: Math.max(0, Math.floor(c.durationMs ?? 0)),
    timedOut: c.timedOut === true ? true : undefined,
  }));
  return {
    kind: String(input.kind || "note").slice(0, 32),
    label: cap(String(input.label || "Step").trim() || "Step", 200),
    detail: input.detail == null ? null : cap(redactLogSecrets(String(input.detail), envVars ?? null), MAX_DETAIL),
    command: input.command == null ? null : redactCommand(String(input.command), envVars),
    exitCode: typeof input.exitCode === "number" ? input.exitCode : null,
    durationMs: typeof input.durationMs === "number" ? Math.max(0, Math.floor(input.durationMs)) : null,
    files: (input.files ?? []).slice(0, MAX_FILES).map((f) => String(f).slice(0, 200)),
    commands: commands.length ? commands : null,
    ok: typeof input.ok === "boolean" ? input.ok : null,
  };
}

/** "mm:ss" / "h:mm:ss" — the same shape the web ElapsedTimer renders. */
export function formatElapsedMs(ms: number): string {
  const secs = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Real elapsed "worked for" time for a build, in ms. For a build still
 *  running, `now` is the end; for a finished one, updatedAt is. Never
 *  negative, never NaN — an unparseable timestamp yields 0. */
export function elapsedMsBetween(createdAt: string | Date | null | undefined, updatedAt: string | Date | null | undefined, now?: Date): number {
  const start = createdAt ? new Date(createdAt).getTime() : NaN;
  if (Number.isNaN(start)) return 0;
  const endRaw = updatedAt ? new Date(updatedAt).getTime() : NaN;
  const end = Number.isNaN(endRaw) ? (now ?? new Date()).getTime() : endRaw;
  return Math.max(0, end - start);
}

/** Public shape of one activity row, as the API returns it. */
export function serializeActivityRow(row: any): Record<string, unknown> {
  return {
    id: row.id,
    buildId: row.buildId,
    seq: row.seq,
    kind: row.kind,
    label: row.label,
    detail: row.detail ?? null,
    command: row.command ?? null,
    exitCode: row.exitCode ?? null,
    durationMs: row.durationMs ?? null,
    files: Array.isArray(row.files) ? row.files : [],
    commands: Array.isArray(row.commands) ? row.commands : [],
    ok: typeof row.ok === "boolean" ? row.ok : null,
    createdAt: row.createdAt?.toISOString?.() ?? row.createdAt ?? null,
  };
}
