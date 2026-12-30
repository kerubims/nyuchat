import { prisma } from './db';
import { embed, embedBatch, toPgVector } from './embed';
import { rerank } from './reranker';
import { buildProviderRequestBody, getChatProvider, getUtilityProvider } from './provider';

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
  score?: number;
  subject_actor_id?: string | null;
  object_actor_id?: string | null;
  scope?: string;
  witness_actor_ids?: unknown;
}

/** Extract & persist (subject, predicate, object) facts from recent user messages. */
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

  const facts = await callSthenoJson<{ facts: { s: string; p: string; o: string }[] }>(prompt);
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


export async function extractBlockFacts(args: {
  userId: string;
  characterId: string;
  sessionId: string;
  userMessageId: string;
  assistantMessageId: string;
}): Promise<number> {
  const [session, userMessage, assistantMessage] = await Promise.all([
    prisma.chatSession.findUnique({
      where: { id: args.sessionId },
      include: { actors: { orderBy: [{ sort_order: 'asc' }] } },
    }),
    prisma.chatMessage.findUnique({ where: { id: args.userMessageId } }),
    prisma.chatMessage.findUnique({
      where: { id: args.assistantMessageId },
      include: { blocks: { orderBy: { ordinal: 'asc' } } },
    }),
  ]);
  if (!session || !userMessage || !assistantMessage) return 0;
  const actorName = new Map(session.actors.map((actor) => [actor.id, actor.display_name]));
  const roster = session.actors
    .map((actor) => `${actor.id} = ${actor.display_name} (${actor.kind}${actor.role_label ? `, ${actor.role_label}` : ''}, ${actor.status})`)
    .join('\n');
  const transcript = [
    `${session.actors.find((actor) => actor.kind === 'user')?.display_name ?? 'User'}: ${userMessage.content}`,
    ...assistantMessage.blocks.map(
      (block) => `${block.actor_id ? actorName.get(block.actor_id) ?? block.raw_label ?? 'Unknown' : block.raw_label ?? 'Narration'}: ${block.content}`
    ),
  ].join('\n');
  const witnesses = session.actors
    .filter((actor) => ['present', 'phone'].includes(actor.status))
    .map((actor) => actor.id);
  const prompt = `Extract durable roleplay facts as JSON {"facts":[{"subject_actor_id":"id or null","subject":"name","predicate":"relation","object_actor_id":"id or null","object":"value","scope":"session|secret|relationship|open_thread","confidence":0.9}]}.
Only identity, relationship, preference, promise, secret, possession, boundary, recurring condition. Skip moods and one-off actions. Max 5. Use roster IDs exactly; never invent an actor ID. Reply JSON only.

ROSTER:
${roster}

EXCHANGE:
${transcript}`;
  const parsed = await callUtilityJson<{
    facts: {
      subject_actor_id?: string | null;
      subject: string;
      predicate: string;
      object_actor_id?: string | null;
      object: string;
      scope?: string;
      confidence?: number;
    }[];
  }>(prompt);
  const validIds = new Set(session.actors.map((actor) => actor.id));
  const rows = (parsed?.facts ?? [])
    .filter((fact) => fact.subject && fact.predicate && fact.object)
    .slice(0, 5)
    .map((fact) => ({
      ...fact,
      subject_actor_id: fact.subject_actor_id && validIds.has(fact.subject_actor_id) ? fact.subject_actor_id : null,
      object_actor_id: fact.object_actor_id && validIds.has(fact.object_actor_id) ? fact.object_actor_id : null,
      scope: ['session', 'secret', 'relationship', 'open_thread'].includes(fact.scope ?? '') ? fact.scope! : 'session',
      confidence: Math.min(1, Math.max(0, fact.confidence ?? 0.8)),
    }));
  if (!rows.length) return 0;
  let vecs: (number[] | null)[];
  try {
    vecs = await embedBatch(rows.map((row) => `${row.subject} ${row.predicate} ${row.object}`));
  } catch (error) {
    // Facts remain useful through lexical retrieval/inspector even when the
    // local BGE-M3 embedder is unavailable; embedding column is nullable.
    console.warn('[memory] storing facts without embeddings:', error instanceof Error ? error.message : error);
    vecs = rows.map(() => null);
  }
  let stored = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const raw = `${row.subject} ${row.predicate} ${row.object}`;
    const duplicate = await prisma.userFact.findFirst({
      where: {
        session_id: args.sessionId,
        status: 'active',
        subject: { equals: row.subject, mode: 'insensitive' },
        predicate: { equals: row.predicate, mode: 'insensitive' },
        object: { equals: row.object, mode: 'insensitive' },
      },
      select: { id: true },
    });
    if (duplicate) continue;
    const contradicted = await prisma.userFact.findMany({
      where: {
        session_id: args.sessionId,
        status: 'active',
        subject_actor_id: row.subject_actor_id,
        predicate: { equals: row.predicate, mode: 'insensitive' },
        NOT: { object: { equals: row.object, mode: 'insensitive' } },
      },
      select: { id: true },
    });
    const id = crypto.randomUUID();
    await prisma.$executeRaw`
      insert into user_facts (
        id, user_id, character_id, session_id, subject, predicate, object, raw_fact, embedding,
        subject_actor_id, object_actor_id, scope, witness_actor_ids, source_message_id, confidence, status
      ) values (
        ${id}, ${args.userId}, ${args.characterId}, ${args.sessionId}, ${row.subject}, ${row.predicate},
        ${row.object}, ${raw}, ${vecs[i] ? toPgVector(vecs[i] as number[]) : null}::vector, ${row.subject_actor_id}, ${row.object_actor_id},
        ${row.scope}, ${JSON.stringify(witnesses)}::jsonb, ${args.assistantMessageId}, ${row.confidence}, 'active'
      )`;
    if (contradicted.length && row.subject_actor_id) {
      await prisma.userFact.updateMany({
        where: { id: { in: contradicted.map((fact) => fact.id) } },
        data: { status: 'superseded', superseded_by_id: id },
      });
    }
    stored++;
  }
  return stored;
}

/** 2-stage hybrid retrieval: pgvector HNSW + pg_trgm GIN fused by RRF, then cross-encoder rerank. */
export async function retrieveFacts(
  userId: string,
  characterId: string,
  query: string,
  sessionId?: string,
  topK = 4
): Promise<Fact[]> {
  let qv: string;
  try {
    qv = toPgVector(await embed(query, true));
  } catch (error) {
    // Semantic memory is optional for chat availability. A missing local
    // embedder should degrade recall, not make the dev server unusable.
    console.warn('[memory] dense fact retrieval unavailable, using lexical fallback:', error instanceof Error ? error.message : error);
    return prisma.$queryRawUnsafe<Fact[]>(
      `select id, subject, predicate, object, raw_fact, subject_actor_id, object_actor_id, scope, witness_actor_ids,
              similarity(raw_fact, $5) as score
       from user_facts
       where user_id = $1 and character_id = $2 and session_id = $3 and status = 'active'
       order by similarity(raw_fact, $5) desc, created_at desc
       limit $4`,
      userId,
      characterId,
      sessionId ?? null,
      topK,
      query
    ).catch(() => []);
  }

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
    select f.id, f.subject, f.predicate, f.object, f.raw_fact, f.subject_actor_id, f.object_actor_id, f.scope, f.witness_actor_ids,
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
  // ponytail: reranker on CPU costs ~2-6s per pair, so cap candidates and keep
  // them short. Upgrade path: GPU provider or ONNX fp16 + dynamic shapes.
  const cands = rows.slice(0, 8).map((r) => r.raw_fact.slice(0, 160));
  const hits = await rerank(query, cands);
  const ranked = hits
    .filter((hit) => hit.score >= MIN_RR_SCORE)
    .map((hit) => ({ ...rows[hit.index], score: hit.score }));
  const presentIds = sessionId
    ? new Set(
        (
          await prisma.sessionActor.findMany({
            where: { session_id: sessionId, status: { in: ['present', 'phone'] } },
            select: { id: true, kind: true },
          })
        ).map((actor) => actor.id)
      )
    : new Set<string>();
  const userActorId = sessionId
    ? (
        await prisma.sessionActor.findFirst({
          where: { session_id: sessionId, kind: 'user' },
          select: { id: true },
        })
      )?.id
    : null;
  const selected: Fact[] = [];
  const take = (predicate: (fact: Fact) => boolean, limit: number) => {
    for (const fact of ranked) {
      if (selected.length >= topK || selected.filter(predicate).length >= limit) break;
      if (!selected.some((item) => item.id === fact.id) && predicate(fact)) selected.push(fact);
    }
  };
  take((fact) => fact.subject_actor_id === userActorId || fact.object_actor_id === userActorId, 2);
  take(
    (fact) =>
      Boolean(fact.subject_actor_id && presentIds.has(fact.subject_actor_id)) ||
      Boolean(fact.object_actor_id && presentIds.has(fact.object_actor_id)),
    2
  );
  take((fact) => fact.scope === 'open_thread', 1);
  take(() => true, topK);
  return selected.slice(0, topK);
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

// --- LLM helpers -----------------------------------------------------------
// Chat uses AI_*; utility work uses UTILITY_AI_* and falls back to AI_*.
// CHAT_URL/MODEL_ID/getAiKey remain as compatibility exports for older callers.
const initialChatProvider = getChatProvider();
export const CHAT_URL = initialChatProvider.chatUrl;
export const MODEL_ID = initialChatProvider.modelId;
export function getAiKey(): string | undefined {
  return getChatProvider().apiKey;
}

export interface SthenoOptions {
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  /** emit tokens as they arrive (client-side SSE bridge uses this) */
  stream?: boolean;
}

/** Single non-streaming utility completion. 1 retry on transient 5xx/parse errors. */
export async function callUtilityModel(
  userPrompt: string,
  temperature = 0.8,
  maxTokens = 350,
  system?: string
): Promise<string> {
  const provider = getUtilityProvider();
  const key = provider.apiKey;
  if (!key) throw new Error('AI_API_KEY not set');
  const body = JSON.stringify(
    buildProviderRequestBody(
      provider,
      [
        ...(system ? [{ role: 'system' as const, content: system }] : []),
        { role: 'user' as const, content: userPrompt },
      ],
      { temperature, maxTokens, stream: false }
    )
  );

  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(provider.chatUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body,
      });
      if (!res.ok) {
        const t = await res.text().catch(() => '');
        // 400 often carries a non-JSON upstream body; 429/5xx are transient.
        const transient = res.status === 429 || res.status >= 500 || res.status === 400;
        if (!transient || attempt === 1) {
          throw new Error(`Utility AI ${res.status}: ${t.slice(0, 200)}`);
        }
        await new Promise((r) => setTimeout(r, 700));
        continue;
      }
      const j = (await res.json()) as { choices: { message: { content?: string } }[] };
      return j.choices?.[0]?.message?.content ?? '';
    } catch (e) {
      lastErr = e;
      if (attempt === 1) break;
      await new Promise((r) => setTimeout(r, 700));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Utility AI call failed');
}

export async function callUtilityJson<T>(userPrompt: string): Promise<T | null> {
  try {
    const txt = await callUtilityModel(userPrompt, 0.2, 400, 'You are a JSON-only extraction assistant. Output valid JSON, nothing else.');
    const m = txt.match(/\{[\s\S]*\}/);
    return m ? (JSON.parse(m[0]) as T) : null;
  } catch (e) {
    console.error('[memory] extraction call failed:', e instanceof Error ? e.message : e);
    return null;
  }
}

// Compatibility aliases for existing callers/scripts.
export const callStheno = callUtilityModel;
export const callSthenoJson = callUtilityJson;
