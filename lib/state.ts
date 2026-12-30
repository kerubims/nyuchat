import type { Prisma } from '@prisma/client';

import { prisma } from './db';
import { callUtilityJson, callUtilityModel } from './memory';
import { formatLegacySceneState, normalizeSceneState, parseLegacySceneState } from './sceneState';

// Scene tracker. P0 dual-writes structured scene_state and the legacy
// current_state string. Actor presence is only changed for known roster names;
// dynamic NPC registration lands in P1.

export async function updateSceneState(
  sessionId: string,
  prev: string | null,
  userInput: string,
  assistantReply: string
): Promise<void> {
  const session = await prisma.chatSession.findUnique({
    where: { id: sessionId },
    include: {
      actors: {
        orderBy: [{ sort_order: 'asc' }, { created_at: 'asc' }],
        select: { id: true, display_name: true, aliases: true, status: true },
      },
    },
  });
  if (!session) return;

  const capturedVersion = session.scene_version;
  const capturedSeq = session.scene_last_seq;
  const currentScene = session.scene_state
    ? normalizeSceneState(session.scene_state, capturedSeq)
    : parseLegacySceneState(
        prev ?? session.current_state,
        session.actors.filter((actor) => actor.status === 'present').map((actor) => actor.id),
        capturedSeq
      );

  const prompt = `Given the scene state and the latest roleplay exchange, output ONLY JSON:
{"location":"<concise place>","time":"<time of day/period>","actors":"<comma-separated names present>"}
Rules: keep each field max 6 words. Update location/time ONLY when the story moved (new place, time skip); otherwise keep the previous value. Actors = characters actually present in the latest exchange. Use only these known names when possible: ${session.actors.map((actor) => actor.display_name).join(', ') || 'unspecified'}.

CURRENT STATE:
Location: ${currentScene.location} | Time: ${currentScene.time} | Actors: ${session.actors.filter((actor) => actor.status === 'present').map((actor) => actor.display_name).join(', ') || 'unspecified'}

LATEST EXCHANGE:
User: ${userInput.slice(0, 400)}
Character: ${assistantReply.slice(0, 300)}`;

  const parsed = await callUtilityJson<{ location?: string; time?: string; actors?: string }>(prompt);
  if (!parsed) return;

  const cleanField = (value: unknown, fallback: string) =>
    typeof value === 'string' && value.trim() ? value.trim().slice(0, 80) : fallback;

  const nextScene = { ...currentScene };
  nextScene.location = cleanField(parsed.location, currentScene.location);
  nextScene.time = cleanField(parsed.time, currentScene.time);

  if (typeof parsed.actors === 'string' && parsed.actors.trim()) {
    const wanted = new Set(
      parsed.actors
        .split(',')
        .map((name) => name.trim().toLowerCase())
        .filter(Boolean)
    );
    const presentIds = session.actors
      .filter((actor) => {
        const aliases = Array.isArray(actor.aliases)
          ? actor.aliases.filter((alias): alias is string => typeof alias === 'string')
          : [];
        return [actor.display_name, ...aliases].some((name) => wanted.has(name.toLowerCase()));
      })
      .map((actor) => actor.id);
    if (presentIds.length) nextScene.presentActorIds = presentIds;
  }

  const presentNames = session.actors
    .filter((actor) => nextScene.presentActorIds.includes(actor.id))
    .map((actor) => actor.display_name);

  await prisma.chatSession.updateMany({
    where: {
      id: sessionId,
      scene_version: capturedVersion,
      scene_last_seq: capturedSeq,
    },
    data: {
      scene_state: nextScene as unknown as Prisma.InputJsonValue,
      scene_version: { increment: 1 },
      current_state: formatLegacySceneState(nextScene, presentNames),
    },
  });
}

/** Generate a short session title from the first exchange. Returns null on failure. */
export async function generateTitle(
  characterName: string,
  firstUserMsg: string,
  firstReply: string
): Promise<string | null> {
  const prompt = `Write a 3-6 word evocative title for this roleplay scene between ${characterName} and the user. No quotes, no period. Examples: "Summer Night Reunion", "Stormbound Confessions". Reply with the title only.

Opening exchange:
User: ${firstUserMsg.slice(0, 200)}
${characterName}: ${firstReply.slice(0, 200)}

Title:`;
  const txt = await callUtilityModel(prompt, 0.4, 30).catch(() => '');
  if (!txt) return null;
  const match = txt.match(/"([^"]{3,60})"/);
  const title = (match ? match[1] : txt.trim().split('\n')[0]).replace(/[".;]/g, '').trim();
  return title ? title.slice(0, 60) : null;
}
