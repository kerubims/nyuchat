import type { Prisma } from '@prisma/client';

import { ensureSessionActors } from '../lib/actors';
import { persistMessageBlocks } from '../lib/chat/persistence';
import { prisma } from '../lib/db';
import { formatLegacySceneState, normalizeSceneState, parseLegacySceneState } from '../lib/sceneState';

/**
 * Idempotent P0 backfill for NPC multi-actor foundation.
 * Safe to rerun: actors are upserted, existing seq/blocks/scene are preserved.
 */
async function main() {
  const profile = await prisma.userProfile.findFirst({ orderBy: { created_at: 'asc' } });
  const sessions = await prisma.chatSession.findMany({
    include: { character: true },
    orderBy: { created_at: 'asc' },
  });

  let actorsEnsured = 0;
  let seqAssigned = 0;
  let blocksCreated = 0;
  let scenesCreated = 0;
  let factsLinked = 0;

  for (const session of sessions) {
    await prisma.$transaction(async (tx) => {
      const actors = await ensureSessionActors(tx, {
        sessionId: session.id,
        character: session.character,
        profile,
        source: 'backfill',
      });
      actorsEnsured += actors.length;

      const messages = await tx.chatMessage.findMany({
        where: { chat_session_id: session.id },
        orderBy: [{ seq: 'asc' }, { created_at: 'asc' }, { id: 'asc' }],
        include: { blocks: { select: { id: true } } },
      });

      let nextSeq = Math.max(0, ...messages.map((message) => message.seq ?? 0)) + 1;
      for (const message of messages) {
        let seq = message.seq;
        if (seq === null) {
          seq = nextSeq++;
          await tx.chatMessage.update({ where: { id: message.id }, data: { seq } });
          seqAssigned++;
        }

        if (message.sender === 'assistant' && message.blocks.length === 0) {
          const parsed = await persistMessageBlocks(tx, {
            messageId: message.id,
            content: message.content,
            actors,
          });
          blocksCreated += parsed.blocks.length;
        }
      }

      const lastSeq = Math.max(0, ...messages.map((message) => message.seq ?? 0), nextSeq - 1);
      if (!session.scene_state) {
        const present = actors
          .filter((actor) => actor.status === 'present')
          .map((actor) => actor.id);
        const scene = parseLegacySceneState(session.current_state, present, lastSeq);
        await tx.chatSession.update({
          where: { id: session.id },
          data: {
            scene_state: scene as unknown as Prisma.InputJsonValue,
            scene_last_seq: lastSeq,
            current_state:
              session.current_state ??
              formatLegacySceneState(
                scene,
                actors.filter((actor) => actor.status === 'present').map((actor) => actor.display_name)
              ),
          },
        });
        scenesCreated++;
      } else {
        const scene = normalizeSceneState(session.scene_state, lastSeq);
        if (session.scene_last_seq < lastSeq) {
          await tx.chatSession.update({
            where: { id: session.id },
            data: { scene_state: { ...scene, lastSeq } as unknown as Prisma.InputJsonValue, scene_last_seq: lastSeq },
          });
        }
      }

      if (session.summary_upto_msg_id && session.summary_upto_seq === null) {
        const checkpoint = messages.find((message) => message.id === session.summary_upto_msg_id);
        if (checkpoint?.seq !== null && checkpoint?.seq !== undefined) {
          await tx.chatSession.update({
            where: { id: session.id },
            data: { summary_upto_seq: checkpoint.seq },
          });
        }
      }

      const primary = actors.find((actor) => actor.kind === 'primary');
      const user = actors.find((actor) => actor.kind === 'user');
      const facts = await tx.userFact.findMany({
        where: {
          session_id: session.id,
          OR: [{ subject_actor_id: null }, { object_actor_id: null }],
        },
        select: { id: true, subject: true, object: true, subject_actor_id: true, object_actor_id: true },
      });
      for (const fact of facts) {
        const subjectActor =
          fact.subject_actor_id ??
          (primary && fact.subject.toLowerCase() === primary.display_name.toLowerCase()
            ? primary.id
            : user && ['user', user.display_name.toLowerCase()].includes(fact.subject.toLowerCase())
              ? user.id
              : null);
        const objectActor =
          fact.object_actor_id ??
          (primary && fact.object.toLowerCase() === primary.display_name.toLowerCase()
            ? primary.id
            : user && ['user', user.display_name.toLowerCase()].includes(fact.object.toLowerCase())
              ? user.id
              : null);
        if (subjectActor !== fact.subject_actor_id || objectActor !== fact.object_actor_id) {
          await tx.userFact.update({
            where: { id: fact.id },
            data: { subject_actor_id: subjectActor, object_actor_id: objectActor },
          });
          factsLinked++;
        }
      }
    }, { timeout: 120_000 });
  }

  console.log(
    JSON.stringify(
      {
        sessions: sessions.length,
        actorsEnsured,
        seqAssigned,
        blocksCreated,
        scenesCreated,
        factsLinked,
      },
      null,
      2
    )
  );
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
