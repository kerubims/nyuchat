import type { Prisma, SessionActor } from '@prisma/client';
import { createNpcActor } from './actors';

type Tx = Prisma.TransactionClient;

const ROLE_PATTERNS: { pattern: RegExp; displayName: string; roleLabel: string; tier: 'major' | 'recurring' | 'background' | 'crowd' }[] = [
  { pattern: /\bsecurity(?: guard)?\b/i, displayName: 'Security', roleLabel: 'security guard', tier: 'recurring' },
  { pattern: /\b(boss|manager)\b/i, displayName: 'Boss', roleLabel: 'boss', tier: 'major' },
  { pattern: /\bcleaning (?:service|lady|man|staff)\b/i, displayName: 'Cleaning Service', roleLabel: 'cleaning service', tier: 'background' },
  { pattern: /\b(other customers?|customers?|shoppers?)\b/i, displayName: 'Other Customers', roleLabel: 'customers', tier: 'crowd' },
  { pattern: /\bcashier\b/i, displayName: 'Cashier', roleLabel: 'cashier', tier: 'background' },
  { pattern: /\b(husband|wife|partner)\b/i, displayName: 'Partner', roleLabel: 'partner', tier: 'major' },
  { pattern: /\b(waiter|waitress|server)\b/i, displayName: 'Server', roleLabel: 'server', tier: 'background' },
  { pattern: /\b(driver|delivery driver)\b/i, displayName: 'Driver', roleLabel: 'delivery driver', tier: 'background' },
];

function aliases(actor: SessionActor): string[] {
  return Array.isArray(actor.aliases)
    ? actor.aliases.filter((value): value is string => typeof value === 'string')
    : [];
}

export function findReusableNpc(actors: SessionActor[], label: string): SessionActor | null {
  const needle = label.trim().toLowerCase();
  if (!needle) return null;
  return (
    actors.find(
      (actor) =>
        actor.kind === 'npc' &&
        actor.status !== 'inactive' &&
        [actor.display_name, actor.role_label ?? '', ...aliases(actor)].some(
          (name) => name.trim().toLowerCase() === needle
        )
    ) ?? null
  );
}

async function setPresence(
  tx: Tx,
  actor: SessionActor,
  status: string,
  seq: number | null,
  source: string,
  messageId?: string | null
): Promise<SessionActor> {
  if (actor.status === status) return actor;
  const updated = await tx.sessionActor.update({
    where: { id: actor.id },
    data: {
      status,
      presence_source: source,
      first_seen_seq: actor.first_seen_seq ?? seq,
      last_seen_seq: seq ?? actor.last_seen_seq,
      mention_count: { increment: 1 },
    },
  });
  await tx.sessionActorEvent.create({
    data: {
      session_id: actor.session_id,
      actor_id: actor.id,
      event_type: `presence:${status}`,
      effective_seq: seq ?? 0,
      source_message_id: messageId ?? null,
      payload: { from: actor.status, to: status },
      source,
    },
  });
  return updated;
}

export async function registerNpcsFromUserCue(
  tx: Tx,
  args: { sessionId: string; userInput: string; seq: number | null; messageId?: string | null }
): Promise<SessionActor[]> {
  let actors = await tx.sessionActor.findMany({
    where: { session_id: args.sessionId },
    orderBy: [{ sort_order: 'asc' }, { created_at: 'asc' }],
  });
  const input = args.userInput;
  const entrance = /\b(walks? in|enters?|arrives?|appears?|comes? (?:over|in|into|inside)|come (?:in|into|inside)|steps? inside|opens? the door|walks? over|approaches?|joins? us)\b/i.test(input);
  const phone = /\b(call|phone|calling|speakerphone)\b/i.test(input);

  for (const role of ROLE_PATTERNS) {
    if (!role.pattern.test(input)) continue;
    let actor =
      findReusableNpc(actors, role.displayName) ??
      findReusableNpc(actors, role.roleLabel) ??
      actors.find(
        (item) =>
          item.kind === 'npc' &&
          item.role_label?.toLowerCase() === role.roleLabel.toLowerCase() &&
          item.status !== 'inactive'
      ) ??
      null;
    if (!actor) {
      actor = await createNpcActor(
        tx,
        args.sessionId,
        {
          displayName: role.displayName,
          roleLabel: role.roleLabel,
          tier: role.tier,
          status: phone ? 'phone' : entrance ? 'present' : 'nearby',
          aliases: [role.displayName, role.roleLabel],
        },
        'user'
      );
      await tx.sessionActorEvent.create({
        data: {
          session_id: args.sessionId,
          actor_id: actor.id,
          event_type: 'npc:spawned',
          effective_seq: args.seq ?? 0,
          source_message_id: args.messageId ?? null,
          payload: { displayName: actor.display_name, roleLabel: actor.role_label },
          source: 'user-cue',
        },
      });
      actors = [...actors, actor];
    } else if (entrance || phone) {
      const updated = await setPresence(
        tx,
        actor,
        phone ? 'phone' : 'present',
        args.seq,
        'user-cue',
        args.messageId
      );
      actors = actors.map((item) => (item.id === updated.id ? updated : item));
    }
  }
  return actors;
}

export async function registerUnknownSpeakers(
  tx: Tx,
  args: {
    sessionId: string;
    labels: string[];
    seq: number;
    messageId: string;
  }
): Promise<SessionActor[]> {
  let actors = await tx.sessionActor.findMany({
    where: { session_id: args.sessionId },
    orderBy: [{ sort_order: 'asc' }, { created_at: 'asc' }],
  });
  for (const label of [...new Set(args.labels)].slice(0, 2)) {
    const existing = findReusableNpc(actors, label);
    if (existing) {
      const updated = await setPresence(tx, existing, 'present', args.seq, 'model', args.messageId);
      actors = actors.map((item) => (item.id === updated.id ? updated : item));
      continue;
    }
    const actor = await createNpcActor(
      tx,
      args.sessionId,
      {
        displayName: label,
        roleLabel: label.toLowerCase(),
        tier: 'background',
        status: 'present',
        aliases: [label],
      },
      'model'
    );
    await tx.sessionActor.update({
      where: { id: actor.id },
      data: { first_seen_seq: args.seq, last_seen_seq: args.seq, confidence: 0.65 },
    });
    await tx.sessionActorEvent.create({
      data: {
        session_id: args.sessionId,
        actor_id: actor.id,
        event_type: 'npc:provisional',
        effective_seq: args.seq,
        source_message_id: args.messageId,
        payload: { label },
        source: 'model-label',
      },
    });
    actors = [...actors, actor];
  }
  return actors;
}

export async function applyDirectorCue(
  tx: Tx,
  args: {
    sessionId: string;
    actorId: string;
    kind: 'enter' | 'exit' | 'nearby' | 'phone' | 'offscreen' | 'dormant';
    seq: number | null;
  }
): Promise<SessionActor | null> {
  const actor = await tx.sessionActor.findFirst({
    where: { id: args.actorId, session_id: args.sessionId, kind: 'npc' },
  });
  if (!actor) return null;
  const status =
    args.kind === 'enter'
      ? 'present'
      : args.kind === 'exit'
        ? 'left'
        : args.kind;
  return setPresence(tx, actor, status, args.seq, 'manual');
}
