import { pgTable, serial, integer, varchar, text, jsonb, timestamp, boolean } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

// One structured activity row for an Agent Bera build: the real evidence
// behind a step the agent took, not prose. The build log stays as the
// human-readable narrative; this table is what the app/web timeline
// renders as REAL rows — the exact shell command (secrets redacted),
// its exit code and duration, the files the step touched, and whether
// the step's own verification passed. A row is written for every real
// step of the pipeline (plan, generate, each test gate, each repair
// round, publish, deploy, live check, failure). Rows are append-only:
// a retry appends below the previous attempt, like the build log.
//
// Secrets: command/detail/commands are redacted at write time
// (lib/agentActivityEvidence.ts) — values of env vars and tokens never
// reach this table. Only variable NAMES (e.g. DATABASE_URL) may appear.
export const agentBuildActivityTable = pgTable("agent_build_activity", {
  id: serial("id").primaryKey(),
  buildId: integer("build_id").notNull(),
  userId: integer("user_id").notNull(),
  seq: integer("seq").notNull(),
  kind: varchar("kind", { length: 32 }).notNull(),
  label: varchar("label", { length: 200 }).notNull(),
  detail: text("detail"),
  command: text("command"),
  exitCode: integer("exit_code"),
  durationMs: integer("duration_ms"),
  files: jsonb("files"),
  commands: jsonb("commands"),
  ok: boolean("ok"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const insertAgentBuildActivitySchema = createInsertSchema(agentBuildActivityTable).omit({ id: true, createdAt: true });
export type InsertAgentBuildActivity = z.infer<typeof insertAgentBuildActivitySchema>;
export type AgentBuildActivity = typeof agentBuildActivityTable.$inferSelect;
