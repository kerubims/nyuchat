import { prisma } from './db';
import { embed, embedBatch, toPgVector } from './embed';
import { rerank } from './reranker';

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

/** 2-stage hybrid retrieval: pgvector HNSW + pg_trgm GIN fused by RRF, then cross-encoder rerank. */
export async function retrieveFacts(
  userId: string,
  characterId: string,
  query: string,
  sessionId?: string,
  topK = 4
): Promise<Fact[]> {
  const qv = toPgVector(await embed(query, true));

  const rows = await prisma.$queryRawUnsafe<Fact[]>(
    `with dense as (
      select id, raw_fact, 1.0 / (row_number() over (order by embedding <=> $1::vector)) as rrf
      from user_facts
      where user_id = $2 and character_id = $3 and session_id = $6
      order by embedding <=> $1::vector
      limit $4
    ),
    lex as (
      select id, raw_fact, 1.0 / (row_number() over (order by similarity(raw_fact, $5) desc)) as rrf
      from user_facts
      where user_id = $2 and character_id = $3 and session_id = $6
        and raw_fact % $5
      order by similarity(raw_fact, $5) desc
      limit $4
    )
    select f.id, f.subject, f.predicate, f.object, f.raw_fact,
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
  const out: Fact[] = [];
  for (const h of hits.slice(0, topK)) {
    if (h.score < MIN_RR_SCORE) continue;
    out.push({ ...rows[h.index], score: h.score });
  }
  return out;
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

// --- LLM helper (OpenAI-compatible; Novita default, override via AI_* env) ---
const AI_BASE_URL = (process.env.AI_BASE_URL ?? 'https://api.novita.ai/v3/openai').replace(/\/+$/, '');
export const CHAT_URL = `${AI_BASE_URL}/chat/completions`;
export const MODEL_ID = process.env.AI_MODEL_ID ?? 'zai-org/glm-5.3-flash';
export function getAiKey(): string | undefined {
  return process.env.AI_API_KEY || process.env.NOVITA_API_KEY;
}

export interface SthenoOptions {
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  /** emit tokens as they arrive (client-side SSE bridge uses this) */
  stream?: boolean;
}

/** Single non-streaming Stheno completion. 1 retry on transient 5xx/parse errors. */
export async function callStheno(
  userPrompt: string,
  temperature = 0.8,
  maxTokens = 350,
  system?: string
): Promise<string> {
  const key = getAiKey();
  if (!key) throw new Error('AI_API_KEY not set');
  const body = JSON.stringify({
    model: MODEL_ID,
    messages: [
      ...(system ? [{ role: 'system', content: system }] : []),
      { role: 'user', content: userPrompt },
    ],
    temperature,
    max_tokens: maxTokens,
    reasoning_effort: 'none',
    stream: false,
  });

  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(CHAT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body,
      });
      if (!res.ok) {
        const t = await res.text().catch(() => '');
        // 400 often carries a non-JSON upstream body; 429/5xx are transient.
        const transient = res.status === 429 || res.status >= 500 || res.status === 400;
        if (!transient || attempt === 1) {
          throw new Error(`Novita ${res.status}: ${t.slice(0, 200)}`);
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
  throw lastErr instanceof Error ? lastErr : new Error('Novita call failed');
}

export async function callSthenoJson<T>(userPrompt: string): Promise<T | null> {
  try {
    const txt = await callStheno(userPrompt, 0.2, 400, 'You are a JSON-only extraction assistant. Output valid JSON, nothing else.');
    const m = txt.match(/\{[\s\S]*\}/);
    return m ? (JSON.parse(m[0]) as T) : null;
  } catch (e) {
    console.error('[memory] extraction call failed:', e instanceof Error ? e.message : e);
    return null;
  }
}

/**
 * Director mode helper. When the user sends a bare action label with no
 * dialogue of their own ("*her husband say to her*"), they want to watch that
 * role speak. Stheno 8B cannot follow a conditional prompt rule — it always
 * answers as Vey — so the cue is split into its own one-shot call: this
 * produces the third character's single line, which the main call then reads
 * as context and reacts to.
 */
export async function directorLine(userInput: string, characterName: string): Promise<string> {
  const line = await callStheno(
    userInput,
    0.9,
    80,
    `You are a side character the user just cued. Say ONE short line of dialogue, in double quotes, addressed to ${characterName}. No action tags, no narration, no other text.`
  );
  const m = line.match(/"[^"]{2,}"/);
  return m ? m[0] : line.trim().slice(0, 120);
}
