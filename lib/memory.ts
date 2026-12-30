import { prisma } from './db';
import { embed, embedBatch, toPgVector } from './embed';
import { rerank } from './reranker';
import { callUtilityJson, getChatProviderConfig } from './provider';

// PRD §7: 3-tier memory. This module owns Semantic Memory (vector facts) and
// the summary half of Episodic Memory; Working Memory is assembled in rag.ts.

const FACT_WINDOW = 8; // recent user turns scanned for fact extraction
const MIN_RR_SCORE = 0.7; // PRD §6.5: reranker >= 0.70 guarantees precision
const CANDIDATES = 12; // fused candidates before reranking

export interface Fact {
  id: string;
  subject: string;
  predicate: string;
  object: string;
  raw_fact: string;
  subject_actor_id?: string | null;
  object_actor_id?: string | null;
  scope?: string;
  witness_actor_ids?: unknown;
  source_message_id?: string | null;
  source_block_id?: string | null;
  confidence?: number;
  status?: string;
  superseded_by_id?: string | null;
  score?: number;
}

import type { FactScope, RosterActor } from './chat/types';

export interface FactCandidate {
  subject: string;
  subject_actor_id?: string | null;
  predicate: string;
  object: string;
  object_actor_id?: string | null;
  scope?: FactScope;
  witness_actor_ids?: string[];
  confidence?: number;
}

const VALID_SCOPES = new Set<FactScope>(['user', 'session', 'actor_private', 'shared_scene']);

/** Validate & normalize a model-extracted fact against the session roster. */
export function sanitizeExtractedFact(
  raw: Partial<FactCandidate>,
  roster: RosterActor[],
  presentActorIds: string[]
): FactCandidate | null {
  const subject = typeof raw.subject === 'string' ? raw.subject.trim().slice(0, 80) : '';
  const predicate = typeof raw.predicate === 'string' ? raw.predicate.trim().slice(0, 80) : '';
  const object = typeof raw.object === 'string' ? raw.object.trim().slice(0, 220) : '';
  if (!subject || !predicate || !object) return null;

  const validIds = new Set(roster.map((a) => a.id));
  const actorByName = new Map(roster.map((a) => [a.display_name.toLowerCase(), a]));

  let subjectActorId =
    raw.subject_actor_id && validIds.has(raw.subject_actor_id) ? raw.subject_actor_id : null;
  if (!subjectActorId) {
    subjectActorId = actorByName.get(subject.toLowerCase())?.id ?? null;
  }

  let objectActorId =
    raw.object_actor_id && validIds.has(raw.object_actor_id) ? raw.object_actor_id : null;
  if (!objectActorId) {
    objectActorId = actorByName.get(object.toLowerCase())?.id ?? null;
  }

  const subjActor = subjectActorId ? roster.find((a) => a.id === subjectActorId) : undefined;
  const scope: FactScope =
    raw.scope && VALID_SCOPES.has(raw.scope)
      ? raw.scope
      : subjActor?.kind === 'user'
        ? 'user'
        : 'shared_scene';

  const rawWitnesses = Array.isArray(raw.witness_actor_ids)
    ? raw.witness_actor_ids.filter((id): id is string => typeof id === 'string' && validIds.has(id))
    : [];
  const witnessActorIds =
    rawWitnesses.length > 0
      ? Array.from(new Set(rawWitnesses))
      : Array.from(new Set(presentActorIds.filter((id) => validIds.has(id))));

  const confidence =
    typeof raw.confidence === 'number' && Number.isFinite(raw.confidence)
      ? Math.max(0.1, Math.min(1, raw.confidence))
      : 0.85;

  return {
    subject,
    subject_actor_id: subjectActorId,
    predicate,
    object,
    object_actor_id: objectActorId,
    scope,
    witness_actor_ids: witnessActorIds,
    confidence,
  };
}

/**
 * Block-aware fact extraction after the assistant reply is saved (plan §7.1).
 * Tracks subject/object actor IDs, scope, witnesses, source message ID, and supersedes
 * contradicted active facts instead of stacking conflicting entries.
 */
export async function extractAndStoreActorFacts(args: {
  userId: string;
  characterId: string;
  sessionId: string;
  userMessageId: string | null;
  assistantMessageId: string;
  userInput: string;
  assistantBlocks: Array<{ actor_id: string | null; display_name?: string; content: string; kind: string }>;
  roster: RosterActor[];
  presentActorIds: string[];
}): Promise<number> {
  const userActor = args.roster.find((a) => a.kind === 'user');
  const userName = userActor?.display_name ?? 'User';
  const rosterLines = args.roster
    .map((a) => `- ${a.id}: ${a.display_name} (${a.kind}, status=${a.status})`)
    .join('\n');
  const blocksText = args.assistantBlocks
    .map((b) =>
      b.kind === 'narration'
        ? `Narration: ${b.content}`
        : `${b.display_name ?? 'Character'} (${b.actor_id ?? 'unknown'}): ${b.content}`
    )
    .join('\n');

  const prompt = `Extract up to 4 DURABLE roleplay facts from the latest turn as JSON:
{"facts":[{"subject":"name","subject_actor_id":"id-or-null","predicate":"short relation/verb","object":"value","object_actor_id":null,"scope":"user|session|actor_private|shared_scene","witness_actor_ids":["present-actor-ids"],"confidence":0.9}]}

Rules:
- Only durable facts: identity, relationship, preference, promise, secret, possession, boundary, recurring condition.
- Skip temporary moods, greetings, and one-off movements.
- Use "actor_private" for secrets or hidden actions that offscreen actors did NOT witness.
- Use ONLY actor IDs from ROSTER. Reply JSON only.

ROSTER:
${rosterLines}

PRESENT WITNESS IDS: ${JSON.stringify(args.presentActorIds)}

LATEST TURN:
${userName} (${userActor?.id ?? 'unknown'}): ${args.userInput.slice(0, 500)}
${blocksText.slice(0, 900)}`;

  const parsed = await callUtilityJson<{ facts?: Partial<FactCandidate>[] }>(prompt, { maxTokens: 550 });
  if (!parsed?.facts?.length) return 0;

  const cleaned = parsed.facts
    .map((f) => sanitizeExtractedFact(f, args.roster, args.presentActorIds))
    .filter((f): f is FactCandidate => Boolean(f))
    .slice(0, 4);
  if (cleaned.length === 0) return 0;

  const vecs = await embedBatch(cleaned.map((r) => `${r.subject} ${r.predicate} ${r.object}`));
  let stored = 0;

  for (let i = 0; i < cleaned.length; i++) {
    const f = cleaned[i];
    const raw = `${f.subject} ${f.predicate} ${f.object}`;

    // Exact/near duplicate check against active facts in this session
    const existingSame = await prisma.userFact.findFirst({
      where: {
        session_id: args.sessionId,
        status: 'active',
        subject: { equals: f.subject, mode: 'insensitive' },
        predicate: { equals: f.predicate, mode: 'insensitive' },
      },
    });

    if (existingSame && existingSame.object.trim().toLowerCase() === f.object.trim().toLowerCase()) {
      continue;
    }

    const newId = crypto.randomUUID();
    const isFromUser =
      f.subject_actor_id && userActor && f.subject_actor_id === userActor.id && args.userMessageId;
    const sourceMsgId = isFromUser ? args.userMessageId : args.assistantMessageId;

    await prisma.$executeRaw`
      insert into user_facts (
        id, user_id, character_id, session_id, subject, predicate, object, raw_fact,
        subject_actor_id, object_actor_id, scope, witness_actor_ids,
        source_message_id, confidence, status, embedding
      ) values (
        ${newId}, ${args.userId}, ${args.characterId}, ${args.sessionId},
        ${f.subject}, ${f.predicate}, ${f.object}, ${raw},
        ${f.subject_actor_id ?? null}, ${f.object_actor_id ?? null},
        ${f.scope ?? 'shared_scene'}, ${JSON.stringify(f.witness_actor_ids ?? [])}::jsonb,
        ${sourceMsgId ?? null}, ${f.confidence ?? 0.85}, 'active',
        ${toPgVector(vecs[i])}::vector
      )`;

    // Supersede contradicted active fact with the same subject + predicate
    if (existingSame) {
      await prisma.userFact.update({
        where: { id: existingSame.id },
        data: { status: 'superseded', superseded_by_id: newId },
      });
    }
    stored++;
  }
  return stored;
}

/** Extract & persist (subject, predicate, object) facts from recent user messages (legacy mode). */
export async function extractAndStoreFacts(
  userId: string,
  characterId: string,
  recentUserMsgs: string[],
  sessionId?: string
): Promise<number> {
  if (recentUserMsgs.length === 0) return 0;
  const text = recentUserMsgs.slice(-FACT_WINDOW).join('\n');

  const prompt = `Extract durable facts about the user from the messages below as JSON {"facts":[{"s":"subject","p":"predicate","o":"object"}]}.
Rules: subject = the user or a person/thing the user talked about; predicate = simple verb/relation; o = object/value.
Only facts that will matter in later conversation. Skip moods, greetings, one-off actions. Max 5 facts. Reply JSON only.

Messages:
${text}`;

  const facts = await callUtilityJson<{ facts: { s: string; p: string; o: string }[] }>(prompt);
  if (!facts?.facts?.length) return 0;

  const rows = facts.facts.filter((f) => f.s && f.p && f.o).slice(0, 5);
  if (rows.length === 0) return 0;

  const vecs = await embedBatch(rows.map((r) => `${r.s} ${r.p} ${r.o}`));
  let n = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const raw = `${r.s} ${r.p} ${r.o}`;
    const dup = await prisma.$queryRaw<{ id: string }[]>`
      select id from user_facts
      where user_id = ${userId} and character_id = ${characterId}
        and raw_fact ilike ${'%' + raw.slice(0, 80) + '%'}
      limit 1`;
    if (dup.length) continue;
    await prisma.$executeRaw`
      insert into user_facts (id, user_id, character_id, session_id, subject, predicate, object, raw_fact, embedding)
      values (${crypto.randomUUID()}, ${userId}, ${characterId}, ${sessionId ?? null}, ${r.s}, ${r.p}, ${r.o}, ${raw}, ${toPgVector(vecs[i])}::vector)`;
    n++;
  }
  return n;
}

export interface RetrieveFactsOptions {
  presentActorIds?: string[];
  openThreads?: string[];
}

/** 2-stage hybrid retrieval: pgvector HNSW + pg_trgm GIN fused by RRF, then cross-encoder rerank. */
export async function retrieveFacts(
  userId: string,
  characterId: string,
  query: string,
  sessionId?: string,
  topK = 4,
  options?: RetrieveFactsOptions
): Promise<Fact[]> {
  const qv = toPgVector(await embed(query, true));

  const rows = await prisma.$queryRawUnsafe<Fact[]>(
    `with dense as (
      select id, raw_fact, 1.0 / (row_number() over (order by embedding <=> $1::vector)) as rrf
      from user_facts
      where user_id = $2 and character_id = $3 and session_id = $6 and status = 'active'
      order by embedding <=> $1::vector
      limit $4
    ),
    lex as (
      select id, raw_fact, 1.0 / (row_number() over (order by similarity(raw_fact, $5) desc)) as rrf
      from user_facts
      where user_id = $2 and character_id = $3 and session_id = $6 and status = 'active'
        and raw_fact % $5
      order by similarity(raw_fact, $5) desc
      limit $4
    )
    select f.id, f.subject, f.predicate, f.object, f.raw_fact,
           f.subject_actor_id, f.object_actor_id, f.scope, f.witness_actor_ids,
           f.source_message_id, f.confidence, f.status,
           coalesce(d.rrf, 0) + coalesce(l.rrf, 0) as score
    from user_facts as f
    left join dense as d on d.id = f.id
    left join lex  as l on l.id = f.id
    where d.id is not null or l.id is not null
    order by coalesce(d.rrf, 0) + coalesce(l.rrf, 0) desc
    limit $4`,
    qv,
    userId,
    characterId,
    CANDIDATES,
    query,
    sessionId ?? null
  );

  if (rows.length === 0) return [];
  const presentSet = new Set(options?.presentActorIds ?? []);
  // Enforce witness privacy: private facts are visible only when a witness or subject is present.
  const visibleRows =
    presentSet.size > 0
      ? rows.filter((r) => {
          if (r.scope !== 'actor_private') return true;
          const witnesses = Array.isArray(r.witness_actor_ids) ? (r.witness_actor_ids as string[]) : [];
          return (
            (r.subject_actor_id && presentSet.has(r.subject_actor_id)) ||
            witnesses.some((w) => presentSet.has(w))
          );
        })
      : rows;
  if (visibleRows.length === 0) return [];

  const cands = visibleRows.slice(0, 8).map((r) => r.raw_fact.slice(0, 160));
  const hits = await rerank(query, cands);
  const scored: Fact[] = [];
  for (const h of hits) {
    if (h.score < MIN_RR_SCORE) continue;
    scored.push({ ...visibleRows[h.index], score: h.score });
  }
  if (!options) return scored.slice(0, topK);

  // Quota selection (plan §7.1): up to 2 user facts, 2 present-actor/relationship facts,
  // 1 open-thread fact, then fill by rerank score.
  const openText = (options.openThreads ?? []).join(' ').toLowerCase();
  const picked: Fact[] = [];
  const used = new Set<string>();
  const pick = (pred: (f: Fact) => boolean, limit: number) => {
    let count = 0;
    for (const f of scored) {
      if (picked.length >= topK || count >= limit) break;
      if (used.has(f.id)) continue;
      if (pred(f)) {
        picked.push(f);
        used.add(f.id);
        count++;
      }
    }
  };
  pick((f) => f.scope === 'user', 2);
  pick(
    (f) =>
      Boolean(
        (f.subject_actor_id && presentSet.has(f.subject_actor_id)) ||
          (f.object_actor_id && presentSet.has(f.object_actor_id))
      ),
    2
  );
  if (openText) {
    pick(
      (f) =>
        openText.includes(f.subject.toLowerCase()) ||
        (f.object.length >= 3 && openText.includes(f.object.toLowerCase().split(' ')[0])),
      1
    );
  }
  pick(() => true, topK);
  return picked;
}

/** PRD §6.5 benchmark: report precision-relevant stats for a probe query. */
export async function benchmarkRag(
  userId: string,
  characterId: string,
  query: string
): Promise<{ retrieved: Fact[]; best: number; pass: boolean }> {
  const qv = toPgVector(await embed(query, true));
  const rows = await prisma.$queryRaw<Fact[]>`
    select id, subject, predicate, object, raw_fact
    from user_facts
    where user_id = ${userId} and character_id = ${characterId}
    order by embedding <=> ${qv}::vector limit 20`;
  if (!rows.length) return { retrieved: [], best: 0, pass: false };
  const hits = await rerank(query, rows.map((r) => r.raw_fact));
  const best = hits[0]?.score ?? 0;
  return {
    retrieved: hits.slice(0, 4).map((h) => ({ ...rows[h.index], score: h.score })),
    best,
    pass: best >= MIN_RR_SCORE && (hits[0]?.index ?? -1) >= 0,
  };
}

// Re-export chat model id helper without any Novita defaults or legacy directorLine.
export const MODEL_ID = getChatProviderConfig().modelId;
