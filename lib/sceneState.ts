import type { ActorKind, RosterActor, SceneStateV1 } from './chat/types';

// Structured scene state helpers (P0 fixes legacy parseState regex bug; P1 expands delta updates).

export interface LegacySceneState {
  location: string;
  time: string;
  actors: string;
}

/**
 * Correctly parse legacy pipe-delimited state strings like:
 * "Location: living room | Time: evening | Actors: Vanessa, Zack"
 * Fixes the old greedy `Location:\s*(.+)` bug that swallowed Time and Actors.
 */
export function parseLegacyState(raw: string | null | undefined): LegacySceneState {
  const empty: LegacySceneState = {
    location: 'unspecified',
    time: 'unspecified',
    actors: 'unspecified',
  };
  if (!raw || !raw.trim()) return empty;

  const out: LegacySceneState = { ...empty };
  for (const segment of raw.split('|')) {
    const idx = segment.indexOf(':');
    if (idx === -1) continue;
    const key = segment.slice(0, idx).trim().toLowerCase();
    const val = segment.slice(idx + 1).trim();
    if (!val) continue;
    if (key === 'location') out.location = val;
    else if (key === 'time') out.time = val;
    else if (key === 'actors') out.actors = val;
  }
  return out;
}

export function formatLegacyState(state: LegacySceneState): string {
  const loc = (state.location || 'unspecified').replace(/\|/g, '/').trim() || 'unspecified';
  const time = (state.time || 'unspecified').replace(/\|/g, '/').trim() || 'unspecified';
  const actors = (state.actors || 'unspecified').replace(/\|/g, '/').trim() || 'unspecified';
  return `Location: ${loc} | Time: ${time} | Actors: ${actors}`;
}

export function sceneStateToLegacyString(
  scene: SceneStateV1,
  actors: Array<Pick<RosterActor, 'id' | 'display_name' | 'status' | 'kind'>>
): string {
  const actorMap = new Map(actors.map((a) => [a.id, a]));
  const presentNames = scene.present_actor_ids
    .map((id) => actorMap.get(id)?.display_name)
    .filter((n): n is string => Boolean(n));
  const fallbackNames =
    presentNames.length > 0
      ? presentNames
      : actors
          .filter((a) => a.status === 'present' || a.kind === 'user' || a.kind === 'primary')
          .map((a) => a.display_name);
  return formatLegacyState({
    location: scene.location,
    time: scene.time,
    actors: fallbackNames.length > 0 ? fallbackNames.join(', ') : 'unspecified',
  });
}

export function createInitialSceneState(args: {
  location?: string;
  time?: string;
  actors?: Array<Pick<RosterActor, 'id' | 'status' | 'kind'>>;
  lastSeq?: number;
}): SceneStateV1 {
  const roster = args.actors ?? [];
  const presentIds = roster
    .filter((a) => a.status === 'present' || a.status === 'phone')
    .map((a) => a.id);
  const offscreenIds = roster
    .filter((a) => a.status === 'offscreen' || a.status === 'nearby')
    .map((a) => a.id);
  return {
    version: 1,
    location: (args.location ?? 'unspecified').trim() || 'unspecified',
    time: (args.time ?? 'evening').trim() || 'evening',
    present_actor_ids: presentIds,
    offscreen_actor_ids: offscreenIds,
    positions: {},
    clothing: {},
    props: [],
    contact: null,
    tension: null,
    open_threads: [],
    phone_call: null,
    last_speaker_actor_ids: [],
    last_seq: args.lastSeq ?? 0,
  };
}

export function parseSceneStateJson(
  raw: unknown,
  fallbackLegacy: string | null,
  actors: Array<Pick<RosterActor, 'id' | 'display_name' | 'status' | 'kind'>>
): SceneStateV1 {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Partial<SceneStateV1>;
    if (obj.version === 1) {
      return {
        version: 1,
        location: typeof obj.location === 'string' && obj.location.trim() ? obj.location.trim() : 'unspecified',
        time: typeof obj.time === 'string' && obj.time.trim() ? obj.time.trim() : 'unspecified',
        present_actor_ids: Array.isArray(obj.present_actor_ids)
          ? obj.present_actor_ids.filter((x): x is string => typeof x === 'string')
          : [],
        offscreen_actor_ids: Array.isArray(obj.offscreen_actor_ids)
          ? obj.offscreen_actor_ids.filter((x): x is string => typeof x === 'string')
          : [],
        positions:
          obj.positions && typeof obj.positions === 'object' && !Array.isArray(obj.positions)
            ? (obj.positions as Record<string, string>)
            : {},
        clothing:
          obj.clothing && typeof obj.clothing === 'object' && !Array.isArray(obj.clothing)
            ? (obj.clothing as Record<string, string>)
            : {},
        props: Array.isArray(obj.props)
          ? obj.props.filter((x): x is string => typeof x === 'string').slice(0, 12)
          : [],
        contact: typeof obj.contact === 'string' ? obj.contact : null,
        tension: typeof obj.tension === 'string' ? obj.tension : null,
        open_threads: Array.isArray(obj.open_threads)
          ? obj.open_threads.filter((x): x is string => typeof x === 'string').slice(0, 10)
          : [],
        phone_call:
          obj.phone_call && typeof obj.phone_call === 'object'
            ? (obj.phone_call as SceneStateV1['phone_call'])
            : null,
        last_speaker_actor_ids: Array.isArray(obj.last_speaker_actor_ids)
          ? obj.last_speaker_actor_ids.filter((x): x is string => typeof x === 'string')
          : [],
        last_seq: typeof obj.last_seq === 'number' ? obj.last_seq : 0,
      };
    }
  }
  const legacy = parseLegacyState(fallbackLegacy);
  return createInitialSceneState({
    location: legacy.location,
    time: legacy.time,
    actors,
    lastSeq: 0,
  });
}

export interface SceneDeltaProposal {
  location?: string | null;
  time?: string | null;
  present_actor_ids?: string[];
  offscreen_actor_ids?: string[];
  positions?: Record<string, string>;
  clothing?: Record<string, string>;
  props?: string[];
  contact?: string | null;
  tension?: string | null;
  open_threads?: string[];
  phone_call?: SceneStateV1['phone_call'];
}

function clampText(val: unknown, maxLen: number): string | undefined {
  if (typeof val !== 'string') return undefined;
  const t = val.replace(/\s+/g, ' ').trim();
  if (!t) return undefined;
  return t.slice(0, maxLen);
}

/**
 * Validate and apply a proposed scene-state delta against the current roster.
 * Rejects unknown actor IDs, oversized strings, and contradictory present/offscreen IDs.
 */
export function applyValidatedSceneDelta(args: {
  current: SceneStateV1;
  delta: SceneDeltaProposal;
  roster: Array<Pick<RosterActor, 'id' | 'kind' | 'status'>>;
  lastSeq: number;
  lastSpeakerActorIds?: string[];
}): { next: SceneStateV1; rejectedActorIds: string[] } {
  const validIds = new Set(args.roster.map((a) => a.id));
  const actorKindById = new Map<string, ActorKind>(args.roster.map((a) => [a.id, a.kind]));
  const rejectedActorIds: string[] = [];

  const filterIds = (ids: unknown): string[] | undefined => {
    if (!Array.isArray(ids)) return undefined;
    const out: string[] = [];
    for (const rawId of ids) {
      if (typeof rawId !== 'string') continue;
      if (!validIds.has(rawId)) {
        rejectedActorIds.push(rawId);
        continue;
      }
      if (!out.includes(rawId)) out.push(rawId);
    }
    return out;
  };

  const sanitizeActorTextMap = (
    base: Record<string, string>,
    patch: unknown,
    maxLen: number
  ): Record<string, string> => {
    const out = { ...base };
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return out;
    for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
      if (!validIds.has(k)) {
        rejectedActorIds.push(k);
        continue;
      }
      if (v === null) {
        delete out[k];
        continue;
      }
      const txt = clampText(v, maxLen);
      if (txt) out[k] = txt;
    }
    return out;
  };

  const nextPresent = filterIds(args.delta.present_actor_ids) ?? [...args.current.present_actor_ids];
  // Never let an LLM drop the user or primary actor out of present silently if invalid
  for (const a of args.roster) {
    if ((a.kind === 'user' || a.kind === 'primary') && !nextPresent.includes(a.id) && !args.delta.offscreen_actor_ids?.includes(a.id)) {
      nextPresent.push(a.id);
    }
  }
  const presentSet = new Set(nextPresent);
  const proposedOffscreen = filterIds(args.delta.offscreen_actor_ids) ?? args.current.offscreen_actor_ids;
  const nextOffscreen = proposedOffscreen.filter((id) => !presentSet.has(id) && actorKindById.get(id) !== 'user');

  let phoneCall = args.current.phone_call;
  if (args.delta.phone_call === null) {
    phoneCall = null;
  } else if (args.delta.phone_call && typeof args.delta.phone_call === 'object') {
    const pc = args.delta.phone_call;
    const pcActorId = pc.actor_id && validIds.has(pc.actor_id) ? pc.actor_id : null;
    if (pc.actor_id && !pcActorId) rejectedActorIds.push(pc.actor_id);
    const variant =
      pc.variant === 'hiding' || pc.variant === 'calm' || pc.variant === 'angry' || pc.variant === 'sad'
        ? pc.variant
        : 'neutral';
    const status =
      pc.status === 'ringing' || pc.status === 'active' || pc.status === 'ended' ? pc.status : 'active';
    phoneCall = {
      actor_id: pcActorId,
      actor_name: clampText(pc.actor_name, 60) ?? 'Caller',
      variant,
      status,
    };
  }

  const next: SceneStateV1 = {
    version: 1,
    location: clampText(args.delta.location, 100) ?? args.current.location,
    time: clampText(args.delta.time, 60) ?? args.current.time,
    present_actor_ids: nextPresent,
    offscreen_actor_ids: nextOffscreen,
    positions: sanitizeActorTextMap(args.current.positions, args.delta.positions, 140),
    clothing: sanitizeActorTextMap(args.current.clothing, args.delta.clothing, 120),
    props: Array.isArray(args.delta.props)
      ? args.delta.props
          .map((p) => clampText(p, 80))
          .filter((p): p is string => Boolean(p))
          .slice(0, 12)
      : args.current.props,
    contact: args.delta.contact === null ? null : clampText(args.delta.contact, 160) ?? args.current.contact,
    tension: args.delta.tension === null ? null : clampText(args.delta.tension, 120) ?? args.current.tension,
    open_threads: Array.isArray(args.delta.open_threads)
      ? args.delta.open_threads
          .map((t) => clampText(t, 120))
          .filter((t): t is string => Boolean(t))
          .slice(0, 10)
      : args.current.open_threads,
    phone_call: phoneCall,
    last_speaker_actor_ids: args.lastSpeakerActorIds
      ? args.lastSpeakerActorIds.filter((id) => validIds.has(id))
      : args.current.last_speaker_actor_ids,
    last_seq: Math.max(args.current.last_seq, args.lastSeq),
  };

  return { next, rejectedActorIds };
}
