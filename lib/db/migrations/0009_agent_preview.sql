-- Agent Bera local preview (directive: preview locally first).
-- Additive only. Explicitly targets the pre-existing isolated berahost schema.
-- Idempotent: safe to re-apply (e.g. after a Manus redeploy re-runs DDL).
-- NOTE: the platform also syncs schema with `drizzle-kit push` from
-- lib/db/src/schema, so these columns appear on a redeploy either way.
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name='berahost') THEN RAISE EXCEPTION 'Required isolated schema berahost is missing; create/provision it out of band before applying this migration'; END IF; END $$;

ALTER TABLE berahost.agent_builds ADD COLUMN IF NOT EXISTS preview_url text;
ALTER TABLE berahost.agent_builds ADD COLUMN IF NOT EXISTS preview_expires_at timestamptz;
