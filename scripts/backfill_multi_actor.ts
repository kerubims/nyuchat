import { prisma } from '../lib/db';
import { parseSpeakerBlocks, PARSER_VERSION } from '../lib/chat/speakerParser';
import { getColorSeedForName, type RosterActor } from '../lib/chat/types';
import { parseLegacyState, createInitialSceneState } from '../lib/sceneState';

/**
 * Idempotent expand-phase backfill for multi-character roleplay.
 * Run via: npx tsx scripts/backfill_multi_actor.ts
 *
 * Actions per session:
 * 1. Ensure `user` and `primary` SessionActor snapshots exist.
 * 2. Assign contiguous `seq` (1..N ordered by created_at ASC, id ASC) for messages missing `seq`.
 * 3. Parse legacy assistant messages into `message_block` rows (fallback to primary actor).
 * 4. Populate `scene_state` JSON from legacy `current_state` if null.
 * 5. Populate `summary_upto_seq` from `summary_upto_msg_id` if null.
 * 6. Link `user_facts` rows to user/primary actor IDs where safe and missing.
 */
async function main() {
  const userProfile = await prisma.userProfile.findFirst();
  const userName = userProfile?.display_name || 'User';
  const userPersona = userProfile?.persona || '';
  const userGender = userProfile?.gender || null;

  const sessions = await prisma.chatSession.findMany({
    include: { character: true },
    orderBy: { created_at: 'asc' },
  });

  console.log(`[backfill] Found ${sessions.length} sessions.`);

  let actorsCreated = 0;
  let seqAssigned = 0;
  let blocksCreated = 0;
  let scenesInitialized = 0;
  let factsLinked = 0;

  for (const session of sessions) {
    // 1. Ensure user & primary SessionActor rows exist
    let userActor = await prisma.sessionActor.findUnique({
      where: { session_id_actor_key: { session_id: session.id, actor_key: 'user' } },
    });
    if (!userActor) {
      userActor = await prisma.sessionActor.create({
        data: {
          session_id: session.id,
          actor_key: 'user',
          kind: 'user',
          tier: 'primary',
          display_name: userName,
          aliases: userName !== 'User' ? ['User'] : [],
          role_label: 'user',
          gender: userGender,
          color_seed: getColorSeedForName(userName, 'user'),
          persona_snapshot: userPersona,
          status: 'present',
          presence_source: 'backfill',
          sort_order: 0,
        },
      });
      actorsCreated++;
    }

    let primaryActor = await prisma.sessionActor.findUnique({
      where: { session_id_actor_key: { session_id: session.id, actor_key: 'primary' } },
    });
    if (!primaryActor) {
      primaryActor = await prisma.sessionActor.create({
        data: {
          session_id: session.id,
          actor_key: 'primary',
          kind: 'primary',
          tier: 'primary',
          character_id: session.character.id,
          display_name: session.character.name,
          aliases: [],
          gender: session.character.gender,
          avatar_url: session.character.avatar_url,
          color_seed: getColorSeedForName(session.character.name, 'primary'),
          persona_snapshot: session.character.persona,
          directives: session.character.response_directives,
          status: 'present',
          presence_source: 'backfill',
          sort_order: 1,
        },
      });
      actorsCreated++;
    }

    const dbActors = await prisma.sessionActor.findMany({
      where: { session_id: session.id },
      orderBy: { sort_order: 'asc' },
    });
    const roster: RosterActor[] = dbActors.map((a) => ({
      id: a.id,
      session_id: a.session_id,
      actor_key: a.actor_key,
      kind: a.kind as RosterActor['kind'],
      tier: a.tier as RosterActor['tier'],
      character_id: a.character_id,
      display_name: a.display_name,
      aliases: Array.isArray(a.aliases) ? (a.aliases as string[]) : [],
      role_label: a.role_label,
      gender: a.gender,
      pronouns: a.pronouns,
      avatar_url: a.avatar_url,
      color_seed: a.color_seed,
      persona_snapshot: a.persona_snapshot,
      voice_notes: a.voice_notes,
      relationship: a.relationship,
      directives: a.directives,
      status: a.status as RosterActor['status'],
      zone: a.zone,
      goal: a.goal,
      knowledge_notes: a.knowledge_notes,
      pinned: a.pinned,
      mention_count: a.mention_count,
      speech_count: a.speech_count,
      presence_source: a.presence_source as RosterActor['presence_source'],
      confidence: a.confidence,
      sort_order: a.sort_order,
      first_seen_seq: a.first_seen_seq,
      last_seen_seq: a.last_seen_seq,
    }));

    // 2. Assign seq to any messages missing it
    const msgs = await prisma.chatMessage.findMany({
      where: { chat_session_id: session.id },
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
      include: { blocks: { select: { id: true } } },
    });

    const hasMissingSeq = msgs.some((m) => m.seq === null);
    let maxSeq = 0;
    if (hasMissingSeq) {
      // Assign strictly increasing seq starting from max existing or 1
      const existingSeqs = new Set(msgs.map((m) => m.seq).filter((s): s is number => typeof s === 'number'));
      if (existingSeqs.size === 0) {
        for (let i = 0; i < msgs.length; i++) {
          const next = i + 1;
          await prisma.chatMessage.update({
            where: { id: msgs[i].id },
            data: { seq: next },
          });
          msgs[i].seq = next;
          seqAssigned++;
        }
        maxSeq = msgs.length;
      } else {
        maxSeq = Math.max(...existingSeqs);
        for (const m of msgs) {
          if (m.seq === null) {
            maxSeq++;
            await prisma.chatMessage.update({
              where: { id: m.id },
              data: { seq: maxSeq },
            });
            m.seq = maxSeq;
            seqAssigned++;
          }
        }
      }
    } else {
      maxSeq = msgs.reduce((acc, m) => Math.max(acc, m.seq ?? 0), 0);
    }

    // 3. Parse legacy assistant messages into message_block rows if missing
    for (const m of msgs) {
      if (m.sender !== 'assistant' || m.blocks.length > 0) continue;
      const parsed = parseSpeakerBlocks(m.content, roster);
      if (parsed.blocks.length > 0) {
        await prisma.messageBlock.createMany({
          data: parsed.blocks.map((b) => ({
            message_id: m.id,
            actor_id: b.actorId,
            ordinal: b.ordinal,
            kind: b.kind,
            raw_label: b.rawLabel,
            content: b.content,
            diagnostics: b.diagnostics as object,
          })),
          skipDuplicates: true,
        });
        await prisma.chatMessage.update({
          where: { id: m.id },
          data: { parser_version: PARSER_VERSION },
        });
        blocksCreated += parsed.blocks.length;
      }
    }

    // 4. Initialize scene_state JSON if missing
    const sessionPatch: Record<string, unknown> = {};
    if (!session.scene_state) {
      const legacy = parseLegacyState(session.current_state);
      sessionPatch.scene_state = createInitialSceneState({
        location: legacy.location,
        time: legacy.time,
        actors: roster,
        lastSeq: maxSeq,
      });
      sessionPatch.scene_last_seq = maxSeq;
      sessionPatch.scene_version = Math.max(1, session.scene_version);
      scenesInitialized++;
    }

    // 5. Populate summary_upto_seq from summary_upto_msg_id if missing
    if (session.summary_upto_msg_id && session.summary_upto_seq === null) {
      const cpMsg = msgs.find((m) => m.id === session.summary_upto_msg_id);
      if (cpMsg && typeof cpMsg.seq === 'number') {
        sessionPatch.summary_upto_seq = cpMsg.seq;
      }
    }

    if (Object.keys(sessionPatch).length > 0) {
      await prisma.chatSession.update({
        where: { id: session.id },
        data: sessionPatch,
      });
    }

    // 6. Link unlinked facts for this session to user or primary actor where safe
    const unlinkedFacts = await prisma.userFact.findMany({
      where: { session_id: session.id, subject_actor_id: null },
      select: { id: true, subject: true },
    });
    const normUser = userName.trim().toLowerCase();
    const normPrimary = session.character.name.trim().toLowerCase();
    for (const f of unlinkedFacts) {
      const subj = f.subject.trim().toLowerCase();
      let subjectActorId: string | null = null;
      let scope: string | undefined;
      if (subj === 'user' || (normUser && subj === normUser)) {
        subjectActorId = userActor.id;
        scope = 'user';
      } else if (subj === normPrimary || subj === 'character') {
        subjectActorId = primaryActor.id;
        scope = 'session';
      }
      if (subjectActorId) {
        await prisma.userFact.update({
          where: { id: f.id },
          data: { subject_actor_id: subjectActorId, ...(scope ? { scope } : {}) },
        });
        factsLinked++;
      }
    }
  }

  console.log(
    JSON.stringify(
      {
        sessions: sessions.length,
        actorsCreated,
        seqAssigned,
        blocksCreated,
        scenesInitialized,
        factsLinked,
      },
      null,
      2
    )
  );
}

main()
  .catch((err) => {
    console.error('[backfill] failed:', err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
