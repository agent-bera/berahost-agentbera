import { pgTable, serial, integer, varchar, text, jsonb, timestamp, boolean } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

// One Agent Bera build: a user's plain-language prompt, the full-stack
// project the agent planned and generated from it, and the web deployment
// it was published as. The build row tracks the agent's own stages
// (planning -> generating -> testing -> publishing -> deploying ->
// verifying -> live) plus the evidence for the two gates: the pre-publish
// endpoint test report and the post-deploy live check. Once a web
// deployment exists, its row owns the runtime status and the build links
// to it.
export const agentBuildsTable = pgTable("agent_builds", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull(),
  prompt: text("prompt").notNull(),
  name: varchar("name", { length: 120 }),
  status: varchar("status", { length: 20 }).default("planning").notNull(),
  error: text("error"),
  plan: jsonb("plan"),
  envVars: jsonb("env_vars"),
  testResults: jsonb("test_results"),
  liveCheck: jsonb("live_check"),
  buildLog: text("build_log"),
  // An edit build points at the build it modifies and reuses its repo
  // and deployment instead of creating new ones.
  parentId: integer("parent_id"),
  // True when the user asked for a platform-provisioned database; its
  // DATABASE_URL is generated server-side and stored in envVars.
  builtinDb: boolean("builtin_db").default(false).notNull(),
  // Optional external API the user wants the app built against. The
  // platform explores it before planning (see agentExplore.ts) and the
  // generated backend reaches it via the EXTERNAL_API_URL env var.
  apiUrl: text("api_url"),
  repoUrl: text("repo_url"),
  repoFullName: varchar("repo_full_name", { length: 255 }),
  webDeploymentId: integer("web_deployment_id"),
  // Local preview ("preview locally first"): after Gate 1 passes, the
  // sandbox server stays alive and the user opens it before anything
  // is published. The URL is the API proxy path for the build; the
  // expiry bounds how long the preview server runs (30 minutes).
  // Both are cleared when the preview ends (publish / cancel / expiry).
  previewUrl: text("preview_url"),
  previewExpiresAt: timestamp("preview_expires_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }),
});

export const insertAgentBuildSchema = createInsertSchema(agentBuildsTable).omit({ id: true, createdAt: true });
export type InsertAgentBuild = z.infer<typeof insertAgentBuildSchema>;
export type AgentBuild = typeof agentBuildsTable.$inferSelect;
