import type { Prisma } from '@prisma/client';

import { prisma } from './db';
import { callUtilityJson, callUtilityModel } from './memory';
import { formatLegacySceneState, normalizeSceneState, parseLegacySceneState } from './sceneState';

// Scene tracker: validated structured delta + legacy dual-write.

export async function updateSceneState(
  sessionId: string,
  prev: string | null,
  userInput: string,
  assistantReply: string
): Promise<void> {
  const session = await prisma.chatSession.findUnique({
    where: { id: sessionId },
    include: { actors: { orderBy: [{ sort_order: 'asc' }, { created_at: 'asc' }] } },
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
  const roster = session.actors
    .map((actor) => `${actor.id} = ${actor.display_name} (${actor.kind}, ${actor.status})`)
    .join('\n');
  const prompt = `Propose a scene-state delta as JSON only:
{"location":"place","time":"period","present_actor_ids":["id"],"nearby_actor_ids":["id"],"offscreen_actor_ids":["id"],"positions":{"actor-id":"position"},"clothing":{"actor-id":"clothing"},"props":["object"],"contact":"physical contact","tension":"risk/tension","open_threads":["thread"],"phone_call":{"actor_id":"id","variant":"hiding|calm|angry|sad|unknown"}|null}
Use only roster IDs. Keep values concise. Preserve unchanged facts. Present means physically in the scene; phone means speaking by phone; nearby can enter soon; offscreen/dormant cannot speak. Do not invent actors.

ROSTER:
${roster}

CURRENT:
${JSON.stringify(currentScene)}

LATEST EXCHANGE:
User: ${userInput.slice(0, 600)}
Assistant: ${assistantReply.slice(0, 600)}`;
  const parsed = await callUtilityJson<Record<string, unknown>>(prompt);
  if (!parsed) return;
  const validIds = new Set(session.actors.map((actor) => actor.id));
  const idArray = (value: unknown) =>
    Array.isArray(value)
      ? [...new Set(value.filter((id): id is string => typeof id === 'string' && validIds.has(id)))]
      : null;
  const stringArray = (value: unknown) =>
    Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string').map((item) => item.slice(0, 120)).slice(0, 12)
      : null;
  const record = (value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    return Object.fromEntries(
      Object.entries(value)
        .filter(([id, item]) => validIds.has(id) && typeof item === 'string')
        .map(([id, item]) => [id, (item as string).slice(0, 160)])
    );
  };
  const clean = (value: unknown, fallback: string, max = 100) =>
    typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : fallback;
  const nextScene = { ...currentScene };
  nextScene.location = clean(parsed.location, currentScene.location);
  nextScene.time = clean(parsed.time, currentScene.time);
  nextScene.presentActorIds = idArray(parsed.present_actor_ids) ?? currentScene.presentActorIds;
  nextScene.nearbyActorIds = idArray(parsed.nearby_actor_ids) ?? currentScene.nearbyActorIds;
  nextScene.offscreenActorIds = idArray(parsed.offscreen_actor_ids) ?? currentScene.offscreenActorIds;
  nextScene.positions = record(parsed.positions) ?? currentScene.positions;
  nextScene.clothing = record(parsed.clothing) ?? currentScene.clothing;
  nextScene.props = stringArray(parsed.props) ?? currentScene.props;
  nextScene.contact = clean(parsed.contact, currentScene.contact, 180);
  nextScene.tension = clean(parsed.tension, currentScene.tension, 180);
  nextScene.openThreads = stringArray(parsed.open_threads) ?? currentScene.openThreads;
  if (parsed.phone_call === null) nextScene.phoneCall = null;
  else if (parsed.phone_call && typeof parsed.phone_call === 'object') {
    const call = parsed.phone_call as { actor_id?: unknown; variant?: unknown };
    if (typeof call.actor_id === 'string' && validIds.has(call.actor_id)) {
      nextScene.phoneCall = {
        actorId: call.actor_id,
        variant: ['hiding', 'calm', 'angry', 'sad'].includes(String(call.variant))
          ? (call.variant as 'hiding' | 'calm' | 'angry' | 'sad')
          : 'unknown',
      };
    }
  }
  // Deterministic speaker presence wins over extractor omissions.
  for (const actorId of currentScene.lastSpeakerActorIds) {
    if (!nextScene.presentActorIds.includes(actorId) && nextScene.phoneCall?.actorId !== actorId) {
      nextScene.presentActorIds.push(actorId);
    }
  }
  nextScene.nearbyActorIds = nextScene.nearbyActorIds.filter((id) => !nextScene.presentActorIds.includes(id));
  nextScene.offscreenActorIds = nextScene.offscreenActorIds.filter(
    (id) => !nextScene.presentActorIds.includes(id) && !nextScene.nearbyActorIds.includes(id)
  );
  const presentNames = session.actors
    .filter((actor) => nextScene.presentActorIds.includes(actor.id))
    .map((actor) => actor.display_name);

  await prisma.$transaction(async (tx) => {
    const updated = await tx.chatSession.updateMany({
      where: { id: sessionId, scene_version: capturedVersion, scene_last_seq: capturedSeq },
      data: {
        scene_state: nextScene as unknown as Prisma.InputJsonValue,
        scene_version: { increment: 1 },
        current_state: formatLegacySceneState(nextScene, presentNames),
      },
    });
    if (!updated.count) return;
    for (const actor of session.actors) {
      if (actor.kind === 'user') continue;
      const status = nextScene.phoneCall?.actorId === actor.id
        ? 'phone'
        : nextScene.presentActorIds.includes(actor.id)
          ? 'present'
          : nextScene.nearbyActorIds.includes(actor.id)
            ? 'nearby'
            : nextScene.offscreenActorIds.includes(actor.id)
              ? 'offscreen'
              : actor.status;
      if (status !== actor.status && actor.presence_source !== 'manual') {
        await tx.sessionActor.update({
          where: { id: actor.id },
          data: { status, presence_source: 'scene-delta', last_seen_seq: capturedSeq },
        });
        await tx.sessionActorEvent.create({
          data: {
            session_id: sessionId,
            actor_id: actor.id,
            event_type: `presence:${status}`,
            effective_seq: capturedSeq,
            payload: { from: actor.status, to: status },
            source: 'scene-delta',
          },
        });
      }
    }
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
