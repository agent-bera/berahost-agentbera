-- Agent Bera build activity evidence (directive: Manus-like functionality).
-- Additive only. Explicitly targets the pre-existing isolated berahost schema.
-- Idempotent: safe to re-apply (e.g. after a Manus redeploy re-runs DDL).
-- NOTE: the platform also syncs schema with `drizzle-kit push` from
-- lib/db/src/schema, so this table appears on a redeploy either way.
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name='berahost') THEN RAISE EXCEPTION 'Required isolated schema berahost is missing; create/provision it out of band before applying this migration'; END IF; END $$;

CREATE TABLE IF NOT EXISTS berahost.agent_build_activity(
  id serial PRIMARY KEY,
  build_id integer NOT NULL,
  user_id integer NOT NULL,
  seq integer NOT NULL,
  kind varchar(32) NOT NULL,
  label varchar(200) NOT NULL,
  detail text,
  command text,
  exit_code integer,
  duration_ms integer,
  files jsonb,
  commands jsonb,
  ok boolean,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_build_activity_build_seq_idx ON berahost.agent_build_activity(build_id, seq);
CREATE INDEX IF NOT EXISTS agent_build_activity_user_idx ON berahost.agent_build_activity(user_id);
