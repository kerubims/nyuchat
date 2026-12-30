-- NPC-first multi-actor foundation.
-- Expand-only: existing character_id/content/global_summary/current_state remain valid.

ALTER TABLE "chatsession" ADD COLUMN IF NOT EXISTS "summary_json" JSONB;
ALTER TABLE "chatsession" ADD COLUMN IF NOT EXISTS "summary_version" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "chatsession" ADD COLUMN IF NOT EXISTS "scene_state" JSONB;
ALTER TABLE "chatsession" ADD COLUMN IF NOT EXISTS "scene_version" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "chatsession" ADD COLUMN IF NOT EXISTS "scene_last_seq" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "chatsession" ADD COLUMN IF NOT EXISTS "summary_upto_seq" INTEGER;
ALTER TABLE "chatsession" ADD COLUMN IF NOT EXISTS "total_prompt_tokens" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "chatsession" ADD COLUMN IF NOT EXISTS "total_completion_tokens" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "chatsession" ADD COLUMN IF NOT EXISTS "total_cost_usd" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "chatsession" ADD COLUMN IF NOT EXISTS "parent_session_id" TEXT;
ALTER TABLE "chatsession" ADD COLUMN IF NOT EXISTS "branch_label" TEXT;
ALTER TABLE "chatsession" ADD COLUMN IF NOT EXISTS "summary_upto_msg_id" TEXT;

ALTER TABLE "chatmessage" ADD COLUMN IF NOT EXISTS "seq" INTEGER;
ALTER TABLE "chatmessage" ADD COLUMN IF NOT EXISTS "parser_version" INTEGER;
ALTER TABLE "chatmessage" ADD COLUMN IF NOT EXISTS "generation_run_id" TEXT;

ALTER TABLE "user_facts" ADD COLUMN IF NOT EXISTS "session_id" TEXT;
ALTER TABLE "user_facts" ADD COLUMN IF NOT EXISTS "subject_actor_id" TEXT;
ALTER TABLE "user_facts" ADD COLUMN IF NOT EXISTS "object_actor_id" TEXT;
ALTER TABLE "user_facts" ADD COLUMN IF NOT EXISTS "scope" TEXT NOT NULL DEFAULT 'session';
ALTER TABLE "user_facts" ADD COLUMN IF NOT EXISTS "witness_actor_ids" JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE "user_facts" ADD COLUMN IF NOT EXISTS "source_message_id" TEXT;
ALTER TABLE "user_facts" ADD COLUMN IF NOT EXISTS "source_block_id" TEXT;
ALTER TABLE "user_facts" ADD COLUMN IF NOT EXISTS "confidence" DOUBLE PRECISION NOT NULL DEFAULT 1;
ALTER TABLE "user_facts" ADD COLUMN IF NOT EXISTS "status" TEXT NOT NULL DEFAULT 'active';
ALTER TABLE "user_facts" ADD COLUMN IF NOT EXISTS "superseded_by_id" TEXT;

CREATE TABLE IF NOT EXISTS "session_actor" (
    "id" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "actor_key" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "tier" TEXT NOT NULL DEFAULT 'background',
    "character_id" TEXT,
    "display_name" TEXT NOT NULL,
    "aliases" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "role_label" TEXT,
    "gender" TEXT,
    "pronouns" TEXT,
    "avatar_url" TEXT,
    "color_seed" TEXT NOT NULL,
    "persona_snapshot" TEXT NOT NULL DEFAULT '',
    "voice_notes" TEXT NOT NULL DEFAULT '',
    "relationship" TEXT NOT NULL DEFAULT '',
    "directives" TEXT NOT NULL DEFAULT '',
    "status" TEXT NOT NULL DEFAULT 'known',
    "zone" TEXT,
    "goal" TEXT NOT NULL DEFAULT '',
    "knowledge_notes" TEXT NOT NULL DEFAULT '',
    "pinned" BOOLEAN NOT NULL DEFAULT false,
    "mention_count" INTEGER NOT NULL DEFAULT 0,
    "speech_count" INTEGER NOT NULL DEFAULT 0,
    "presence_source" TEXT NOT NULL DEFAULT 'seed',
    "confidence" DOUBLE PRECISION NOT NULL DEFAULT 1,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "first_seen_seq" INTEGER,
    "last_seen_seq" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "session_actor_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "session_actor_event" (
    "id" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "actor_id" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "effective_seq" INTEGER NOT NULL,
    "source_message_id" TEXT,
    "payload" JSONB NOT NULL DEFAULT '{}'::jsonb,
    "source" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "session_actor_event_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "message_block" (
    "id" TEXT NOT NULL,
    "message_id" TEXT NOT NULL,
    "actor_id" TEXT,
    "ordinal" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "raw_label" TEXT,
    "content" TEXT NOT NULL,
    "diagnostics" JSONB NOT NULL DEFAULT '{}'::jsonb,
    CONSTRAINT "message_block_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "generation_run" (
    "id" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "provider_kind" TEXT NOT NULL,
    "provider_host" TEXT,
    "requested_model" TEXT NOT NULL,
    "returned_model" TEXT,
    "adapter" TEXT,
    "prompt_version" TEXT,
    "prompt_hash" TEXT,
    "sampler" JSONB NOT NULL DEFAULT '{}'::jsonb,
    "prompt_tokens" INTEGER,
    "completion_tokens" INTEGER,
    "ttft_ms" INTEGER,
    "total_ms" INTEGER,
    "label_coverage" DOUBLE PRECISION,
    "speaker_actor_ids" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "unknown_labels" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "invalid_user_block" BOOLEAN NOT NULL DEFAULT false,
    "finish_reason" TEXT,
    "error_class" TEXT,
    "fallback_used" BOOLEAN NOT NULL DEFAULT false,
    "cost_usd" DOUBLE PRECISION,
    "cost_source" TEXT NOT NULL DEFAULT 'unknown',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "generation_run_pkey" PRIMARY KEY ("id")
);

-- Deterministic per-session sequence backfill.
WITH ranked AS (
    SELECT
        "id",
        ROW_NUMBER() OVER (
            PARTITION BY "chat_session_id"
            ORDER BY "created_at" ASC, "id" ASC
        )::integer AS next_seq
    FROM "chatmessage"
    WHERE "seq" IS NULL
)
UPDATE "chatmessage" AS m
SET "seq" = ranked.next_seq
FROM ranked
WHERE m."id" = ranked."id";

UPDATE "chatsession" AS s
SET "summary_upto_seq" = m."seq"
FROM "chatmessage" AS m
WHERE s."summary_upto_seq" IS NULL
  AND s."summary_upto_msg_id" = m."id"
  AND m."chat_session_id" = s."id";

CREATE UNIQUE INDEX IF NOT EXISTS "session_actor_session_id_actor_key_key"
    ON "session_actor"("session_id", "actor_key");

-- Seed user + primary actors for every existing session. NPCs are created later.
INSERT INTO "session_actor" (
    "id", "session_id", "actor_key", "kind", "tier", "display_name", "aliases",
    "gender", "color_seed", "persona_snapshot", "directives", "status",
    "presence_source", "sort_order", "updated_at"
)
SELECT
    gen_random_uuid()::text,
    s."id",
    'user',
    'user',
    'primary',
    COALESCE(NULLIF(p."display_name", ''), 'User'),
    '[]'::jsonb,
    p."gender",
    'user',
    COALESCE(p."persona", ''),
    COALESCE(p."response_style", ''),
    'present',
    'backfill',
    0,
    CURRENT_TIMESTAMP
FROM "chatsession" AS s
LEFT JOIN LATERAL (
    SELECT * FROM "userprofile" ORDER BY "created_at" ASC LIMIT 1
) AS p ON true
ON CONFLICT ("session_id", "actor_key") DO NOTHING;

INSERT INTO "session_actor" (
    "id", "session_id", "actor_key", "kind", "tier", "character_id", "display_name",
    "aliases", "gender", "avatar_url", "color_seed", "persona_snapshot", "relationship",
    "directives", "status", "presence_source", "sort_order", "updated_at"
)
SELECT
    gen_random_uuid()::text,
    s."id",
    'primary',
    'primary',
    'primary',
    c."id",
    c."name",
    '[]'::jsonb,
    c."gender",
    c."avatar_url",
    'primary',
    c."persona",
    c."scenario",
    c."response_directives",
    'present',
    'backfill',
    1,
    CURRENT_TIMESTAMP
FROM "chatsession" AS s
JOIN "character" AS c ON c."id" = s."character_id"
ON CONFLICT ("session_id", "actor_key") DO NOTHING;

CREATE UNIQUE INDEX IF NOT EXISTS "chatmessage_chat_session_id_seq_key"
    ON "chatmessage"("chat_session_id", "seq");
CREATE UNIQUE INDEX IF NOT EXISTS "chatmessage_generation_run_id_key"
    ON "chatmessage"("generation_run_id");
CREATE INDEX IF NOT EXISTS "chatmessage_chat_session_id_created_at_idx"
    ON "chatmessage"("chat_session_id", "created_at");
CREATE UNIQUE INDEX IF NOT EXISTS "session_actor_session_id_actor_key_key"
    ON "session_actor"("session_id", "actor_key");
CREATE INDEX IF NOT EXISTS "session_actor_session_id_status_sort_order_idx"
    ON "session_actor"("session_id", "status", "sort_order");
CREATE INDEX IF NOT EXISTS "session_actor_session_id_kind_tier_idx"
    ON "session_actor"("session_id", "kind", "tier");
CREATE INDEX IF NOT EXISTS "session_actor_event_session_id_effective_seq_idx"
    ON "session_actor_event"("session_id", "effective_seq");
CREATE INDEX IF NOT EXISTS "session_actor_event_actor_id_effective_seq_idx"
    ON "session_actor_event"("actor_id", "effective_seq");
CREATE UNIQUE INDEX IF NOT EXISTS "message_block_message_id_ordinal_key"
    ON "message_block"("message_id", "ordinal");
CREATE INDEX IF NOT EXISTS "message_block_actor_id_idx"
    ON "message_block"("actor_id");
CREATE INDEX IF NOT EXISTS "generation_run_session_id_created_at_idx"
    ON "generation_run"("session_id", "created_at");
CREATE INDEX IF NOT EXISTS "user_facts_session_id_idx"
    ON "user_facts"("session_id");
CREATE INDEX IF NOT EXISTS "user_facts_subject_actor_id_status_idx"
    ON "user_facts"("subject_actor_id", "status");
CREATE INDEX IF NOT EXISTS "user_facts_object_actor_id_status_idx"
    ON "user_facts"("object_actor_id", "status");
CREATE INDEX IF NOT EXISTS "user_facts_source_message_id_idx"
    ON "user_facts"("source_message_id");
CREATE INDEX IF NOT EXISTS "chatsession_parent_session_id_idx"
    ON "chatsession"("parent_session_id");

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'session_actor_session_id_fkey') THEN
        ALTER TABLE "session_actor" ADD CONSTRAINT "session_actor_session_id_fkey"
            FOREIGN KEY ("session_id") REFERENCES "chatsession"("id") ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'session_actor_character_id_fkey') THEN
        ALTER TABLE "session_actor" ADD CONSTRAINT "session_actor_character_id_fkey"
            FOREIGN KEY ("character_id") REFERENCES "character"("id") ON DELETE SET NULL;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'session_actor_event_session_id_fkey') THEN
        ALTER TABLE "session_actor_event" ADD CONSTRAINT "session_actor_event_session_id_fkey"
            FOREIGN KEY ("session_id") REFERENCES "chatsession"("id") ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'session_actor_event_actor_id_fkey') THEN
        ALTER TABLE "session_actor_event" ADD CONSTRAINT "session_actor_event_actor_id_fkey"
            FOREIGN KEY ("actor_id") REFERENCES "session_actor"("id") ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'session_actor_event_source_message_id_fkey') THEN
        ALTER TABLE "session_actor_event" ADD CONSTRAINT "session_actor_event_source_message_id_fkey"
            FOREIGN KEY ("source_message_id") REFERENCES "chatmessage"("id") ON DELETE SET NULL;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'message_block_message_id_fkey') THEN
        ALTER TABLE "message_block" ADD CONSTRAINT "message_block_message_id_fkey"
            FOREIGN KEY ("message_id") REFERENCES "chatmessage"("id") ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'message_block_actor_id_fkey') THEN
        ALTER TABLE "message_block" ADD CONSTRAINT "message_block_actor_id_fkey"
            FOREIGN KEY ("actor_id") REFERENCES "session_actor"("id") ON DELETE SET NULL;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'generation_run_session_id_fkey') THEN
        ALTER TABLE "generation_run" ADD CONSTRAINT "generation_run_session_id_fkey"
            FOREIGN KEY ("session_id") REFERENCES "chatsession"("id") ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chatmessage_generation_run_id_fkey') THEN
        ALTER TABLE "chatmessage" ADD CONSTRAINT "chatmessage_generation_run_id_fkey"
            FOREIGN KEY ("generation_run_id") REFERENCES "generation_run"("id") ON DELETE SET NULL;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'user_facts_subject_actor_id_fkey') THEN
        ALTER TABLE "user_facts" ADD CONSTRAINT "user_facts_subject_actor_id_fkey"
            FOREIGN KEY ("subject_actor_id") REFERENCES "session_actor"("id") ON DELETE SET NULL;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'user_facts_object_actor_id_fkey') THEN
        ALTER TABLE "user_facts" ADD CONSTRAINT "user_facts_object_actor_id_fkey"
            FOREIGN KEY ("object_actor_id") REFERENCES "session_actor"("id") ON DELETE SET NULL;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'user_facts_source_message_id_fkey') THEN
        ALTER TABLE "user_facts" ADD CONSTRAINT "user_facts_source_message_id_fkey"
            FOREIGN KEY ("source_message_id") REFERENCES "chatmessage"("id") ON DELETE SET NULL;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'user_facts_source_block_id_fkey') THEN
        ALTER TABLE "user_facts" ADD CONSTRAINT "user_facts_source_block_id_fkey"
            FOREIGN KEY ("source_block_id") REFERENCES "message_block"("id") ON DELETE SET NULL;
    END IF;
END $$;
