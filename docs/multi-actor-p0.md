# NPC Multi-Actor P0

Branch: `feature/npc-multi-actor-p0`

P0 is the correctness foundation for NPC-first roleplay. It does not yet change
the system prompt or render multi-bubble chat.

## Cast model

- One user character.
- One primary character from the character library.
- Every additional person is a session NPC.
- NPCs may accumulate without a roster cap. Later phases select only relevant
  NPCs for the prompt.

## Included

- Additive Prisma schema and migration for `SessionActor`,
  `SessionActorEvent`, `MessageBlock`, and `GenerationRun`.
- Structured `scene_state` and `summary_json` columns with legacy dual-write.
- Per-session message `seq` and summary checkpoint by sequence.
- Shared incremental `[Name]` speaker parser and identity resolver.
- Chat/utility provider split:
  - Chat: `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL_ID`
  - Utility: `UTILITY_AI_BASE_URL`, `UTILITY_AI_API_KEY`,
    `UTILITY_AI_MODEL_ID` (falls back to chat provider)
- Capability-gated sampler fields for custom OpenAI-compatible endpoints.
- Idempotent normal chat retry through `clientMsgId`.
- Edit/regenerate snapshot restore when context assembly or provider calls fail.
- Separate SSE `message`, `usage`, and `final` events.
- Branch copying actors, messages, blocks, events, facts, scene, and summary
  with ID remapping.

## Migration

Apply the Prisma migration, then run the idempotent backfill:

```bash
npx prisma migrate deploy
npm run db:backfill:multi-actor
```

The backfill:

- Ensures user and primary actors for existing sessions.
- Assigns missing message sequence numbers.
- Parses legacy assistant messages into primary/unknown speaker blocks.
- Converts legacy `current_state` into structured `scene_state`.
- Sets `summary_upto_seq` from the legacy checkpoint when possible.
- Links obvious user/primary facts to actor IDs.

## Rollout flag

```env
MULTI_ACTOR_MODE=off
```

Supported values are `off`, `shadow`, and `on`. P0 records parser/provider
diagnostics in all modes. The NPC-aware prompt and multi-bubble UI land in P1.

## Verification

```bash
npm test
npm run typecheck
npx prisma validate
npm run build
```
