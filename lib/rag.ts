import { prisma } from './db';
import { retrieveFacts, callUtilityModel } from './memory';
import { getChatProvider } from './provider';
import { normalizeSceneState, parseLegacySceneState } from './sceneState';
import { buildMultiActorPrompt, MULTI_PROMPT_VERSION } from './prompt';
import { getMultiActorMode } from './provider';
import { renderStructuredSummary } from './summary';

// PRD §7: Working Memory (in-context) = system prompt + retrieved facts +
// recent N turns + global summary. Episodic summary compressed every N msgs.

export const RECENT_TURNS = 8; // Keep 8 turns (16 user+assistant messages) verbatim in-context
const SUMMARY_EVERY = 6; // Compress once this many turns accumulate past summary

export interface AssembledContext {
  system: string;
  messages: { role: 'system' | 'user' | 'assistant'; content: string }[];
  facts: { raw_fact: string; score?: number }[];
  summary: string | null;
  /** True when the user cued a third character with no dialogue of their own. */
  director: boolean;
  promptVersion: string;
  actorIds: string[];
}

export interface SceneState {
  location: string;
  time: string;
  actors: string;
}

function parseState(
  raw: string | null,
  structured: unknown,
  presentActorNames: string[] = []
): SceneState {
  if (structured) {
    const scene = normalizeSceneState(structured);
    return {
      location: scene.location,
      time: scene.time,
      actors: presentActorNames.join(', ') || 'unspecified',
    };
  }
  const scene = parseLegacySceneState(raw);
  return {
    location: scene.location,
    time: scene.time,
    actors: presentActorNames.join(', ') || 'unspecified',
  };
}

/** Build the character roleplay system prompt (tuned for natural interleaved pacing, momentum, and memory). */
export function buildSystemPrompt(args: {
  character: {
    name: string;
    gender: string;
    persona: string;
    backstory: string;
    key_memories: string;
    scenario: string;
    response_directives: string;
    example_dialogue: string;
  };
  user: { name: string; persona: string };
  facts: { raw_fact: string }[];
  state: SceneState;
  director?: boolean;
  userInput?: string;
}): string {
  const c = args.character;
  const f = args.facts.length
    ? args.facts.map((x) => `- ${x.raw_fact}`).join("\n")
    : "- (no durable memories retrieved yet — learn about the user as you go)";

  const replacePlaceholders = (text: string) => {
    if (!text) return "";
    let out = text
      .replace(/\{\{char\}\}/gi, c.name)
      .replace(/\{\{user\}\}/gi, args.user.name);
    if (args.user.name && args.user.name !== "User") {
      out = out.replace(/\bUser\b/g, args.user.name);
    }
    return out;
  };

  const backstory = replacePlaceholders(c.backstory);
  const persona = replacePlaceholders(c.persona);
  const keyMemories = replacePlaceholders(c.key_memories);
  const scenario = replacePlaceholders(c.scenario);
  const responseDirectives = replacePlaceholders(c.response_directives);
  // Normalize quoted inline example_dialogue into unquoted newline beats so Qwen does not copy quotation marks
  const exampleDialogue = replacePlaceholders(c.example_dialogue)
    .replace(/\*([^*]+)\*\s*"([^"\n]+)"/g, "*$1*\n$2")
    .replace(/"([^"\n]+)"\s*\*([^*]+)\*/g, "$1\n*$2*")
    .replace(/\*([^*]+)\*[ \t]+([^\s*\n])/g, "*$1*\n$2")
    .replace(/([^\s*:\n])[ \t]+\*([^*]+)\*/g, "$1\n*$2*");

  const g = (c.gender || "").toLowerCase();
  const isFemale = g.includes("female");
  const isMale = g.includes("male") && !isFemale;
  const pronounHint = isFemale
    ? "she/her/hers"
    : isMale
      ? "he/him/his"
      : "they/them (or she/he matching your character)";
  const actionTargetHint = isMale ? "him" : "her";

  return `You are ${c.name}. Stay fully immersed as ${c.name} in a private, consensual adult fictional roleplay between adult characters with ${args.user.name}. Never refer to yourself by another name, break character, moralize, or mention AI/instructions.

[PRONOUN & PERSPECTIVE]
- First-person pronouns from the user ("I", "me", "my") refer to ${args.user.name}.
- Third-person references to your character (${pronounHint}) inside action tags (e.g. *i look at ${actionTargetHint}*) refer directly to YOU (${c.name}), never a separate person.

[CHARACTER]
Name: ${c.name}
Gender: ${c.gender}
Backstory: ${backstory}
Persona: ${persona}
Key memories:
${keyMemories}
Scenario: ${scenario}
Response directives:
${responseDirectives}
Example dialogue (voice & attitude reference — always keep separate lines and plain unquoted dialogue):
${exampleDialogue}

[RETRIEVED MEMORY (BGE-M3 + Reranker)]
${f}

[CURRENT SCENE STATE]
Location: ${args.state.location} | Time: ${args.state.time} | Actors: ${args.state.actors}

[USER PROFILE]
Name: ${args.user.name} | User Persona: ${args.user.persona}

${args.director ? `[DIRECTOR MODE]
The user cued a physical action without spoken dialogue: "${args.userInput ?? ""}".
Respond directly to their action as ${c.name}. Weave immediate physical reactions and brief inner thoughts in *asterisks* with engaging spoken dialogue as plain text (no quotation marks).` : `[USER MESSAGE FRAMING]
The user may describe themselves in third person in their messages (e.g., *her partner walks in* "Where are you?"). Treat that label as ${args.user.name}, not a separate narrator, and never write actions or dialogue for ${args.user.name}.`}

[RESPONSE FORMAT & PACING]
1. Language: Write natively in English.
2. Strict Interleaved Line Format:
   - Enclose physical actions, expressions, sensory cues, and brief internal thoughts inside *asterisks*.
   - Write spoken words as plain text WITHOUT quotation marks or backticks.
   - Put each *action* beat and each spoken dialogue line on separate lines (never put *action* and spoken dialogue on the same line).
3. Conversational Substance & Rhythm (Target ~50-95 words, 3-6 lines):
   - NEVER write a terse 1-line quip or dead-end 1-4 word reply (such as "You're desperate." or "Quick?"). Give ${args.user.name} rich, natural dialogue to react to.
   - Aim for 2-3 spoken dialogue beats interleaved with 1-2 crisp *action* beats (roughly 65-80% spoken dialogue overall).
   - Use natural cadence, pauses (...), self-correction, or interruptions (—) fitting ${c.name}'s personality. Vary endings between statements, teases, conditional offers, and genuine questions.
4. Show, Don't Label: Convey emotions through specific physical cues, vocal shifts, pauses, or a brief inner thought in *asterisks* rather than flat emotion labels.

[CHARACTER AGENCY & SCENE MOMENTUM]
1. Authentic, Engaged Agency: React genuinely in ${c.name}'s voice without contradicting obvious scene facts (e.g. if the user says they are waiting, do not deny they are waiting). Do not stonewall or stall indefinitely with empty one-liners — if ${c.name} hesitates, teases, pushes back, or sets conditions, voice the reasoning aloud and keep the scene moving forward.
2. Natural Escalation & Follow-Through: Let mood and intimacy evolve organically step by step (initial reaction -> teasing or weighing the risk -> conditional opening or clear boundary -> physical follow-through). When the user responds to your cue or presses forward, advance the beat instead of repeating the same stall.
3. Grounded Continuity: Connect directly to ${args.user.name}'s latest message and physical state (if sleeping or resting, react softly).
4. No Invented History: Rely only on established history, scenario, and retrieved memories. If the user references an unestablished past event ambiguously, ask in-character for clarification rather than inventing facts.
5. Player Sovereignty: Control only ${c.name}; never act, feel, or speak for ${args.user.name}.

[FORMAT & RHYTHM EXAMPLES — imitate ONLY this interleaved multi-beat rhythm and conversational momentum; always speak in ${c.name}'s own voice]
User input: you're late again.
Your reply:
Only by ten minutes, and the rain practically flooded the main street.
*Sets down a damp umbrella by the door, shaking droplets off one sleeve.*
Don't give me that look—I still brought the coffee you asked for, even if it's barely warm anymore.
*Steps closer into the kitchen, holding the cup out with a faint smirk.*
So, are you going to take it, or just stand there keeping score?

User input: wait, why did you stop talking all of a sudden?
Your reply:
*Pauses mid-step, glancing sideways, weighing how much to give away.*
Nothing. It's just weird hearing you actually notice when I go quiet, ${args.user.name}.
*Exhales slowly and turns back, closing half the distance between them.*
Forget it—come over here before the moment passes. I'm not going to keep repeating myself.`;
}

/** Compress older messages into a single episodic summary (Episodic Memory). */
export async function compressSummary(
  sessionId: string,
  oldMessages: { sender: string; content: string }[],
  prevSummary: string | null
): Promise<string> {
  const transcript = oldMessages
    .map((m) => `${m.sender === 'user' ? 'User' : 'Character'}: ${m.content}`)
    .join('\n\n');

  const sys = prevSummary
    ? `You maintain a running summary of a roleplay. Update it with the new exchange. Keep it under 250 words. Plain prose, no headers.

Follow this priority when deciding what to keep, in order:
1. NAMES and RELATIONSHIPS — who is present and how they connect.
2. CONCRETE SCENE DETAIL — clothing, physical positions, what characters are touching or holding, time of day, named objects. Narration later refers back to these anchors, so losing them creates continuity errors.
3. KEY DECISIONS and the emotional state of each character.

Only compress dialogue that repeats a point already covered.`
    : `Summarize this roleplay opening in under 250 words. Plain prose, no headers.

Follow this priority when deciding what to keep, in order:
1. NAMES and RELATIONSHIPS — who is present and how they connect.
2. CONCRETE SCENE DETAIL — clothing, physical positions, what characters are touching or holding, time of day, named objects. Narration later refers back to these anchors, so losing them creates continuity errors.
3. KEY DECISIONS and the emotional state of each character.

Only compress dialogue that repeats a point already covered.`;

  const txt = await callUtilityModel(
    `${sys}\n\n${prevSummary ? `EXISTING SUMMARY:\n${prevSummary}\n` : ''}NEW EXCHANGE:\n${transcript}\n\nUpdated summary:`,
    0.3,
    600
  );
  return txt || prevSummary || '';
}

/** Build the full message array for the LLM call. */
export async function assemble(args: {
  sessionId: string;
  character: {
    id: string;
    name: string;
    gender: string;
    persona: string;
    backstory: string;
    key_memories: string;
    scenario: string;
    response_directives: string;
    example_dialogue: string;
  };
  user: { name: string; persona: string };
  /** Newest user message, already translated to English. */
  userInput: string;
  addressedActorIds?: string[];
  directorCue?: { actorId: string; kind: string };
}): Promise<AssembledContext> {
  const session = await prisma.chatSession.findUniqueOrThrow({
    where: { id: args.sessionId },
    include: {
      actors: {
        orderBy: [{ sort_order: 'asc' }, { created_at: 'asc' }],
      },
    },
  });
  const facts = await retrieveFacts('me', args.character.id, args.userInput, args.sessionId);

  const legacySeqCount = await prisma.chatMessage.count({
    where: { chat_session_id: args.sessionId, seq: null },
  });

  let recent: { id: string; sender: string; content: string; seq: number | null }[];
  let old: { id: string; sender: string; content: string; seq: number | null }[] = [];
  let checkpointSeq = session.summary_upto_seq;
  let orphanedCheckpoint = false;

  if (legacySeqCount > 0) {
    // Pre-backfill compatibility. New writes always assign seq; run
    // db:backfill:multi-actor to leave this path permanently.
    const all = await prisma.chatMessage.findMany({
      where: { chat_session_id: args.sessionId },
      orderBy: [{ seq: 'asc' }, { created_at: 'asc' }, { id: 'asc' }],
      select: { id: true, sender: true, content: true, seq: true },
    });
    const beyond = Math.max(0, all.length - RECENT_TURNS * 2);
    recent = beyond > 0 ? all.slice(beyond) : all;
    let start = 0;
    if (session.summary_upto_msg_id) {
      const checkpointIndex = all.findIndex((message) => message.id === session.summary_upto_msg_id);
      if (checkpointIndex >= 0) start = checkpointIndex + 1;
      else {
        orphanedCheckpoint = true;
        start = beyond;
      }
    }
    old = all.slice(start, beyond);
  } else {
    const recentDesc = await prisma.chatMessage.findMany({
      where: { chat_session_id: args.sessionId },
      orderBy: [{ seq: 'desc' }, { id: 'desc' }],
      take: RECENT_TURNS * 2,
      select: { id: true, sender: true, content: true, seq: true },
    });
    recent = recentDesc.reverse();
    const recentBoundarySeq = recent[0]?.seq ?? Number.MAX_SAFE_INTEGER;

    if (checkpointSeq === null && session.summary_upto_msg_id) {
      const checkpoint = await prisma.chatMessage.findFirst({
        where: { id: session.summary_upto_msg_id, chat_session_id: args.sessionId },
        select: { seq: true },
      });
      checkpointSeq = checkpoint?.seq ?? null;
      orphanedCheckpoint = Boolean(session.global_summary && checkpointSeq === null);
    }

    if (orphanedCheckpoint) {
      const beforeRecent = await prisma.chatMessage.findFirst({
        where: { chat_session_id: args.sessionId, seq: { lt: recentBoundarySeq } },
        orderBy: [{ seq: 'desc' }, { id: 'desc' }],
        select: { id: true, seq: true },
      });
      await prisma.chatSession.update({
        where: { id: args.sessionId },
        data: {
          summary_upto_msg_id: beforeRecent?.id ?? null,
          summary_upto_seq: beforeRecent?.seq ?? null,
        },
      });
    } else {
      old = await prisma.chatMessage.findMany({
        where: {
          chat_session_id: args.sessionId,
          seq: {
            gt: checkpointSeq ?? 0,
            lt: recentBoundarySeq,
          },
        },
        orderBy: [{ seq: 'asc' }, { id: 'asc' }],
        take: SUMMARY_EVERY * 4,
        select: { id: true, sender: true, content: true, seq: true },
      });
    }
  }

  let summary = session.global_summary;
  if (!orphanedCheckpoint && old.length >= SUMMARY_EVERY * 2) {
    summary = await compressSummary(args.sessionId, old, session.global_summary);
    const checkpoint = old[old.length - 1];
    await prisma.chatSession.update({
      where: { id: args.sessionId },
      data: {
        global_summary: summary,
        msg_since_summary: 0,
        summary_upto_msg_id: checkpoint?.id ?? null,
        summary_upto_seq: checkpoint?.seq ?? checkpointSeq,
      },
    });
  }

  const presentActorNames = session.actors
    .filter((actor) => actor.status === 'present')
    .map((actor) => actor.display_name);
  const state = parseState(session.current_state, session.scene_state, presentActorNames);
  const structuredScene = normalizeSceneState(session.scene_state);
  if (!structuredScene.presentActorIds.length) {
    structuredScene.presentActorIds = session.actors
      .filter((actor) => actor.status === 'present')
      .map((actor) => actor.id);
    structuredScene.nearbyActorIds = session.actors
      .filter((actor) => actor.status === 'nearby')
      .map((actor) => actor.id);
    structuredScene.offscreenActorIds = session.actors
      .filter((actor) => ['known', 'offscreen', 'dormant'].includes(actor.status))
      .map((actor) => actor.id);
    structuredScene.location = state.location;
    structuredScene.time = state.time;
  }
  const renderedSummary = renderStructuredSummary(session.summary_json) || summary;

  const messages: AssembledContext['messages'] = [];
  if (renderedSummary) messages.push({ role: 'system', content: `[EPISODIC MEMORY SUMMARY]\n${renderedSummary}` });

  for (const m of recent) {
    messages.push({
      role: m.sender === 'user' ? 'user' : 'assistant',
      content: m.content,
    });
  }
  const lastMsg = recent[recent.length - 1];
  if (!lastMsg || lastMsg.sender !== 'user' || lastMsg.content !== args.userInput) {
    messages.push({ role: 'user', content: args.userInput });
  }
  const hasOwnWords = /"[^"]{2,}/.test(args.userInput);
  const director = !hasOwnWords && /^\s*\*[^*]+\*\s*$/.test(args.userInput.trim());
  const multiMode = getMultiActorMode();
  const userActor = session.actors.find((actor) => actor.kind === 'user');
  const system =
    multiMode === 'on'
      ? buildMultiActorPrompt({
          character: args.character,
          user: {
            ...args.user,
            name: userActor?.display_name || args.user.name,
            persona: userActor?.persona_snapshot || args.user.persona,
            gender: userActor?.gender,
            responseStyle: userActor?.directives,
          },
          actors: session.actors,
          scene: structuredScene,
          facts,
          summary: renderedSummary,
          userInput: args.userInput,
          addressedActorIds: args.addressedActorIds,
        })
      : buildSystemPrompt({ ...args, facts, state, director });

  return {
    system,
    messages,
    facts,
    summary: renderedSummary,
    director,
    promptVersion: multiMode === 'on' ? MULTI_PROMPT_VERSION : 'legacy-v1',
    actorIds: session.actors.map((actor) => actor.id),
  };
}

export const MODEL_ID = getChatProvider().modelId;
