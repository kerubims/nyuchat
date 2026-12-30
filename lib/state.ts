import type { Prisma } from '@prisma/client';
import { prisma } from './db';
import { callUtilityModel, callUtilityJson } from './provider';
import {
  applyValidatedSceneDelta,
  formatLegacyState,
  parseSceneStateJson,
  sceneStateToLegacyString,
  type SceneDeltaProposal,
} from './sceneState';
import { getSessionRoster } from './actors';
import type { RosterActor, SceneStateV1 } from './chat/types';

// Scene state tracker & title generator.
// Supports both legacy pipe-delimited state and structured SceneStateV1 with optimistic concurrency.

/** Legacy string-only scene update (kept for MULTI_ACTOR_MODE=off/shadow sessions). */
export async function updateSceneState(
  sessionId: string,
  prev: string | null,
  userInput: string,
  assistantReply: string
): Promise<void> {
  const prompt = `Given the scene state and the latest roleplay exchange, output ONLY JSON:
{"location":"<concise place>","time":"<time of day/period>","actors":"<comma-separated names present>"}
Rules: keep each field max 6 words. Update location/time ONLY when the story moved (new place, time skip); otherwise keep the previous value. Actors = characters actually present in the latest exchange.

CURRENT STATE:
${prev ?? 'Location: unspecified | Time: unspecified | Actors: unspecified'}

LATEST EXCHANGE:
User: ${userInput.slice(0, 400)}
Character: ${assistantReply.slice(0, 300)}`;

  const parsed = await callUtilityJson<{ location?: string; time?: string; actors?: string }>(prompt);
  if (!parsed) return;
  const merged = formatLegacyState({
    location: parsed.location || 'unspecified',
    time: parsed.time || 'unspecified',
    actors: parsed.actors || 'unspecified',
  });
  await prisma.chatSession.update({
    where: { id: sessionId },
    data: { current_state: merged },
  });
}

/**
 * Structured SceneStateV1 delta update with roster validation & scene_version optimistic concurrency.
 * Deterministic updates (last speakers & actor presence) are applied during message save;
 * this utility pass refines location, time, positions, clothing, props, contact, tension,
 * open_threads, and phone_call.
 */
export async function updateStructuredSceneState(args: {
  sessionId: string;
  lastSeq: number;
  lastSpeakerActorIds: string[];
  userInput: string;
  assistantReply: string;
  roster?: RosterActor[];
}): Promise<SceneStateV1 | null> {
  const session = await prisma.chatSession.findUnique({ where: { id: args.sessionId } });
  if (!session) return null;

  const roster = args.roster ?? (await getSessionRoster(args.sessionId));
  const current = parseSceneStateJson(session.scene_state, session.current_state, roster);
  const startVersion = session.scene_version;

  const rosterList = roster
    .map((a) => `- ${a.id}: ${a.display_name} (${a.kind}, status=${a.status}${a.role_label ? `, role=${a.role_label}` : ''})`)
    .join('\n');

  const prompt = `Update the JSON scene state from the latest roleplay turn. Return ONLY valid JSON with keys you want to update:
{"location":"...","time":"...","present_actor_ids":["..."],"offscreen_actor_ids":["..."],"positions":{"actor_id":"short position"},"clothing":{"actor_id":"short detail"},"props":["short item"],"contact":"short physical contact or null","tension":"short tension or null","open_threads":["short thread"],"phone_call":null}
Rules:
- Use ONLY actor IDs from ROSTER below. Never invent IDs.
- Keep present actors present unless they clearly exited.
- Update location/time ONLY when the story moved.
- phone_call is null or {"actor_id":"id-or-null","actor_name":"name","variant":"hiding|calm|angry|sad|neutral","status":"ringing|active|ended"}.

ROSTER:
${rosterList}

CURRENT SCENE STATE:
${JSON.stringify(current)}

LATEST EXCHANGE:
User: ${args.userInput.slice(0, 400)}
Reply: ${args.assistantReply.slice(0, 450)}`;

  const delta = await callUtilityJson<SceneDeltaProposal>(prompt, { maxTokens: 550 });
  if (!delta) return null;

  const { next, rejectedActorIds } = applyValidatedSceneDelta({
    current,
    delta,
    roster,
    lastSeq: args.lastSeq,
    lastSpeakerActorIds: args.lastSpeakerActorIds,
  });

  if (rejectedActorIds.length > 0) {
    console.warn('[sceneState] rejected unknown actor IDs:', rejectedActorIds);
  }

  // Optimistic concurrency: never overwrite if a newer turn already updated scene_version.
  const updated = await prisma.chatSession.updateMany({
    where: { id: args.sessionId, scene_version: startVersion },
    data: {
      scene_state: next as unknown as Prisma.InputJsonValue,
      scene_version: startVersion + 1,
      scene_last_seq: Math.max(session.scene_last_seq, next.last_seq),
      current_state: sceneStateToLegacyString(next, roster),
    },
  });

  if (updated.count === 0) {
    return null; // stale delta ignored safely
  }
  return next;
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
  const m = txt.match(/"([^"]{3,60})"/);
  const title = (m ? m[1] : txt.trim().split('\n')[0]).replace(/[".;]/g, '').trim();
  return title ? title.slice(0, 60) : null;
}
