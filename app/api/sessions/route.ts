import { prisma } from '@/lib/db';
import { getMultiActorMode } from '@/lib/provider';
import { createNpcActor, ensureSessionActors, type SeedNpcInput } from '@/lib/actors';
import { createInitialSceneState, sceneStateToLegacyString } from '@/lib/sceneState';
import { parseSpeakerBlocks, PARSER_VERSION } from '@/lib/chat/speakerParser';
import type { Prisma } from '@prisma/client';

export async function GET() {
  const sessions = await prisma.chatSession.findMany({
    include: {
      character: { select: { id: true, name: true, avatar_url: true } },
      actors: {
        select: { id: true, display_name: true, kind: true, status: true },
        orderBy: { sort_order: 'asc' },
      },
    },
    orderBy: { updated_at: 'desc' },
  });

  const enriched = sessions.map((s) => {
    const npcAndPrimary = s.actors.filter((a) => a.kind !== 'user');
    const presentNames = npcAndPrimary
      .filter((a) => a.status === 'present' || a.status === 'phone')
      .map((a) => a.display_name);
    return {
      ...s,
      cast_summary: {
        actor_count: npcAndPrimary.length,
        present_actor_names: presentNames,
        primary_avatar_url: s.character.avatar_url,
      },
    };
  });

  return Response.json(enriched);
}

export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as {
    characterId?: string;
    seedNpcs?: SeedNpcInput[];
    userActor?: { displayName?: string; persona?: string; gender?: string };
    location?: string;
    time?: string;
  } | null;

  if (!body?.characterId) {
    return Response.json({ error: 'characterId required' }, { status: 400 });
  }

  const character = await prisma.character.findUnique({ where: { id: body.characterId } });
  if (!character) return Response.json({ error: 'character not found' }, { status: 404 });

  const mode = getMultiActorMode();
  const enableMulti = mode === 'new' || mode === 'all';

  const result = await prisma.$transaction(async (tx) => {
    const created = await tx.chatSession.create({
      data: {
        character_id: character.id,
        title: character.name,
        multi_actor_enabled: enableMulti,
        current_state: `Location: ${body.location || 'unspecified'} | Time: ${body.time || 'evening'} | Actors: ${character.name}, User`,
      },
    });

    await ensureSessionActors(created.id, tx, body.userActor);

    const seedNpcs = Array.isArray(body.seedNpcs) ? body.seedNpcs : [];
    for (const npc of seedNpcs) {
      if (!npc?.displayName?.trim()) continue;
      await createNpcActor(
        created.id,
        { ...npc, presenceSource: 'seed', status: npc.status ?? 'offscreen' },
        tx,
        1
      );
    }

    const rosterRows = await tx.sessionActor.findMany({
      where: { session_id: created.id },
      orderBy: { sort_order: 'asc' },
    });
    const roster = rosterRows.map((a) => ({
      ...a,
      kind: a.kind as 'user' | 'primary' | 'npc',
      tier: a.tier as 'primary' | 'major' | 'recurring' | 'background' | 'crowd',
      status: a.status as 'known' | 'nearby' | 'present' | 'phone' | 'offscreen' | 'left' | 'dormant' | 'inactive',
      presence_source: a.presence_source as 'seed' | 'user' | 'model' | 'manual' | 'backfill',
      aliases: Array.isArray(a.aliases) ? (a.aliases as string[]) : [],
    }));

    // Normalize greeting to `[PrimaryName]\n...` when multi-actor mode is on
    const rawGreeting = character.greeting.trim();
    const alreadyLabeled = /^\s*\[[^\[\]\r\n]+\]/.test(rawGreeting);
    const greetingContent =
      enableMulti && !alreadyLabeled ? `[${character.name}]\n${rawGreeting}` : rawGreeting;

    const greetingMsg = await tx.chatMessage.create({
      data: {
        chat_session_id: created.id,
        seq: 1,
        sender: 'assistant',
        content: greetingContent,
        parser_version: PARSER_VERSION,
      },
    });

    const parsedGreeting = parseSpeakerBlocks(greetingContent, roster);
    if (parsedGreeting.blocks.length > 0) {
      await tx.messageBlock.createMany({
        data: parsedGreeting.blocks.map((b) => ({
          message_id: greetingMsg.id,
          actor_id: b.actorId,
          ordinal: b.ordinal,
          kind: b.kind,
          raw_label: b.rawLabel,
          content: b.content,
          diagnostics: b.diagnostics as object,
        })),
      });
    }

    const scene = createInitialSceneState({
      location: body.location ?? 'unspecified',
      time: body.time ?? 'evening',
      actors: roster,
      lastSeq: 1,
    });

    const updatedSession = await tx.chatSession.update({
      where: { id: created.id },
      data: {
        scene_state: scene as unknown as Prisma.InputJsonValue,
        scene_version: 1,
        scene_last_seq: 1,
        current_state: sceneStateToLegacyString(scene, roster),
      },
    });

    return { session: updatedSession, actors: roster, scene, greetingMessage: greetingMsg };
  });

  // Preserve backward compatibility by keeping top-level session fields plus new nested keys.
  return Response.json(
    {
      ...result.session,
      actors: result.actors,
      scene: result.scene,
      messages: [result.greetingMessage],
    },
    { status: 201 }
  );
}
