import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { ensureSessionActors } from '@/lib/actors';
import { remapSceneActorIds, remapSummaryActorIds } from '@/lib/chat/historyHelpers';
import type { SceneStateV1, SummaryJsonV1 } from '@/lib/chat/types';

// Sequence-based session branching (plan §8):
// - Copy messages by `seq <= pivot.seq` (fallback to created_at only for un-sequenced legacy rows).
// - Copy actors first and remap actor IDs across blocks, events, facts, scene_state, and summary_json.
// - Preserve `summary_upto_seq` instead of resetting checkpoint to fork tail!
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = (await req.json().catch(() => null)) as { upToMessageId?: string } | null;
  if (!body?.upToMessageId) {
    return Response.json({ error: 'upToMessageId required' }, { status: 400 });
  }

  const source = await prisma.chatSession.findUnique({
    where: { id },
    include: { character: { select: { name: true } } },
  });
  if (!source) return Response.json({ error: 'session not found' }, { status: 404 });

  const pivot = await prisma.chatMessage.findUnique({ where: { id: body.upToMessageId } });
  if (!pivot || pivot.chat_session_id !== id) {
    return Response.json({ error: 'message does not belong to this session' }, { status: 400 });
  }
  if (pivot.sender !== 'assistant') {
    return Response.json({ error: 'can only branch from a character message' }, { status: 400 });
  }

  await ensureSessionActors(id);

  const siblings = await prisma.chatSession.count({ where: { parent_session_id: id } });
  const label = `Branch ${siblings + 1}`;

  const branch = await prisma.$transaction(async (tx) => {
    const srcActors = await tx.sessionActor.findMany({
      where: { session_id: id },
      orderBy: { sort_order: 'asc' },
    });

    const presentCastNames = srcActors
      .filter((a) => a.kind !== 'user' && (a.status === 'present' || a.status === 'phone'))
      .map((a) => a.display_name);
    const titleCast =
      presentCastNames.length > 1
        ? presentCastNames.slice(0, 3).join(', ')
        : source.character.name;

    const created = await tx.chatSession.create({
      data: {
        character_id: source.character_id,
        title: `${titleCast} — ${label}`,
        global_summary: source.global_summary,
        summary_version: source.summary_version,
        summary_upto_seq: source.summary_upto_seq,
        current_state: source.current_state,
        scene_version: source.scene_version,
        scene_last_seq: pivot.seq ?? source.scene_last_seq,
        multi_actor_enabled: source.multi_actor_enabled,
        msg_since_summary: source.msg_since_summary,
        total_prompt_tokens: source.total_prompt_tokens,
        total_completion_tokens: source.total_completion_tokens,
        total_cost_usd: source.total_cost_usd,
        parent_session_id: id,
        branch_label: label,
      },
    });

    // 1. Copy actors & build old -> new actor ID map
    const actorIdMap = new Map<string, string>();
    for (const a of srcActors) {
      const newActorId = crypto.randomUUID();
      actorIdMap.set(a.id, newActorId);
      await tx.sessionActor.create({
        data: {
          id: newActorId,
          session_id: created.id,
          actor_key: a.actor_key,
          kind: a.kind,
          tier: a.tier,
          character_id: a.character_id,
          display_name: a.display_name,
          aliases: (a.aliases ?? []) as Prisma.InputJsonValue,
          role_label: a.role_label,
          gender: a.gender,
          pronouns: a.pronouns,
          avatar_url: a.avatar_url,
          color_seed: a.color_seed,
          persona_snapshot: a.persona_snapshot,
          voice_notes: a.voice_notes,
          relationship: a.relationship,
          directives: a.directives,
          status: a.status,
          zone: a.zone,
          goal: a.goal,
          knowledge_notes: a.knowledge_notes,
          pinned: a.pinned,
          mention_count: a.mention_count,
          speech_count: a.speech_count,
          presence_source: a.presence_source,
          confidence: a.confidence,
          sort_order: a.sort_order,
          first_seen_seq: a.first_seen_seq,
          last_seen_seq: a.last_seen_seq,
        },
      });
    }

    // 2. Copy messages strictly up to pivot.seq (inclusive) & build message ID map
    const allSrcMsgs = await tx.chatMessage.findMany({
      where: { chat_session_id: id },
      orderBy: [{ seq: 'asc' }, { created_at: 'asc' }, { id: 'asc' }],
      include: { blocks: { orderBy: { ordinal: 'asc' } } },
    });
    const pivotIdx = allSrcMsgs.findIndex((m) => m.id === pivot.id);
    const msgsToCopy =
      typeof pivot.seq === 'number'
        ? allSrcMsgs.filter((m) => (typeof m.seq === 'number' ? m.seq <= pivot.seq! : false))
        : pivotIdx >= 0
          ? allSrcMsgs.slice(0, pivotIdx + 1)
          : [];

    const msgIdMap = new Map<string, string>();
    const maxSeq = msgsToCopy.reduce((max, m, idx) => Math.max(max, m.seq ?? idx + 1), 0);

    for (let idx = 0; idx < msgsToCopy.length; idx++) {
      const m = msgsToCopy[idx];
      const newMsgId = crypto.randomUUID();
      msgIdMap.set(m.id, newMsgId);
      const seqVal = m.seq ?? idx + 1;

      await tx.chatMessage.create({
        data: {
          id: newMsgId,
          chat_session_id: created.id,
          seq: seqVal,
          sender: m.sender,
          content: m.content,
          parser_version: m.parser_version,
          created_at: m.created_at,
        },
      });

      if (m.blocks.length > 0) {
        await tx.messageBlock.createMany({
          data: m.blocks.map((b) => ({
            message_id: newMsgId,
            actor_id: b.actor_id ? actorIdMap.get(b.actor_id) ?? null : null,
            ordinal: b.ordinal,
            kind: b.kind,
            raw_label: b.raw_label,
            content: b.content,
            diagnostics: (b.diagnostics ?? {}) as Prisma.InputJsonValue,
          })),
        });
      }
    }

    // 3. Copy actor events up to maxSeq with remapped IDs
    const srcEvents = await tx.sessionActorEvent.findMany({
      where: { session_id: id, effective_seq: { lte: maxSeq } },
      orderBy: [{ effective_seq: 'asc' }, { created_at: 'asc' }],
    });
    if (srcEvents.length > 0) {
      await tx.sessionActorEvent.createMany({
        data: srcEvents
          .filter((ev) => actorIdMap.has(ev.actor_id))
          .map((ev) => ({
            session_id: created.id,
            actor_id: actorIdMap.get(ev.actor_id)!,
            event_type: ev.event_type,
            effective_seq: ev.effective_seq,
            source_message_id: ev.source_message_id ? msgIdMap.get(ev.source_message_id) ?? null : null,
            payload: (ev.payload ?? {}) as Prisma.InputJsonValue,
            source: ev.source,
            created_at: ev.created_at,
          })),
      });
    }

    // 4. Copy active facts (preserving embeddings; excluding facts sourced after fork!)
    const copiedOldMsgIds = new Set(msgIdMap.keys());
    const srcFacts = await tx.userFact.findMany({
      where: { session_id: id, status: 'active' },
      select: {
        id: true,
        subject_actor_id: true,
        object_actor_id: true,
        witness_actor_ids: true,
        source_message_id: true,
      },
    });
    for (const f of srcFacts) {
      if (f.source_message_id && !copiedOldMsgIds.has(f.source_message_id)) {
        continue; // fact belonged to future turn beyond branch pivot
      }
      const newSubj = f.subject_actor_id ? actorIdMap.get(f.subject_actor_id) ?? null : null;
      const newObj = f.object_actor_id ? actorIdMap.get(f.object_actor_id) ?? null : null;
      const newWitnesses = Array.isArray(f.witness_actor_ids)
        ? (f.witness_actor_ids as string[]).map((w) => actorIdMap.get(w) ?? w)
        : [];
      const newSourceMsg = f.source_message_id ? msgIdMap.get(f.source_message_id) ?? null : null;

      await tx.$executeRaw`
        insert into user_facts (
          id, user_id, character_id, session_id, subject, predicate, object, raw_fact,
          subject_actor_id, object_actor_id, scope, witness_actor_ids,
          source_message_id, confidence, status, embedding, created_at
        )
        select
          gen_random_uuid(), user_id, character_id, ${created.id}, subject, predicate, object, raw_fact,
          ${newSubj}, ${newObj}, scope, ${JSON.stringify(newWitnesses)}::jsonb,
          ${newSourceMsg}, confidence, status, embedding, created_at
        from user_facts
        where id = ${f.id}`;
    }

    // 5. Remap structured scene_state & summary_json AND preserve summary checkpoint sequence!
    const remappedScene = remapSceneActorIds(source.scene_state as unknown as SceneStateV1 | null, actorIdMap);
    const remappedSummary = remapSummaryActorIds(source.summary_json as unknown as SummaryJsonV1 | null, actorIdMap);
    const remappedSummaryMsgId = source.summary_upto_msg_id
      ? msgIdMap.get(source.summary_upto_msg_id) ?? null
      : null;

    const updated = await tx.chatSession.update({
      where: { id: created.id },
      data: {
        ...(remappedScene ? { scene_state: remappedScene as unknown as Prisma.InputJsonValue } : {}),
        ...(remappedSummary ? { summary_json: remappedSummary as unknown as Prisma.InputJsonValue } : {}),
        summary_upto_msg_id: remappedSummaryMsgId,
        summary_upto_seq:
          typeof source.summary_upto_seq === 'number' && source.summary_upto_seq <= maxSeq
            ? source.summary_upto_seq
            : null,
        scene_last_seq: maxSeq,
      },
    });

    return updated;
  });

  return Response.json({ branch }, { status: 201 });
}
