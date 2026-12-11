// Agent Bera build activity — DATABASE functions (the pure helpers live
// in lib/agentActivityEvidence.ts and are unit-tested without a DB).
//
// recordBuildActivity is the ONE choke point through which every real
// pipeline step records its evidence, and it is also the SSE source: a
// recorded step is published to the build's live event stream at the
// same moment (lib/agentBuildEvents.ts), so the timeline and the stream
// can never disagree. Recording is strictly best-effort — a failure
// here (DB hiccup, anything) is swallowed and can NEVER throw into the
// build pipeline; the build log prose remains the fallback record.
import { db, agentBuildActivityTable } from "@workspace/db";
import { asc, desc, eq, max } from "drizzle-orm";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { sanitizeActivity, serializeActivityRow, type BuildActivityInput } from "./agentActivityEvidence";
import { publishBuildEvent } from "./agentBuildEvents";
import { logger } from "./logger";

/** Per-build sandboxed workspace root (jailed, mode 0700 chain).
 *  The build pipeline's throwaway work — generated files, npm install,
 *  booted test server — lives here instead of the shared /tmp, one
 *  directory per (user, build), removed when the run ends. The location
 *  honours AGENT_WORKSPACES_DIR, the same root the task sandbox uses. */
export function buildWorkspaceRoot(userId: number, buildId: number): string {
  const base = process.env.AGENT_WORKSPACES_DIR?.trim()
    ? path.resolve(process.env.AGENT_WORKSPACES_DIR.trim())
    : path.join(os.homedir(), ".berahost-data", "agent-workspaces");
  return path.join(base, `user-${userId}`, `build-${buildId}`);
}

export async function ensureBuildWorkspace(userId: number, buildId: number): Promise<string> {
  const root = buildWorkspaceRoot(userId, buildId);
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  return root;
}

/** Append one evidence row for a build step (and stream it live).
 *  Returns the stored row, or null when recording was impossible.
 *  `envVars` are the build's own variables — only their NAMES ever
 *  reach the row; values are redacted by sanitizeActivity. */
export async function recordBuildActivity(
  buildId: number,
  userId: number,
  input: BuildActivityInput,
  envVars?: Record<string, string> | null,
): Promise<Record<string, unknown> | null> {
  try {
    const safe = sanitizeActivity(input, envVars ?? null);
    const [row] = await db.select({ value: max(agentBuildActivityTable.seq) })
      .from(agentBuildActivityTable)
      .where(eq(agentBuildActivityTable.buildId, buildId));
    const seq = (row?.value ?? 0) + 1;
    const [inserted] = await db.insert(agentBuildActivityTable).values({
      buildId,
      userId,
      seq,
      kind: safe.kind,
      label: safe.label,
      detail: safe.detail,
      command: safe.command,
      exitCode: safe.exitCode,
      durationMs: safe.durationMs,
      files: (safe.files ?? []) as any,
      commands: (safe.commands ?? null) as any,
      ok: safe.ok,
    }).returning();
    const serialized = serializeActivityRow(inserted);
    publishBuildEvent(buildId, activityToEvent(serialized));
    return serialized;
  } catch (err) {
    logger.error({ err, buildId }, "Build activity recording failed (best-effort; pipeline continues)");
    return null;
  }
}

/** Map a stored activity row onto its live-stream event type. */
export function activityToEvent(row: Record<string, unknown>): { type: string; data: Record<string, unknown> } {
  const kind = String(row.kind ?? "note");
  const typeByKind: Record<string, string> = {
    plan: "plan",
    generate: "file.written",
    test: "test.result",
    repair: "file.written",
    preview: "preview",
    publish: "publish",
    deploy: "deploy",
    verify: "live",
    error: "error",
  };
  return { type: typeByKind[kind] ?? "activity", data: row };
}

/** All evidence rows for one build, oldest first. */
export async function listBuildActivity(buildId: number): Promise<Record<string, unknown>[]> {
  const rows = await db.select().from(agentBuildActivityTable)
    .where(eq(agentBuildActivityTable.buildId, buildId))
    .orderBy(asc(agentBuildActivityTable.seq));
  return rows.map(serializeActivityRow);
}

/** How many evidence rows a build has (for list responses). */
export async function countBuildActivity(buildId: number): Promise<number> {
  const rows = await db.select({ id: agentBuildActivityTable.id })
    .from(agentBuildActivityTable)
    .where(eq(agentBuildActivityTable.buildId, buildId));
  return rows.length;
}

/** Latest activity row (for the task-detail snapshot). */
export async function latestBuildActivity(buildId: number): Promise<Record<string, unknown> | null> {
  const [row] = await db.select().from(agentBuildActivityTable)
    .where(eq(agentBuildActivityTable.buildId, buildId))
    .orderBy(desc(agentBuildActivityTable.seq))
    .limit(1);
  return row ? serializeActivityRow(row) : null;
}
