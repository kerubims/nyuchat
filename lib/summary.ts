import type { Prisma } from '@prisma/client';
import { prisma } from './db';
import { callUtilityJson } from './memory';

export interface StructuredSummary {
  version: 1;
  scene: string;
  actors: Record<string, { state: string; wants: string; knows: string[] }>;
  relationships: string[];
  decisions: string[];
  secrets: string[];
  open_threads: string[];
  physical_anchors: string[];
}

export function emptyStructuredSummary(): StructuredSummary {
  return {
    version: 1,
    scene: '',
    actors: {},
    relationships: [],
    decisions: [],
    secrets: [],
    open_threads: [],
    physical_anchors: [],
  };
}

export function normalizeStructuredSummary(value: unknown): StructuredSummary | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Partial<StructuredSummary>;
  const strings = (candidate: unknown) =>
    Array.isArray(candidate) ? candidate.filter((item): item is string => typeof item === 'string') : [];
  const actors: StructuredSummary['actors'] = {};
  if (input.actors && typeof input.actors === 'object' && !Array.isArray(input.actors)) {
    for (const [id, raw] of Object.entries(input.actors)) {
      if (!raw || typeof raw !== 'object') continue;
      const actor = raw as { state?: unknown; wants?: unknown; knows?: unknown };
      actors[id] = {
        state: typeof actor.state === 'string' ? actor.state : '',
        wants: typeof actor.wants === 'string' ? actor.wants : '',
        knows: strings(actor.knows),
      };
    }
  }
  return {
    version: 1,
    scene: typeof input.scene === 'string' ? input.scene : '',
    actors,
    relationships: strings(input.relationships),
    decisions: strings(input.decisions),
    secrets: strings(input.secrets),
    open_threads: strings(input.open_threads),
    physical_anchors: strings(input.physical_anchors),
  };
}

export function renderStructuredSummary(value: unknown): string | null {
  const summary = normalizeStructuredSummary(value);
  if (!summary) return null;
  const lines: string[] = [];
  if (summary.scene) lines.push(summary.scene);
  for (const actor of Object.values(summary.actors)) {
    const bits = [actor.state, actor.wants && `wants ${actor.wants}`, actor.knows.length && `knows ${actor.knows.join('; ')}`].filter(Boolean);
    if (bits.length) lines.push(`- ${bits.join('; ')}`);
  }
  const add = (label: string, values: string[]) => {
    if (values.length) lines.push(`${label}: ${values.join('; ')}`);
  };
  add('Relationships', summary.relationships);
  add('Decisions', summary.decisions);
  add('Secrets', summary.secrets);
  add('Open threads', summary.open_threads);
  add('Physical anchors', summary.physical_anchors);
  return lines.join('\n') || null;
}

export async function maybeUpdateStructuredSummary(sessionId: string): Promise<void> {
  const session = await prisma.chatSession.findUnique({
    where: { id: sessionId },
    include: { actors: { orderBy: [{ sort_order: 'asc' }] } },
  });
  if (!session) return;
  const checkpoint = session.summary_upto_seq ?? 0;
  const messages = await prisma.chatMessage.findMany({
    where: { chat_session_id: sessionId, seq: { gt: checkpoint } },
    include: { blocks: { orderBy: { ordinal: 'asc' } } },
    orderBy: [{ seq: 'asc' }, { id: 'asc' }],
  });
  // Keep the recent 16 messages verbatim; summarize only older surplus.
  if (messages.length <= 22) return;
  const old = messages.slice(0, messages.length - 16).slice(0, 24);
  if (old.length < 6) return;
  const actorName = new Map(session.actors.map((actor) => [actor.id, actor.display_name]));
  const transcript = old
    .map((message) => {
      if (message.sender === 'user') return `${actorName.get(session.actors.find((a) => a.kind === 'user')?.id ?? '') ?? 'User'}: ${message.content}`;
      if (message.blocks.length) {
        return message.blocks
          .map((block) => `${block.actor_id ? actorName.get(block.actor_id) ?? block.raw_label ?? 'Unknown' : block.raw_label ?? 'Narration'}: ${block.content}`)
          .join('\n');
      }
      return `Assistant: ${message.content}`;
    })
    .join('\n\n');
  const previous = normalizeStructuredSummary(session.summary_json) ?? emptyStructuredSummary();
  const roster = session.actors
    .map((actor) => `${actor.id} = ${actor.display_name} (${actor.kind}${actor.role_label ? `, ${actor.role_label}` : ''})`)
    .join('\n');
  const result = await callUtilityJson<StructuredSummary>(
    `Update this structured roleplay summary. Return JSON only with keys version, scene, actors, relationships, decisions, secrets, open_threads, physical_anchors. actors is an object keyed by actor ID; each value has state, wants, knows array. Preserve names, relationships, clothing, positions, contact, secrets, promises, who knows what, and open threads. Do not invent facts.\n\nROSTER:\n${roster}\n\nPREVIOUS:\n${JSON.stringify(previous)}\n\nNEW TRANSCRIPT:\n${transcript}`
  );
  const normalized = normalizeStructuredSummary(result);
  if (!normalized) return;
  const checkpointMessage = old[old.length - 1];
  await prisma.chatSession.update({
    where: { id: sessionId },
    data: {
      summary_json: normalized as unknown as Prisma.InputJsonValue,
      summary_version: { increment: 1 },
      global_summary: renderStructuredSummary(normalized),
      summary_upto_msg_id: checkpointMessage.id,
      summary_upto_seq: checkpointMessage.seq,
      msg_since_summary: 0,
    },
  });
}
