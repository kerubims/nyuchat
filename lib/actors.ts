import type { Character, Prisma, SessionActor, UserProfile } from '@prisma/client';

import type { ActorStatus, ActorTier, RosterActor } from './chat/types';

type Tx = Prisma.TransactionClient;

export interface SeedNpcInput {
  displayName: string;
  roleLabel?: string;
  tier?: ActorTier;
  status?: ActorStatus;
  zone?: string;
  persona?: string;
  voiceNotes?: string;
  relationship?: string;
  goal?: string;
  aliases?: string[];
}

export function toRosterActor(actor: SessionActor): RosterActor {
  const aliases = Array.isArray(actor.aliases)
    ? actor.aliases.filter((alias): alias is string => typeof alias === 'string')
    : [];
  return {
    id: actor.id,
    actorKey: actor.actor_key,
    kind: actor.kind === 'user' || actor.kind === 'primary' ? actor.kind : 'npc',
    tier: (['primary', 'major', 'recurring', 'background', 'crowd'].includes(actor.tier)
      ? actor.tier
      : 'background') as ActorTier,
    displayName: actor.display_name,
    aliases,
    roleLabel: actor.role_label,
    status: actor.status as ActorStatus,
    zone: actor.zone,
    colorSeed: actor.color_seed,
    sortOrder: actor.sort_order,
  };
}

export async function ensureSessionActors(
  tx: Tx,
  args: {
    sessionId: string;
    character: Character;
    profile?: UserProfile | null;
    source?: 'seed' | 'backfill';
  }
): Promise<SessionActor[]> {
  const source = args.source ?? 'seed';
  const profile = args.profile;

  await tx.sessionActor.upsert({
    where: { session_id_actor_key: { session_id: args.sessionId, actor_key: 'user' } },
    create: {
      session_id: args.sessionId,
      actor_key: 'user',
      kind: 'user',
      tier: 'primary',
      display_name: profile?.display_name?.trim() || 'User',
      aliases: [],
      gender: profile?.gender ?? null,
      color_seed: 'user',
      persona_snapshot: profile?.persona ?? '',
      directives: profile?.response_style ?? '',
      status: 'present',
      presence_source: source,
      sort_order: 0,
    },
    update: {},
  });

  await tx.sessionActor.upsert({
    where: { session_id_actor_key: { session_id: args.sessionId, actor_key: 'primary' } },
    create: {
      session_id: args.sessionId,
      actor_key: 'primary',
      kind: 'primary',
      tier: 'primary',
      character_id: args.character.id,
      display_name: args.character.name,
      aliases: [],
      gender: args.character.gender,
      avatar_url: args.character.avatar_url,
      color_seed: 'primary',
      persona_snapshot: args.character.persona,
      relationship: args.character.scenario,
      directives: args.character.response_directives,
      status: 'present',
      presence_source: source,
      sort_order: 1,
    },
    update: {},
  });

  return tx.sessionActor.findMany({
    where: { session_id: args.sessionId },
    orderBy: [{ sort_order: 'asc' }, { created_at: 'asc' }],
  });
}

function slugify(value: string): string {
  const slug = value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug || 'npc';
}

export async function createNpcActor(
  tx: Tx,
  sessionId: string,
  input: SeedNpcInput,
  source: 'seed' | 'user' | 'model' | 'manual' = 'seed'
): Promise<SessionActor> {
  const displayName = input.displayName.trim();
  if (!displayName) throw new Error('NPC displayName is required');

  const baseKey = `npc-${slugify(input.roleLabel || displayName)}`;
  let actorKey = baseKey;
  let suffix = 2;
  while (
    await tx.sessionActor.findUnique({
      where: { session_id_actor_key: { session_id: sessionId, actor_key: actorKey } },
      select: { id: true },
    })
  ) {
    actorKey = `${baseKey}-${suffix++}`;
  }

  const maxSort = await tx.sessionActor.aggregate({
    where: { session_id: sessionId },
    _max: { sort_order: true },
  });

  return tx.sessionActor.create({
    data: {
      session_id: sessionId,
      actor_key: actorKey,
      kind: 'npc',
      tier: input.tier ?? 'background',
      display_name: displayName,
      aliases: [
        ...new Set(
          [
            ...(input.aliases ?? []),
            input.roleLabel,
            input.roleLabel?.trim().split(/\s+/)[0],
          ].filter((alias): alias is string => Boolean(alias?.trim()))
        ),
      ],
      role_label: input.roleLabel ?? null,
      color_seed: actorKey,
      persona_snapshot: input.persona ?? '',
      voice_notes: input.voiceNotes ?? '',
      relationship: input.relationship ?? '',
      status: input.status ?? 'known',
      zone: input.zone ?? null,
      goal: input.goal ?? '',
      presence_source: source,
      sort_order: (maxSort._max.sort_order ?? 1) + 1,
    },
  });
}
