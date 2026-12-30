export interface SceneState {
  version: 1;
  location: string;
  time: string;
  presentActorIds: string[];
  nearbyActorIds: string[];
  offscreenActorIds: string[];
  positions: Record<string, string>;
  clothing: Record<string, string>;
  props: string[];
  contact: string;
  tension: string;
  openThreads: string[];
  phoneCall: null | {
    actorId: string;
    variant: 'hiding' | 'calm' | 'angry' | 'sad' | 'unknown';
  };
  lastSpeakerActorIds: string[];
  lastSeq: number;
}

export function emptySceneState(lastSeq = 0): SceneState {
  return {
    version: 1,
    location: 'unspecified',
    time: 'unspecified',
    presentActorIds: [],
    nearbyActorIds: [],
    offscreenActorIds: [],
    positions: {},
    clothing: {},
    props: [],
    contact: '',
    tension: '',
    openThreads: [],
    phoneCall: null,
    lastSpeakerActorIds: [],
    lastSeq,
  };
}

export function parseLegacySceneState(
  raw: string | null | undefined,
  presentActorIds: string[] = [],
  lastSeq = 0
): SceneState {
  const state = emptySceneState(lastSeq);
  state.presentActorIds = [...presentActorIds];
  if (!raw) return state;

  for (const part of raw.split('|')) {
    const match = part.trim().match(/^([^:]+):\s*(.*)$/);
    if (!match) continue;
    const key = match[1].trim().toLowerCase();
    const value = match[2].trim();
    if (key === 'location' && value) state.location = value;
    if (key === 'time' && value) state.time = value;
  }

  return state;
}

export function formatLegacySceneState(
  state: Pick<SceneState, 'location' | 'time'>,
  actorNames: string[]
): string {
  return `Location: ${state.location || 'unspecified'} | Time: ${state.time || 'unspecified'} | Actors: ${actorNames.join(', ') || 'unspecified'}`;
}

export function normalizeSceneState(value: unknown, lastSeq = 0): SceneState {
  const fallback = emptySceneState(lastSeq);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fallback;
  const input = value as Partial<SceneState>;
  const stringArray = (candidate: unknown): string[] =>
    Array.isArray(candidate) ? candidate.filter((item): item is string => typeof item === 'string') : [];
  const stringRecord = (candidate: unknown): Record<string, string> => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return {};
    return Object.fromEntries(
      Object.entries(candidate).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    );
  };

  return {
    version: 1,
    location: typeof input.location === 'string' ? input.location : fallback.location,
    time: typeof input.time === 'string' ? input.time : fallback.time,
    presentActorIds: stringArray(input.presentActorIds),
    nearbyActorIds: stringArray(input.nearbyActorIds),
    offscreenActorIds: stringArray(input.offscreenActorIds),
    positions: stringRecord(input.positions),
    clothing: stringRecord(input.clothing),
    props: stringArray(input.props),
    contact: typeof input.contact === 'string' ? input.contact : '',
    tension: typeof input.tension === 'string' ? input.tension : '',
    openThreads: stringArray(input.openThreads),
    phoneCall:
      input.phoneCall && typeof input.phoneCall === 'object' && typeof input.phoneCall.actorId === 'string'
        ? {
            actorId: input.phoneCall.actorId,
            variant: ['hiding', 'calm', 'angry', 'sad'].includes(input.phoneCall.variant)
              ? input.phoneCall.variant
              : 'unknown',
          }
        : null,
    lastSpeakerActorIds: stringArray(input.lastSpeakerActorIds),
    lastSeq: typeof input.lastSeq === 'number' ? input.lastSeq : lastSeq,
  };
}
