# NPC Multi-Actor Implementation

Branch: `feature/npc-multi-actor-p0`

## Cast model

- One user character.
- One primary character from the character library.
- Every additional person is a session NPC.
- NPC roster storage is unbounded; prompt selection is bounded to the primary,
  up to four detailed relevant NPCs, and up to three nearby/phone one-liners.
- NPC tiers: major, recurring, background, crowd.
- Presence: known, nearby, present, phone, offscreen, left, dormant, inactive.

## Implemented phases

### P0 — foundation

Additive schema/migration/backfill, message sequence, speaker parser,
chat/utility provider split, idempotent retry, branch ID remapping, and
generation diagnostics.

### P1 — roster, prompt, streaming

- NPC-first system prompt (`multi-v1`) with `[Name]` blocks, 25–50 words,
  one/two speakers, user asterisk cues, initiative, continuity, and conditional
  phone/stutter/entrant/jealousy/interruption modules.
- Dynamic NPC registration from user cues and unknown model speaker labels,
  with reuse before creation.
- Actor list/add/edit/presence/merge APIs.
- SSE v2 meta/token/provisional blocks/message/usage/final/error events.
- Multi-bubble streaming/final rendering, cast header stack, searchable cast
  drawer grouped by presence, add/pin/presence/merge controls.
- Structured scene-state delta validation and legacy dual-write.

### P2 — memory and history

- Block-aware fact extraction after reply persistence with actor IDs, scope,
  witnesses, confidence, dedupe, and supersession.
- Fact retrieval quotas for user, present actors, and open threads.
- Structured asynchronous episodic summary keyed by actor ID; checkpoint by
  message sequence; compact rendering into prompt.
- Edit/regenerate derived-data rollback for facts/events/presence plus snapshot
  restore on failure.
- Branch copies/remaps actors, blocks, events, facts, scene, and summary.
- Inspector shows provider/model, generation diagnostics, roster, scene,
  summary, and facts by actor/witness.
- Chapters use real speaker blocks.

### P3 — creation and polish

- Character generation uses `[Name]`, asterisk actions, plain unquoted
  dialogue, and 25–50-word directives.
- Character update validates required fields and stores empty optional text
  fields as empty strings rather than null.
- Editor explains primary-only cast and session snapshot behavior.
- Dashboard and session sidebar show NPC count and present cast.
- Composer `@Name` chips map to addressed actor IDs.
- Unknown/provisional NPCs can be merged from the cast drawer.

## Environment

```env
AI_BASE_URL="https://your-openai-compatible-host/v1"
AI_API_KEY="..."
AI_MODEL_ID="lora-adapter-v10"
AI_SUPPORTS_MIN_P="true"
AI_SUPPORTS_REPETITION_PENALTY="true"
AI_SUPPORTS_STOP="true"

# Optional; falls back to AI_*.
UTILITY_AI_BASE_URL=""
UTILITY_AI_API_KEY=""
UTILITY_AI_MODEL_ID=""

MULTI_ACTOR_MODE="on"
```

Modes:

- `off`: legacy prompt/sampler, parser diagnostics still recorded.
- `shadow`: legacy prompt, multi-actor persistence/diagnostics.
- `on`: NPC prompt, 160 max tokens, temperature default 0.9 when the client
  does not send one, min-p/repetition penalty when provider supports them.

## Migration and verification

```bash
npx prisma migrate deploy
npm run db:backfill:multi-actor
npm test
npm run typecheck
npx prisma validate
npm run build
```

Do not apply migration/backfill to a production database without an explicit
deployment decision and a backup/checkpoint appropriate to that environment.
