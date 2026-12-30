import type { RosterActor } from './types';
import type { UiActor } from './uiTypes';

export function toRosterActor(actor: UiActor): RosterActor {
  return {
    id: actor.id,
    actorKey: actor.actor_key ?? actor.id,
    kind: actor.kind === 'user' || actor.kind === 'primary' ? actor.kind : 'npc',
    tier: (['primary', 'major', 'recurring', 'background', 'crowd'].includes(actor.tier ?? '')
      ? actor.tier
      : 'background') as RosterActor['tier'],
    displayName: actor.display_name,
    aliases: actor.aliases ?? [],
    roleLabel: actor.role_label,
    status: actor.status as RosterActor['status'],
    zone: actor.zone,
    colorSeed: actor.color_seed,
    sortOrder: actor.sort_order,
  };
}
