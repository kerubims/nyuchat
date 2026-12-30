import type { Prisma } from '@prisma/client';

import { createNpcActor, ensureSessionActors, type SeedNpcInput } from '@/lib/actors';
import { persistMessageBlocks } from '@/lib/chat/persistence';
import { prisma } from '@/lib/db';
import { emptySceneState, formatLegacySceneState } from '@/lib/sceneState';

export async function GET() {
  const sessions = await prisma.chatSession.findMany({
    include: {
      character: { select: { id: true, name: true, avatar_url: true } },
      actors: {
        select: {
          id: true,
          actor_key: true,
          kind: true,
          tier: true,
          display_name: true,
          role_label: true,
          status: true,
          zone: true,
          avatar_url: true,
          color_seed: true,
          sort_order: true,
        },
        orderBy: [{ sort_order: 'asc' }, { created_at: 'asc' }],
      },
    },
    orderBy: { updated_at: 'desc' },
  });
  return Response.json(sessions);
}

export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as {
    characterId?: string;
    seedNpcs?: SeedNpcInput[];
  } | null;
  const characterId = body?.characterId;
  if (!characterId) return Response.json({ error: 'characterId required' }, { status: 400 });

  const seedNpcs = Array.isArray(body?.seedNpcs) ? body.seedNpcs.slice(0, 50) : [];
  if (seedNpcs.some((npc) => !npc?.displayName?.trim())) {
    return Response.json({ error: 'seedNpcs[].displayName is required' }, { status: 400 });
  }

  const [character, profile] = await Promise.all([
    prisma.character.findUnique({ where: { id: characterId } }),
    prisma.userProfile.findFirst({ orderBy: { created_at: 'asc' } }),
  ]);
  if (!character) return Response.json({ error: 'character not found' }, { status: 404 });

  const session = await prisma.$transaction(async (tx) => {
    const created = await tx.chatSession.create({
      data: {
        character_id: characterId,
        title: character.name,
        current_state: `Location: unspecified | Time: evening | Actors: ${character.name}, ${profile?.display_name ?? 'User'}`,
      },
    });

    let actors = await ensureSessionActors(tx, {
      sessionId: created.id,
      character,
      profile,
    });
    for (const npc of seedNpcs) {
      actors = [...actors, await createNpcActor(tx, created.id, npc, 'seed')];
    }

    const greeting = await tx.chatMessage.create({
      data: {
        chat_session_id: created.id,
        seq: 1,
        sender: 'assistant',
        content: character.greeting,
      },
    });
    await persistMessageBlocks(tx, {
      messageId: greeting.id,
      content: character.greeting,
      actors,
    });

    const presentActors = actors.filter((actor) => actor.status === 'present');
    const scene = emptySceneState(1);
    scene.time = 'evening';
    scene.presentActorIds = presentActors.map((actor) => actor.id);
    scene.nearbyActorIds = actors.filter((actor) => actor.status === 'nearby').map((actor) => actor.id);
    scene.offscreenActorIds = actors
      .filter((actor) => ['known', 'offscreen', 'dormant'].includes(actor.status))
      .map((actor) => actor.id);
    scene.lastSpeakerActorIds = actors
      .filter((actor) => actor.kind === 'primary')
      .map((actor) => actor.id);

    return tx.chatSession.update({
      where: { id: created.id },
      data: {
        scene_state: scene as unknown as Prisma.InputJsonValue,
        scene_last_seq: 1,
        current_state: formatLegacySceneState(
          scene,
          presentActors.map((actor) => actor.display_name)
        ),
      },
      include: {
        character: { select: { id: true, name: true, avatar_url: true } },
        actors: { orderBy: [{ sort_order: 'asc' }, { created_at: 'asc' }] },
      },
    });
  });

  return Response.json(session, { status: 201 });
}
