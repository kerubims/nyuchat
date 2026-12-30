import { parseSpeakerBlocks } from './speakerParser';
import type { RosterActor, SceneStateV1, SummaryJsonV1 } from './types';

/** Pure helper: remap actor IDs inside a SceneStateV1 when branching a session. */
export function remapSceneActorIds(
  scene: SceneStateV1 | null | undefined,
  actorIdMap: Map<string, string>
): SceneStateV1 | null {
  if (!scene || scene.version !== 1) return null;
  const remapId = (id: string) => actorIdMap.get(id) ?? id;
  const remapMap = (rec: Record<string, string>) => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(rec ?? {})) {
      out[remapId(k)] = v;
    }
    return out;
  };
  return {
    ...scene,
    present_actor_ids: (scene.present_actor_ids ?? []).map(remapId),
    offscreen_actor_ids: (scene.offscreen_actor_ids ?? []).map(remapId),
    last_speaker_actor_ids: (scene.last_speaker_actor_ids ?? []).map(remapId),
    positions: remapMap(scene.positions),
    clothing: remapMap(scene.clothing),
    phone_call: scene.phone_call
      ? {
          ...scene.phone_call,
          actor_id: scene.phone_call.actor_id ? remapId(scene.phone_call.actor_id) : null,
        }
      : null,
  };
}

/** Pure helper: remap actor IDs inside SummaryJsonV1 when keys are actor IDs. */
export function remapSummaryActorIds(
  summary: SummaryJsonV1 | null | undefined,
  actorIdMap: Map<string, string>
): SummaryJsonV1 | null {
  if (!summary || summary.version !== 1) return null;
  const actors: SummaryJsonV1['actors'] = {};
  for (const [k, v] of Object.entries(summary.actors ?? {})) {
    actors[actorIdMap.get(k) ?? k] = v;
  }
  return { ...summary, actors };
}

const MSGS_PER_CHAPTER = 16;

export interface ChapterDTO {
  id: string;
  title: string;
  content: string;
  messageCount: number;
}

/** Pure helper: group ordered messages + parsed blocks into speaker-attributed chapters. */
export function buildChaptersFromMessages(args: {
  primaryName: string;
  greeting: string;
  roster: RosterActor[];
  messages: Array<{
    id: string;
    sender: string;
    content: string;
    blocks?: Array<{
      kind: string;
      raw_label: string | null;
      actor_id: string | null;
      content: string;
    }>;
  }>;
}): ChapterDTO[] {
  const actorMap = new Map(args.roster.map((a) => [a.id, a.display_name]));
  const userName = args.roster.find((a) => a.kind === 'user')?.display_name ?? 'User';

  const formatMsg = (m: (typeof args.messages)[number]): string => {
    if (m.sender === 'user') return `${userName}: ${m.content}`;
    if (m.blocks && m.blocks.length > 0) {
      return m.blocks
        .map((b) => {
          if (b.kind === 'narration') return b.content;
          const name = (b.actor_id && actorMap.get(b.actor_id)) || b.raw_label || args.primaryName;
          return `${name}: ${b.content}`;
        })
        .join('\n');
    }
    const parsed = parseSpeakerBlocks(m.content, args.roster);
    return parsed.blocks
      .map((b) => (b.kind === 'narration' ? b.content : `${b.displayName || args.primaryName}: ${b.content}`))
      .join('\n');
  };

  const chapters: ChapterDTO[] = [];
  if (args.messages.length === 0) {
    return [
      {
        id: 'c-0',
        title: 'Prologue',
        content: args.greeting || 'Story started.',
        messageCount: 0,
      },
    ];
  }

  chapters.push({
    id: 'c-0',
    title: 'Prologue & Opening',
    content: formatMsg(args.messages[0]),
    messageCount: 1,
  });

  const rest = args.messages.slice(1);
  for (let i = 0; i < rest.length; i += MSGS_PER_CHAPTER) {
    const chunk = rest.slice(i, i + MSGS_PER_CHAPTER);
    const chNum = Math.floor(i / MSGS_PER_CHAPTER) + 1;
    const speakers = Array.from(
      new Set(
        chunk.flatMap((m) => {
          if (m.sender === 'user') return [];
          if (m.blocks && m.blocks.length > 0) {
            return m.blocks
              .filter((b) => b.kind !== 'narration')
              .map((b) => (b.actor_id && actorMap.get(b.actor_id)) || b.raw_label || args.primaryName);
          }
          return [args.primaryName];
        })
      )
    );
    const suffix = speakers.length > 0 ? ` — ${speakers.slice(0, 3).join(', ')}` : '';
    chapters.push({
      id: `c-${chNum}`,
      title: `Chapter ${chNum}${suffix}`,
      content: chunk.map(formatMsg).join('\n\n'),
      messageCount: chunk.length,
    });
  }

  return chapters;
}
