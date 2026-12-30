import type { Prisma } from '@prisma/client';

import { ensureSessionActors } from '@/lib/actors';
import { prisma } from '@/lib/db';
import { normalizeSceneState } from '@/lib/sceneState';

// Fork a session at a chosen assistant message. Actors, messages, blocks,
// actor events, scene/summary state, and session facts are copied with ID
// remapping. Message sequence is preserved so summary checkpoints stay valid.

function remapActorIds(value: unknown, actorIdMap: Map<string, string>): unknown {
  if (typeof value === 'string') return actorIdMap.get(value) ?? value;
  if (Array.isArray(value)) return value.map((item) => remapActorIds(item, actorIdMap));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        actorIdMap.get(key) ?? key,
        remapActorIds(item, actorIdMap),
      ])
    );
  }
  return value;
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = (await req.json().catch(() => null)) as { upToMessageId?: string } | null;
  if (!body) return Response.json({ error: 'invalid request body' }, { status: 400 });

  const { upToMessageId } = body;
  if (!upToMessageId) {
    return Response.json({ error: 'upToMessageId required' }, { status: 400 });
  }

  const source = await prisma.chatSession.findUnique({
    where: { id },
    include: { character: true },
  });
  if (!source) return Response.json({ error: 'session not found' }, { status: 404 });

  const pivot = await prisma.chatMessage.findUnique({ where: { id: upToMessageId } });
  if (!pivot || pivot.chat_session_id !== id) {
    return Response.json({ error: 'message does not belong to this session' }, { status: 400 });
  }
  if (pivot.sender !== 'assistant') {
    return Response.json({ error: 'can only branch from a character message' }, { status: 400 });
  }

  const profile = await prisma.userProfile.findFirst({ orderBy: { created_at: 'asc' } });

  const branch = await prisma.$transaction(async (tx) => {
    const sourceActors = await ensureSessionActors(tx, {
      sessionId: id,
      character: source.character,
      profile,
      source: 'backfill',
    });

    const allMessages = await tx.chatMessage.findMany({
      where: { chat_session_id: id },
      include: { blocks: { orderBy: { ordinal: 'asc' } } },
      orderBy: [{ seq: 'asc' }, { created_at: 'asc' }, { id: 'asc' }],
    });
    const pivotIndex = allMessages.findIndex((message) => message.id === pivot.id);
    const copiedMessages = allMessages.slice(0, pivotIndex + 1);
    const pivotSeq = pivot.seq ?? pivotIndex + 1;

    const siblings = await tx.chatSession.count({ where: { parent_session_id: id } });
    const label = `Branch ${siblings + 1}`;

    const created = await tx.chatSession.create({
      data: {
        character_id: source.character_id,
        title: `${source.character.name} — ${label}`,
        global_summary: source.global_summary,
        summary_json: (source.summary_json ?? undefined) as Prisma.InputJsonValue | undefined,
        summary_version: source.summary_version,
        current_state: source.current_state,
        scene_state: (source.scene_state ?? undefined) as Prisma.InputJsonValue | undefined,
        scene_version: source.scene_version,
        scene_last_seq: Math.min(source.scene_last_seq || pivotSeq, pivotSeq),
        msg_since_summary: source.msg_since_summary,
        summary_upto_seq:
          source.summary_upto_seq === null
            ? null
            : Math.min(source.summary_upto_seq, pivotSeq),
        total_prompt_tokens: source.total_prompt_tokens,
        total_completion_tokens: source.total_completion_tokens,
        total_cost_usd: source.total_cost_usd,
        parent_session_id: id,
        branch_label: label,
      },
    });

    const actorIdMap = new Map<string, string>();
    for (const actor of sourceActors) {
      const copied = await tx.sessionActor.create({
        data: {
          session_id: created.id,
          actor_key: actor.actor_key,
          kind: actor.kind,
          tier: actor.tier,
          character_id: actor.character_id,
          display_name: actor.display_name,
          aliases: (actor.aliases ?? []) as Prisma.InputJsonValue,
          role_label: actor.role_label,
          gender: actor.gender,
          pronouns: actor.pronouns,
          avatar_url: actor.avatar_url,
          color_seed: actor.color_seed,
          persona_snapshot: actor.persona_snapshot,
          voice_notes: actor.voice_notes,
          relationship: actor.relationship,
          directives: actor.directives,
          status: actor.status,
          zone: actor.zone,
          goal: actor.goal,
          knowledge_notes: actor.knowledge_notes,
          pinned: actor.pinned,
          mention_count: actor.mention_count,
          speech_count: actor.speech_count,
          presence_source: actor.presence_source,
          confidence: actor.confidence,
          sort_order: actor.sort_order,
          first_seen_seq: actor.first_seen_seq,
          last_seen_seq:
            actor.last_seen_seq === null ? null : Math.min(actor.last_seen_seq, pivotSeq),
        },
      });
      actorIdMap.set(actor.id, copied.id);
    }

    const messageIdMap = new Map<string, string>();
    const blockIdMap = new Map<string, string>();
    for (const [index, message] of copiedMessages.entries()) {
      const newMessageId = crypto.randomUUID();
      messageIdMap.set(message.id, newMessageId);
      await tx.chatMessage.create({
        data: {
          id: newMessageId,
          chat_session_id: created.id,
          seq: message.seq ?? index + 1,
          sender: message.sender,
          content: message.content,
          parser_version: message.parser_version,
          created_at: message.created_at,
        },
      });

      for (const block of message.blocks) {
        const newBlockId = crypto.randomUUID();
        blockIdMap.set(block.id, newBlockId);
        await tx.messageBlock.create({
          data: {
            id: newBlockId,
            message_id: newMessageId,
            actor_id: block.actor_id ? (actorIdMap.get(block.actor_id) ?? null) : null,
            ordinal: block.ordinal,
            kind: block.kind,
            raw_label: block.raw_label,
            content: block.content,
            diagnostics: (block.diagnostics ?? {}) as Prisma.InputJsonValue,
          },
        });
      }
    }

    const events = await tx.sessionActorEvent.findMany({
      where: { session_id: id, effective_seq: { lte: pivotSeq } },
      orderBy: [{ effective_seq: 'asc' }, { created_at: 'asc' }],
    });
    for (const event of events) {
      const actorId = actorIdMap.get(event.actor_id);
      if (!actorId) continue;
      await tx.sessionActorEvent.create({
        data: {
          session_id: created.id,
          actor_id: actorId,
          event_type: event.event_type,
          effective_seq: event.effective_seq,
          source_message_id: event.source_message_id
            ? (messageIdMap.get(event.source_message_id) ?? null)
            : null,
          payload: remapActorIds(event.payload, actorIdMap) as Prisma.InputJsonValue,
          source: event.source,
          created_at: event.created_at,
        },
      });
    }

    const facts = await tx.userFact.findMany({
      where: { session_id: id },
      orderBy: { created_at: 'asc' },
      select: {
        id: true,
        user_id: true,
        character_id: true,
        subject_actor_id: true,
        object_actor_id: true,
        scope: true,
        witness_actor_ids: true,
        source_message_id: true,
        source_block_id: true,
        confidence: true,
        status: true,
        superseded_by_id: true,
        subject: true,
        predicate: true,
        object: true,
        raw_fact: true,
        created_at: true,
      },
    });
    const factIdMap = new Map<string, string>();
    for (const fact of facts) {
      if (fact.source_message_id && !messageIdMap.has(fact.source_message_id)) continue;
      const newFactId = crypto.randomUUID();
      factIdMap.set(fact.id, newFactId);
      const witnessActorIds = Array.isArray(fact.witness_actor_ids)
        ? fact.witness_actor_ids
            .filter((actorId): actorId is string => typeof actorId === 'string')
            .map((actorId) => actorIdMap.get(actorId))
            .filter((actorId): actorId is string => Boolean(actorId))
        : [];

      await tx.$executeRaw`
        insert into user_facts (
          id, user_id, character_id, session_id, subject_actor_id, object_actor_id,
          scope, witness_actor_ids, source_message_id, source_block_id, confidence,
          status, superseded_by_id, subject, predicate, object, raw_fact, embedding, created_at
        )
        select
          ${newFactId}, ${fact.user_id}, ${fact.character_id}, ${created.id},
          ${fact.subject_actor_id ? (actorIdMap.get(fact.subject_actor_id) ?? null) : null},
          ${fact.object_actor_id ? (actorIdMap.get(fact.object_actor_id) ?? null) : null},
          ${fact.scope}, ${JSON.stringify(witnessActorIds)}::jsonb,
          ${fact.source_message_id ? (messageIdMap.get(fact.source_message_id) ?? null) : null},
          ${fact.source_block_id ? (blockIdMap.get(fact.source_block_id) ?? null) : null},
          ${fact.confidence}, ${fact.status}, null,
          ${fact.subject}, ${fact.predicate}, ${fact.object}, ${fact.raw_fact},
          embedding, ${fact.created_at}
        from user_facts
        where id = ${fact.id}`;
    }
    for (const fact of facts) {
      const newFactId = factIdMap.get(fact.id);
      const supersededById = fact.superseded_by_id ? factIdMap.get(fact.superseded_by_id) : null;
      if (newFactId && supersededById) {
        await tx.userFact.update({
          where: { id: newFactId },
          data: { superseded_by_id: supersededById },
        });
      }
    }

    const scene = normalizeSceneState(
      remapActorIds(source.scene_state, actorIdMap),
      pivotSeq
    );
    scene.lastSeq = Math.min(scene.lastSeq || pivotSeq, pivotSeq);

    return tx.chatSession.update({
      where: { id: created.id },
      data: {
        scene_state: scene as unknown as Prisma.InputJsonValue,
        summary_json: source.summary_json
          ? (remapActorIds(source.summary_json, actorIdMap) as Prisma.InputJsonValue)
          : undefined,
        summary_upto_msg_id: source.summary_upto_msg_id
          ? (messageIdMap.get(source.summary_upto_msg_id) ?? null)
          : null,
      },
      include: {
        character: { select: { id: true, name: true, avatar_url: true } },
        actors: { orderBy: [{ sort_order: 'asc' }, { created_at: 'asc' }] },
      },
    });
  }, { timeout: 120_000 });

  return Response.json({ branch }, { status: 201 });
}
