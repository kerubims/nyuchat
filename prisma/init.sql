-- uChat schema init (mirrors prisma/schema.prisma; vector 1024-dim per PRD BGE-M3)
CREATE TABLE IF NOT EXISTS "userprofile" (
    "id"             TEXT NOT NULL,
    "display_name"   TEXT NOT NULL DEFAULT 'User',
    "gender"         TEXT NOT NULL DEFAULT 'Not specified',
    "persona"        TEXT NOT NULL,
    "response_style" TEXT NOT NULL,
    "created_at"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at"     TIMESTAMP(3) NOT NULL,
    CONSTRAINT "userprofile_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "character" (
    "id"                  TEXT NOT NULL,
    "name"                TEXT NOT NULL,
    "avatar_url"          TEXT,
    "gender"              TEXT NOT NULL DEFAULT 'Not specified',
    "persona"             TEXT NOT NULL,
    "greeting"            TEXT NOT NULL,
    "backstory"           TEXT NOT NULL,
    "key_memories"        TEXT NOT NULL,
    "scenario"            TEXT NOT NULL,
    "response_directives" TEXT NOT NULL,
    "example_dialogue"    TEXT NOT NULL,
    "created_at"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at"          TIMESTAMP(3) NOT NULL,
    CONSTRAINT "character_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "chatsession" (
    "id"               TEXT NOT NULL,
    "character_id"     TEXT NOT NULL,
    "title"            TEXT NOT NULL,
    "global_summary"   TEXT,
    "summary_json"     JSONB,
    "summary_version"  INTEGER NOT NULL DEFAULT 0,
    "current_state"    TEXT,
    "scene_state"      JSONB,
    "scene_version"    INTEGER NOT NULL DEFAULT 0,
    "scene_last_seq"   INTEGER NOT NULL DEFAULT 0,
    "msg_since_summary" INTEGER NOT NULL DEFAULT 0,
    "total_prompt_tokens" INTEGER NOT NULL DEFAULT 0,
    "total_completion_tokens" INTEGER NOT NULL DEFAULT 0,
    "total_cost_usd"   DOUBLE PRECISION NOT NULL DEFAULT 0,
    "parent_session_id" TEXT,
    "branch_label"     TEXT,
    "summary_upto_msg_id" TEXT,
    "summary_upto_seq" INTEGER,
    "created_at"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at"       TIMESTAMP(3) NOT NULL,
    CONSTRAINT "chatsession_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "chatmessage" (
    "id"             TEXT NOT NULL,
    "chat_session_id" TEXT NOT NULL,
    "seq"            INTEGER,
    "sender"         TEXT NOT NULL,
    "content"        TEXT NOT NULL,
    "parser_version" INTEGER,
    "generation_run_id" TEXT,
    "created_at"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "chatmessage_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "user_facts" (
    "id"           TEXT NOT NULL,
    "user_id"      TEXT NOT NULL,
    "character_id" TEXT NOT NULL,
    "session_id"   TEXT,
    "subject_actor_id" TEXT,
    "object_actor_id" TEXT,
    "scope"        TEXT NOT NULL DEFAULT 'session',
    "witness_actor_ids" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "source_message_id" TEXT,
    "source_block_id" TEXT,
    "confidence"   DOUBLE PRECISION NOT NULL DEFAULT 1,
    "status"       TEXT NOT NULL DEFAULT 'active',
    "superseded_by_id" TEXT,
    "subject"      TEXT NOT NULL,
    "predicate"    TEXT NOT NULL,
    "object"       TEXT NOT NULL,
    "raw_fact"     TEXT NOT NULL,
    "embedding"    vector(1024),
    "created_at"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "user_facts_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "chatsession" ADD CONSTRAINT "chatsession_character_id_fkey"
    FOREIGN KEY ("character_id") REFERENCES "character"("id") ON DELETE CASCADE;
ALTER TABLE "chatmessage" ADD CONSTRAINT "chatmessage_chat_session_id_fkey"
    FOREIGN KEY ("chat_session_id") REFERENCES "chatsession"("id") ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS "chatsession_character_id_idx" ON "chatsession"("character_id");
CREATE INDEX IF NOT EXISTS "chatmessage_chat_session_id_idx" ON "chatmessage"("chat_session_id");
CREATE INDEX IF NOT EXISTS "user_facts_user_id_character_id_idx" ON "user_facts"("user_id", "character_id");

-- RAG: HNSW dense index + GIN lexical index (2-stage hybrid search, PRD §1.8)
CREATE INDEX IF NOT EXISTS "user_facts_embedding_hnsw"
    ON "user_facts" USING hnsw ("embedding" vector_cosine_ops) WITH (m = 16, ef_construction = 64);
CREATE INDEX IF NOT EXISTS "user_facts_raw_fact_trgm"
    ON "user_facts" USING gin ("raw_fact" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "user_facts_object_trgm"
    ON "user_facts" USING gin ("object" gin_trgm_ops);

-- NPC-first multi-actor foundation (mirrors migration 20261230000000)
CREATE TABLE IF NOT EXISTS "session_actor" (
    "id" TEXT NOT NULL, "session_id" TEXT NOT NULL, "actor_key" TEXT NOT NULL,
    "kind" TEXT NOT NULL, "tier" TEXT NOT NULL DEFAULT 'background', "character_id" TEXT,
    "display_name" TEXT NOT NULL, "aliases" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "role_label" TEXT, "gender" TEXT, "pronouns" TEXT, "avatar_url" TEXT,
    "color_seed" TEXT NOT NULL, "persona_snapshot" TEXT NOT NULL DEFAULT '',
    "voice_notes" TEXT NOT NULL DEFAULT '', "relationship" TEXT NOT NULL DEFAULT '',
    "directives" TEXT NOT NULL DEFAULT '', "status" TEXT NOT NULL DEFAULT 'known',
    "zone" TEXT, "goal" TEXT NOT NULL DEFAULT '', "knowledge_notes" TEXT NOT NULL DEFAULT '',
    "pinned" BOOLEAN NOT NULL DEFAULT false, "mention_count" INTEGER NOT NULL DEFAULT 0,
    "speech_count" INTEGER NOT NULL DEFAULT 0, "presence_source" TEXT NOT NULL DEFAULT 'seed',
    "confidence" DOUBLE PRECISION NOT NULL DEFAULT 1, "sort_order" INTEGER NOT NULL DEFAULT 0,
    "first_seen_seq" INTEGER, "last_seen_seq" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "session_actor_pkey" PRIMARY KEY ("id")
);
CREATE TABLE IF NOT EXISTS "session_actor_event" (
    "id" TEXT NOT NULL, "session_id" TEXT NOT NULL, "actor_id" TEXT NOT NULL,
    "event_type" TEXT NOT NULL, "effective_seq" INTEGER NOT NULL, "source_message_id" TEXT,
    "payload" JSONB NOT NULL DEFAULT '{}'::jsonb, "source" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "session_actor_event_pkey" PRIMARY KEY ("id")
);
CREATE TABLE IF NOT EXISTS "message_block" (
    "id" TEXT NOT NULL, "message_id" TEXT NOT NULL, "actor_id" TEXT,
    "ordinal" INTEGER NOT NULL, "kind" TEXT NOT NULL, "raw_label" TEXT,
    "content" TEXT NOT NULL, "diagnostics" JSONB NOT NULL DEFAULT '{}'::jsonb,
    CONSTRAINT "message_block_pkey" PRIMARY KEY ("id")
);
CREATE TABLE IF NOT EXISTS "generation_run" (
    "id" TEXT NOT NULL, "session_id" TEXT NOT NULL, "provider_kind" TEXT NOT NULL,
    "provider_host" TEXT, "requested_model" TEXT NOT NULL, "returned_model" TEXT,
    "adapter" TEXT, "prompt_version" TEXT, "prompt_hash" TEXT,
    "sampler" JSONB NOT NULL DEFAULT '{}'::jsonb, "prompt_tokens" INTEGER,
    "completion_tokens" INTEGER, "ttft_ms" INTEGER, "total_ms" INTEGER,
    "label_coverage" DOUBLE PRECISION, "speaker_actor_ids" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "unknown_labels" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "invalid_user_block" BOOLEAN NOT NULL DEFAULT false, "finish_reason" TEXT,
    "error_class" TEXT, "fallback_used" BOOLEAN NOT NULL DEFAULT false,
    "cost_usd" DOUBLE PRECISION, "cost_source" TEXT NOT NULL DEFAULT 'unknown',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "generation_run_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "session_actor" ADD CONSTRAINT "session_actor_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "chatsession"("id") ON DELETE CASCADE;
ALTER TABLE "session_actor" ADD CONSTRAINT "session_actor_character_id_fkey" FOREIGN KEY ("character_id") REFERENCES "character"("id") ON DELETE SET NULL;
ALTER TABLE "session_actor_event" ADD CONSTRAINT "session_actor_event_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "chatsession"("id") ON DELETE CASCADE;
ALTER TABLE "session_actor_event" ADD CONSTRAINT "session_actor_event_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "session_actor"("id") ON DELETE CASCADE;
ALTER TABLE "session_actor_event" ADD CONSTRAINT "session_actor_event_source_message_id_fkey" FOREIGN KEY ("source_message_id") REFERENCES "chatmessage"("id") ON DELETE SET NULL;
ALTER TABLE "message_block" ADD CONSTRAINT "message_block_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "chatmessage"("id") ON DELETE CASCADE;
ALTER TABLE "message_block" ADD CONSTRAINT "message_block_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "session_actor"("id") ON DELETE SET NULL;
ALTER TABLE "generation_run" ADD CONSTRAINT "generation_run_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "chatsession"("id") ON DELETE CASCADE;
ALTER TABLE "chatmessage" ADD CONSTRAINT "chatmessage_generation_run_id_fkey" FOREIGN KEY ("generation_run_id") REFERENCES "generation_run"("id") ON DELETE SET NULL;
ALTER TABLE "user_facts" ADD CONSTRAINT "user_facts_subject_actor_id_fkey" FOREIGN KEY ("subject_actor_id") REFERENCES "session_actor"("id") ON DELETE SET NULL;
ALTER TABLE "user_facts" ADD CONSTRAINT "user_facts_object_actor_id_fkey" FOREIGN KEY ("object_actor_id") REFERENCES "session_actor"("id") ON DELETE SET NULL;
ALTER TABLE "user_facts" ADD CONSTRAINT "user_facts_source_message_id_fkey" FOREIGN KEY ("source_message_id") REFERENCES "chatmessage"("id") ON DELETE SET NULL;
ALTER TABLE "user_facts" ADD CONSTRAINT "user_facts_source_block_id_fkey" FOREIGN KEY ("source_block_id") REFERENCES "message_block"("id") ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "chatmessage_chat_session_id_seq_key" ON "chatmessage"("chat_session_id", "seq");
CREATE UNIQUE INDEX IF NOT EXISTS "chatmessage_generation_run_id_key" ON "chatmessage"("generation_run_id");
CREATE INDEX IF NOT EXISTS "chatmessage_chat_session_id_created_at_idx" ON "chatmessage"("chat_session_id", "created_at");
CREATE UNIQUE INDEX IF NOT EXISTS "session_actor_session_id_actor_key_key" ON "session_actor"("session_id", "actor_key");
CREATE INDEX IF NOT EXISTS "session_actor_session_id_status_sort_order_idx" ON "session_actor"("session_id", "status", "sort_order");
CREATE INDEX IF NOT EXISTS "session_actor_session_id_kind_tier_idx" ON "session_actor"("session_id", "kind", "tier");
CREATE INDEX IF NOT EXISTS "session_actor_event_session_id_effective_seq_idx" ON "session_actor_event"("session_id", "effective_seq");
CREATE INDEX IF NOT EXISTS "session_actor_event_actor_id_effective_seq_idx" ON "session_actor_event"("actor_id", "effective_seq");
CREATE UNIQUE INDEX IF NOT EXISTS "message_block_message_id_ordinal_key" ON "message_block"("message_id", "ordinal");
CREATE INDEX IF NOT EXISTS "message_block_actor_id_idx" ON "message_block"("actor_id");
CREATE INDEX IF NOT EXISTS "generation_run_session_id_created_at_idx" ON "generation_run"("session_id", "created_at");
CREATE INDEX IF NOT EXISTS "user_facts_session_id_idx" ON "user_facts"("session_id");
CREATE INDEX IF NOT EXISTS "user_facts_subject_actor_id_status_idx" ON "user_facts"("subject_actor_id", "status");
CREATE INDEX IF NOT EXISTS "user_facts_object_actor_id_status_idx" ON "user_facts"("object_actor_id", "status");
CREATE INDEX IF NOT EXISTS "user_facts_source_message_id_idx" ON "user_facts"("source_message_id");
CREATE INDEX IF NOT EXISTS "chatsession_parent_session_id_idx" ON "chatsession"("parent_session_id");
