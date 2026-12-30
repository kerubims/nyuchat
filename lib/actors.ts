import type { Prisma, PrismaClient, SessionActor as DbSessionActor } from '@prisma/client';
import { prisma } from './db';
import { makeActorKey, normalizeLabel } from './chat/speakerIdentity';
import {
  ActorKind,
  ActorStatus,
  ActorTier,
  getColorSeedForName,
  PresenceSource,
  RosterActor,
  SceneStateV1,
} from './chat/types';
import { parseSceneStateJson, sceneStateToLegacyString } from './sceneState';

type DbClient = PrismaClient | Prisma.TransactionClient;

const VALID_TIERS = new Set<ActorTier>(['primary', 'major', 'recurring', 'background', 'crowd']);
const VALID_STATUSES = new Set<ActorStatus>([
  'known',
  'nearby',
  'present',
  'phone',
  'offscreen',
  'left',
  'dormant',
  'inactive',
]);
const VALID_SOURCES = new Set<PresenceSource>(['seed', 'user', 'model', 'manual', 'backfill']);

export function toRosterActor(row: DbSessionActor): RosterActor {
  const tier = VALID_TIERS.has(row.tier as ActorTier) ? (row.tier as ActorTier) : 'background';
  const status = VALID_STATUSES.has(row.status as ActorStatus) ? (row.status as ActorStatus) : 'known';
  const presence_source = VALID_SOURCES.has(row.presence_source as PresenceSource)
    ? (row.presence_source as PresenceSource)
    : 'seed';
  const kind: ActorKind =
    row.kind === 'user' || row.kind === 'primary' || row.kind === 'npc' ? row.kind : 'npc';

  return {
    id: row.id,
    session_id: row.session_id,
    actor_key: row.actor_key,
    kind,
    tier,
    character_id: row.character_id,
    display_name: row.display_name,
    aliases: Array.isArray(row.aliases)
      ? row.aliases.filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
      : [],
    role_label: row.role_label,
    gender: row.gender,
    pronouns: row.pronouns,
    avatar_url: row.avatar_url,
    color_seed: row.color_seed,
    persona_snapshot: row.persona_snapshot,
    voice_notes: row.voice_notes,
    relationship: row.relationship,
    directives: row.directives,
    status,
    zone: row.zone,
    goal: row.goal,
    knowledge_notes: row.knowledge_notes,
    pinned: row.pinned,
    mention_count: row.mention_count,
    speech_count: row.speech_count,
    presence_source,
    confidence: row.confidence,
    sort_order: row.sort_order,
    first_seen_seq: row.first_seen_seq,
    last_seen_seq: row.last_seen_seq,
  };
}

export interface SeedNpcInput {
  displayName: string;
  aliases?: string[];
  roleLabel?: string;
  gender?: string;
  pronouns?: string;
  avatarUrl?: string;
  tier?: ActorTier;
  persona?: string;
  voiceNotes?: string;
  relationship?: string;
  directives?: string;
  status?: ActorStatus;
  zone?: string;
  goal?: string;
  knowledgeNotes?: string;
  pinned?: boolean;
  colorSeed?: string;
  presenceSource?: PresenceSource;
  confidence?: number;
}

export async function getSessionRoster(sessionId: string, db: DbClient = prisma): Promise<RosterActor[]> {
  const rows = await db.sessionActor.findMany({
    where: { session_id: sessionId },
    orderBy: [{ sort_order: 'asc' }, { created_at: 'asc' }],
  });
  return rows.map(toRosterActor);
}

/** Ensure user + primary actor snapshot rows exist for a session (idempotent). */
export async function ensureSessionActors(
  sessionId: string,
  db: DbClient = prisma,
  userOverride?: { displayName?: string; persona?: string; gender?: string }
): Promise<RosterActor[]> {
  const session = await db.chatSession.findUnique({
    where: { id: sessionId },
    include: { character: true },
  });
  if (!session) return [];

  const existing = await db.sessionActor.findMany({
    where: { session_id: sessionId },
    orderBy: { sort_order: 'asc' },
  });
  const hasUser = existing.some((a) => a.actor_key === 'user');
  const hasPrimary = existing.some((a) => a.actor_key === 'primary');

  if (!hasUser) {
    const profile = await db.userProfile.findFirst();
    const uName = userOverride?.displayName?.trim() || profile?.display_name || 'User';
    const uPersona = userOverride?.persona ?? profile?.persona ?? '';
    const uGender = userOverride?.gender ?? profile?.gender ?? null;
    await db.sessionActor.create({
      data: {
        session_id: sessionId,
        actor_key: 'user',
        kind: 'user',
        tier: 'primary',
        display_name: uName,
        aliases: uName !== 'User' ? ['User'] : [],
        role_label: 'user',
        gender: uGender,
        color_seed: getColorSeedForName(uName, 'user'),
        persona_snapshot: uPersona,
        status: 'present',
        presence_source: 'seed',
        sort_order: 0,
      },
    });
  }

  if (!hasPrimary) {
    await db.sessionActor.create({
      data: {
        session_id: sessionId,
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
        presence_source: 'seed',
        sort_order: 1,
      },
    });
  }

  return getSessionRoster(sessionId, db);
}

/** Find an existing NPC matching normalized display name, alias, or role+zone before spawning a new one. */
export function findMatchingNpc(
  roster: RosterActor[],
  candidate: { displayName: string; aliases?: string[]; roleLabel?: string; zone?: string }
): RosterActor | null {
  const normName = normalizeLabel(candidate.displayName);
  const candidateAliases = new Set((candidate.aliases ?? []).map((a) => normalizeLabel(a)).filter(Boolean));
  if (normName) candidateAliases.add(normName);

  for (const a of roster) {
    if (a.kind === 'user') continue;
    if (candidateAliases.has(normalizeLabel(a.display_name))) return a;
    if (a.aliases.some((al) => candidateAliases.has(normalizeLabel(al)))) return a;
  }

  // Fallback match by role + zone for unnamed functional NPCs (e.g. "security guard" at "entrance")
  if (candidate.roleLabel && candidate.zone) {
    const r = normalizeLabel(candidate.roleLabel);
    const z = normalizeLabel(candidate.zone);
    const match = roster.find(
      (a) =>
        a.kind === 'npc' &&
        a.status !== 'inactive' &&
        a.role_label &&
        a.zone &&
        normalizeLabel(a.role_label) === r &&
        normalizeLabel(a.zone) === z
    );
    if (match) return match;
  }

  return null;
}

export async function createNpcActor(
  sessionId: string,
  input: SeedNpcInput,
  db: DbClient = prisma,
  effectiveSeq = 0,
  sourceMessageId?: string
): Promise<{ actor: RosterActor; reused: boolean }> {
  const roster = await getSessionRoster(sessionId, db);
  const existing = findMatchingNpc(roster, input);
  if (existing) {
    return { actor: existing, reused: true };
  }

  const cleanName = input.displayName.trim();
  const actorKey = makeActorKey('npc', cleanName, roster.map((r) => r.actor_key));
  const tier: ActorTier = input.tier && VALID_TIERS.has(input.tier) && input.tier !== 'primary'
    ? input.tier
    : 'background';
  const status: ActorStatus = input.status && VALID_STATUSES.has(input.status) ? input.status : 'known';
  const sortOrder = roster.reduce((m, r) => Math.max(m, r.sort_order), 1) + 1;

  const created = await db.sessionActor.create({
    data: {
      session_id: sessionId,
      actor_key: actorKey,
      kind: 'npc',
      tier,
      display_name: cleanName,
      aliases: (input.aliases ?? []).map((a) => a.trim()).filter(Boolean),
      role_label: input.roleLabel?.trim() || null,
      gender: input.gender?.trim() || null,
      pronouns: input.pronouns?.trim() || null,
      avatar_url: input.avatarUrl?.trim() || null,
      color_seed: input.colorSeed?.trim() || getColorSeedForName(cleanName, 'npc'),
      persona_snapshot: input.persona?.trim() || '',
      voice_notes: input.voiceNotes?.trim() || '',
      relationship: input.relationship?.trim() || '',
      directives: input.directives?.trim() || '',
      status,
      zone: input.zone?.trim() || null,
      goal: input.goal?.trim() || '',
      knowledge_notes: input.knowledgeNotes?.trim() || '',
      pinned: Boolean(input.pinned),
      presence_source: input.presenceSource ?? 'seed',
      confidence: typeof input.confidence === 'number' ? input.confidence : 1,
      sort_order: sortOrder,
      first_seen_seq: effectiveSeq > 0 ? effectiveSeq : null,
      last_seen_seq: effectiveSeq > 0 ? effectiveSeq : null,
    },
  });

  await db.sessionActorEvent.create({
    data: {
      session_id: sessionId,
      actor_id: created.id,
      event_type: 'introduced',
      effective_seq: effectiveSeq,
      source_message_id: sourceMessageId ?? null,
      payload: { status, zone: input.zone ?? null, tier },
      source: input.presenceSource === 'manual' ? 'manual' : input.presenceSource === 'model' ? 'model' : input.presenceSource === 'user' ? 'user' : 'system',
    },
  });

  return { actor: toRosterActor(created), reused: false };
}

/** Detect actor IDs whose display name, alias, or role label is mentioned in text. */
export function detectMentionedActorIds(text: string, actors: RosterActor[]): string[] {
  if (!text || !text.trim()) return [];
  const lower = text.toLowerCase();
  const hits: string[] = [];

  for (const a of actors) {
    if (a.kind === 'user') continue;
    const terms = [a.display_name, ...a.aliases]
      .map((t) => t.trim())
      .filter((t) => t.length >= 2);
    if (a.role_label && a.role_label.trim().length >= 3) {
      terms.push(a.role_label.trim());
    }
    const matched = terms.some((term) => {
      const esc = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`\\b${esc}\\b`, 'i').test(lower);
    });
    if (matched) hits.push(a.id);
  }
  return hits;
}

export interface PromptCastSelection {
  primary: RosterActor | null;
  detailedNpcs: RosterActor[];
  nearbyOneLiners: RosterActor[];
  omittedCount: number;
}

/**
 * Bounded active-cast selector (plan §3.1.1 & §4.1).
 * Storage is unbounded; the prompt always gets:
 * - primary character
 * - up to `maxDetailed` (default 4) relevant NPC cards
 * - up to `maxOneLiners` (default 3) nearby/phone one-liners
 */
export function selectPromptCast(args: {
  roster: RosterActor[];
  scene: SceneStateV1;
  userInput: string;
  addressedActorIds?: string[];
  maxDetailed?: number;
  maxOneLiners?: number;
}): PromptCastSelection {
  const maxDetailed = args.maxDetailed ?? 4;
  const maxOneLiners = args.maxOneLiners ?? 3;
  const primary = args.roster.find((a) => a.kind === 'primary') ?? null;
  const npcs = args.roster.filter((a) => a.kind === 'npc' && a.status !== 'inactive');

  const addressedSet = new Set(args.addressedActorIds ?? []);
  const mentionedSet = new Set(detectMentionedActorIds(args.userInput, npcs));
  const lastSpeakers = new Set(args.scene.last_speaker_actor_ids ?? []);
  const openThreadsText = (args.scene.open_threads ?? []).join(' ').toLowerCase();
  const currentLocation = (args.scene.location ?? '').toLowerCase();
  const phoneActorId = args.scene.phone_call?.status !== 'ended' ? args.scene.phone_call?.actor_id : null;

  const scoreNpc = (npc: RosterActor): number => {
    let score = 0;
    if (addressedSet.has(npc.id)) score += 1000;
    if (mentionedSet.has(npc.id)) score += 500;
    if (phoneActorId && npc.id === phoneActorId) score += 450;
    if (npc.status === 'phone') score += 350;
    if (npc.status === 'present') score += 260;
    if (lastSpeakers.has(npc.id) && (npc.status === 'present' || npc.status === 'phone')) score += 200;
    if (npc.pinned) score += 140;
    const tiedToOpenThread =
      openThreadsText.includes(npc.display_name.toLowerCase()) ||
      npc.aliases.some((al) => al.length >= 2 && openThreadsText.includes(al.toLowerCase()));
    if (tiedToOpenThread) score += 120;
    if (npc.zone && currentLocation && currentLocation !== 'unspecified' && currentLocation.includes(npc.zone.toLowerCase())) {
      score += 80;
    }
    if (npc.status === 'nearby') score += 60;
    if (npc.tier === 'major') score += 40;
    else if (npc.tier === 'recurring') score += 25;
    else if (npc.tier === 'crowd') score -= 15;
    if (npc.status === 'dormant' && !addressedSet.has(npc.id) && !mentionedSet.has(npc.id) && !tiedToOpenThread && !npc.pinned) {
      return -100;
    }
    if (npc.status === 'left' && !addressedSet.has(npc.id) && !mentionedSet.has(npc.id) && !tiedToOpenThread) {
      return -100;
    }
    if (npc.status === 'offscreen' && !addressedSet.has(npc.id) && !mentionedSet.has(npc.id) && !tiedToOpenThread && !npc.pinned) {
      return -50;
    }
    // Mild recency tie-breaker
    score += Math.min(20, (npc.last_seen_seq ?? 0) * 0.1);
    return score;
  };

  const ranked = npcs
    .map((npc) => ({ npc, score: scoreNpc(npc) }))
    .filter((x) => x.score >= 0)
    .sort((a, b) => b.score - a.score || a.npc.sort_order - b.npc.sort_order);

  const detailedNpcs: RosterActor[] = [];
  const nearbyOneLiners: RosterActor[] = [];

  for (const { npc } of ranked) {
    const wantsDetail =
      addressedSet.has(npc.id) ||
      mentionedSet.has(npc.id) ||
      npc.status === 'present' ||
      npc.status === 'phone' ||
      (phoneActorId && npc.id === phoneActorId) ||
      lastSpeakers.has(npc.id) ||
      npc.pinned ||
      ((npc.tier === 'major' || npc.tier === 'recurring') && npc.status !== 'offscreen' && npc.status !== 'dormant');

    if (wantsDetail && detailedNpcs.length < maxDetailed) {
      detailedNpcs.push(npc);
    } else if (
      (npc.status === 'nearby' || npc.status === 'phone' || npc.status === 'offscreen' || npc.tier === 'crowd' || npc.tier === 'background') &&
      nearbyOneLiners.length < maxOneLiners
    ) {
      nearbyOneLiners.push(npc);
    } else if (detailedNpcs.length < maxDetailed && npc.status !== 'dormant' && npc.status !== 'left') {
      detailedNpcs.push(npc);
    }
  }

  return {
    primary,
    detailedNpcs,
    nearbyOneLiners,
    omittedCount: Math.max(0, npcs.length - detailedNpcs.length - nearbyOneLiners.length),
  };
}

/** Update an actor's presence status, log an event, and sync scene_state + current_state atomically. */
export async function updateActorPresence(args: {
  sessionId: string;
  actorId: string;
  status: ActorStatus;
  zone?: string | null;
  effectiveSeq?: number;
  sourceMessageId?: string | null;
  source: 'user' | 'model' | 'manual' | 'system';
}): Promise<{ actor: RosterActor; scene: SceneStateV1 }> {
  return prisma.$transaction(async (tx) => {
    const session = await tx.chatSession.findUniqueOrThrow({ where: { id: args.sessionId } });
    const target = await tx.sessionActor.findUniqueOrThrow({ where: { id: args.actorId } });
    if (target.session_id !== args.sessionId) {
      throw new Error('Actor does not belong to this session');
    }

    const effectiveSeq = args.effectiveSeq ?? Math.max(session.scene_last_seq, 0);
    const updatedRow = await tx.sessionActor.update({
      where: { id: args.actorId },
      data: {
        status: args.status,
        ...(args.zone !== undefined ? { zone: args.zone } : {}),
        presence_source: args.source === 'manual' ? 'manual' : args.source === 'user' ? 'user' : 'model',
        ...(effectiveSeq > 0 ? { last_seen_seq: effectiveSeq } : {}),
      },
    });

    const eventType =
      args.status === 'present'
        ? 'entered'
        : args.status === 'left'
          ? 'exited'
          : args.status === 'phone'
            ? 'phone'
            : args.status === 'offscreen'
              ? 'offscreen'
              : args.status === 'dormant'
                ? 'dormant'
                : args.status === 'inactive'
                  ? 'deactivated'
                  : 'entered';

    await tx.sessionActorEvent.create({
      data: {
        session_id: args.sessionId,
        actor_id: args.actorId,
        event_type: eventType,
        effective_seq: effectiveSeq,
        source_message_id: args.sourceMessageId ?? null,
        payload: { previousStatus: target.status, status: args.status, zone: args.zone ?? target.zone },
        source: args.source,
      },
    });

    const rosterRows = await tx.sessionActor.findMany({
      where: { session_id: args.sessionId },
      orderBy: { sort_order: 'asc' },
    });
    const roster = rosterRows.map(toRosterActor);
    const currentScene = parseSceneStateJson(session.scene_state, session.current_state, roster);

    const presentIds = roster
      .filter((a) => a.status === 'present' || a.status === 'phone')
      .map((a) => a.id);
    const offscreenIds = roster
      .filter((a) => a.status === 'offscreen' || a.status === 'nearby')
      .map((a) => a.id);

    const nextScene: SceneStateV1 = {
      ...currentScene,
      present_actor_ids: presentIds,
      offscreen_actor_ids: offscreenIds,
      last_seq: Math.max(currentScene.last_seq, effectiveSeq),
    };

    await tx.chatSession.update({
      where: { id: args.sessionId },
      data: {
        scene_state: nextScene as unknown as Prisma.InputJsonValue,
        scene_version: { increment: 1 },
        scene_last_seq: nextScene.last_seq,
        current_state: sceneStateToLegacyString(nextScene, roster),
      },
    });

    return { actor: toRosterActor(updatedRow), scene: nextScene };
  });
}

/** Merge a provisional/unknown NPC into an existing actor (plan §3.1.1 & §6.3). */
export async function mergeSessionActors(args: {
  sessionId: string;
  sourceActorId: string;
  targetActorId: string;
}): Promise<{ target: RosterActor; mergedCount: number }> {
  if (args.sourceActorId === args.targetActorId) {
    throw new Error('Cannot merge an actor into itself');
  }
  return prisma.$transaction(async (tx) => {
    const source = await tx.sessionActor.findUniqueOrThrow({ where: { id: args.sourceActorId } });
    const target = await tx.sessionActor.findUniqueOrThrow({ where: { id: args.targetActorId } });
    if (source.session_id !== args.sessionId || target.session_id !== args.sessionId) {
      throw new Error('Actors must belong to the same session');
    }
    if (source.kind === 'user' || source.kind === 'primary') {
      throw new Error('Cannot merge away the user or primary actor');
    }

    const srcAliases = Array.isArray(source.aliases) ? (source.aliases as string[]) : [];
    const tgtAliases = Array.isArray(target.aliases) ? (target.aliases as string[]) : [];
    const nextAliases = Array.from(
      new Set([...tgtAliases, source.display_name, ...srcAliases].map((s) => s.trim()).filter(Boolean))
    ).filter((al) => normalizeLabel(al) !== normalizeLabel(target.display_name));

    const movedBlocks = await tx.messageBlock.updateMany({
      where: { actor_id: source.id },
      data: { actor_id: target.id, kind: 'speech' },
    });

    await tx.sessionActorEvent.updateMany({
      where: { actor_id: source.id },
      data: { actor_id: target.id },
    });

    await tx.userFact.updateMany({
      where: { session_id: args.sessionId, subject_actor_id: source.id },
      data: { subject_actor_id: target.id },
    });
    await tx.userFact.updateMany({
      where: { session_id: args.sessionId, object_actor_id: source.id },
      data: { object_actor_id: target.id },
    });

    const updatedTarget = await tx.sessionActor.update({
      where: { id: target.id },
      data: {
        aliases: nextAliases,
        speech_count: { increment: source.speech_count },
        mention_count: { increment: source.mention_count },
      },
    });

    await tx.sessionActorEvent.create({
      data: {
        session_id: args.sessionId,
        actor_id: target.id,
        event_type: 'merged',
        effective_seq: updatedTarget.last_seen_seq ?? 0,
        payload: { mergedActorName: source.display_name, movedBlocks: movedBlocks.count },
        source: 'manual',
      },
    });

    await tx.sessionActor.delete({ where: { id: source.id } });

    return { target: toRosterActor(updatedTarget), mergedCount: movedBlocks.count };
  });
}

/**
 * Recompute every actor's status up to `cutoffSeq` by replaying `SessionActorEvent`s
 * instead of resetting the scene to primary + User (plan §8).
 */
export async function recomputePresenceUpToSeq(
  sessionId: string,
  cutoffSeq: number,
  tx: DbClient
): Promise<RosterActor[]> {
  // Remove model/user events strictly after cutoffSeq (keep manual/seed events at seq 0)
  await tx.sessionActorEvent.deleteMany({
    where: {
      session_id: sessionId,
      effective_seq: { gt: cutoffSeq },
      source: { in: ['user', 'model', 'system'] },
    },
  });

  const actors = await tx.sessionActor.findMany({
    where: { session_id: sessionId },
    orderBy: { sort_order: 'asc' },
  });
  const events = await tx.sessionActorEvent.findMany({
    where: { session_id: sessionId, effective_seq: { lte: cutoffSeq } },
    orderBy: [{ effective_seq: 'asc' }, { created_at: 'asc' }],
  });

  const statusByActor = new Map<string, ActorStatus>();
  for (const a of actors) {
    if (a.kind === 'user' || a.kind === 'primary') {
      statusByActor.set(a.id, 'present');
    } else if (a.presence_source === 'seed' || a.presence_source === 'manual') {
      statusByActor.set(a.id, (VALID_STATUSES.has(a.status as ActorStatus) ? a.status : 'known') as ActorStatus);
    } else {
      statusByActor.set(a.id, 'known');
    }
  }

  for (const ev of events) {
    const payload = ev.payload && typeof ev.payload === 'object' ? (ev.payload as { status?: string }) : {};
    if (payload.status && VALID_STATUSES.has(payload.status as ActorStatus)) {
      statusByActor.set(ev.actor_id, payload.status as ActorStatus);
    } else if (ev.event_type === 'entered') {
      statusByActor.set(ev.actor_id, 'present');
    } else if (ev.event_type === 'exited') {
      statusByActor.set(ev.actor_id, 'left');
    } else if (ev.event_type === 'phone') {
      statusByActor.set(ev.actor_id, 'phone');
    } else if (ev.event_type === 'offscreen') {
      statusByActor.set(ev.actor_id, 'offscreen');
    } else if (ev.event_type === 'dormant') {
      statusByActor.set(ev.actor_id, 'dormant');
    } else if (ev.event_type === 'deactivated') {
      statusByActor.set(ev.actor_id, 'inactive');
    }
  }

  for (const a of actors) {
    const nextStatus = statusByActor.get(a.id) ?? (a.kind === 'npc' ? 'known' : 'present');
    const shouldClampLastSeen = typeof a.last_seen_seq === 'number' && a.last_seen_seq > cutoffSeq;
    if (a.status !== nextStatus || shouldClampLastSeen) {
      await tx.sessionActor.update({
        where: { id: a.id },
        data: {
          status: nextStatus,
          ...(shouldClampLastSeen ? { last_seen_seq: cutoffSeq } : {}),
        },
      });
    }
  }

  return getSessionRoster(sessionId, tx);
}
