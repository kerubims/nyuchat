import { Prisma } from '@prisma/client';
import { prisma } from './db';
import { retrieveFacts, type Fact } from './memory';
import { callUtilityJson, callUtilityModel, getChatProviderConfig } from './provider';
import { parseLegacyState, parseSceneStateJson, type LegacySceneState } from './sceneState';
import { getSessionRoster, selectPromptCast } from './actors';
import { formatBlocksTranscript, parseSpeakerBlocks } from './chat/speakerParser';
import type { RosterActor, SceneStateV1, SummaryJsonV1 } from './chat/types';

// Working Memory (in-context) = system prompt + retrieved facts + recent N turns + episodic summary.

export const RECENT_TURNS = 8; // Keep 8 turns (16 user+assistant messages) verbatim in-context
const SUMMARY_EVERY = 6; // Compress once this many turns accumulate past summary
const PROMPT_BUDGET_TOKENS = 1300;

export type SceneState = LegacySceneState;

export type ConditionalModuleId =
  | 'concealed_pleasure'
  | 'phone_call'
  | 'new_entrant'
  | 'jealousy'
  | 'interruption';

export interface AssembledContext {
  system: string;
  tailReminder?: string;
  messages: { role: 'system' | 'user' | 'assistant'; content: string }[];
  facts: Fact[];
  summary: string | null;
  summaryJson?: SummaryJsonV1 | null;
  promptVersion: string;
  promptTokenEstimate: number;
  activeNpcIds: string[];
  triggeredModules: ConditionalModuleId[];
  director: boolean;
}

export function estimateTokens(text: string): number {
  return Math.ceil((text || '').length / 4);
}

/** Replace `{{char}}` and `{{user}}` templates without corrupting prose words like "User". */
export function replacePlaceholdersSafe(text: string, charName: string, userName: string): string {
  if (!text) return '';
  return text
    .replace(/\{\{char\}\}/gi, charName)
    .replace(/\{\{user\}\}/gi, userName);
}

/** Normalize character example_dialogue into `[Name]` block format with plain unquoted dialogue. */
export function normalizeExampleDialogue(raw: string, charName: string, userName: string): string {
  const replaced = replacePlaceholdersSafe(raw, charName, userName).trim();
  if (!replaced) return '';
  return replaced
    .replace(/^User:\s*/gim, `[${userName}]\n`)
    .replace(new RegExp(`^${charName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\s*`, 'gim'), `[${charName}]\n`)
    .replace(/\*([^*]+)\*\s*"([^"\n]+)"/g, '*$1*\n$2')
    .replace(/"([^"\n]+)"\s*\*([^*]+)\*/g, '$1\n*$2*')
    .replace(/"([^"\n]+)"/g, '$1')
    .replace(/\*([^*]+)\*[ \t]+([^\s*\n])/g, '*$1*\n$2')
    .replace(/([^\s*:\n])[ \t]+\*([^*]+)\*/g, '$1\n*$2*')
    .trim();
}

function clampToBudget(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return trimmed.slice(0, maxChars).trimEnd() + '…';
}

/** Render structured summary JSON compactly into readable bullets/prose for the prompt. */
export function renderSummaryCompact(
  summaryJson: unknown,
  fallbackProse: string | null
): string {
  if (summaryJson && typeof summaryJson === 'object' && !Array.isArray(summaryJson)) {
    const s = summaryJson as Partial<SummaryJsonV1>;
    if (s.version === 1) {
      const lines: string[] = [];
      if (s.scene) lines.push(s.scene);
      if (s.actors && typeof s.actors === 'object') {
        for (const [id, info] of Object.entries(s.actors)) {
          const label = info.name || id;
          const bits = [info.state, info.wants ? `wants: ${info.wants}` : ''].filter(Boolean);
          if (bits.length) lines.push(`- ${label}: ${bits.join('; ')}`);
        }
      }
      if (Array.isArray(s.secrets) && s.secrets.length) {
        lines.push(`Secrets: ${s.secrets.slice(0, 4).join('; ')}`);
      }
      if (Array.isArray(s.open_threads) && s.open_threads.length) {
        lines.push(`Open threads: ${s.open_threads.slice(0, 4).join('; ')}`);
      }
      if (Array.isArray(s.physical_anchors) && s.physical_anchors.length) {
        lines.push(`Physical anchors: ${s.physical_anchors.slice(0, 5).join('; ')}`);
      }
      if (lines.length > 0) return lines.join('\n');
    }
  }
  return fallbackProse?.trim() || 'No summary yet.';
}

/** Detect conditional modules from scene state and latest user input (plan §4.3). */
export function detectConditionalModules(args: {
  scene: SceneStateV1;
  userInput: string;
  detailedNpcs: RosterActor[];
}): { ids: ConditionalModuleId[]; text: string } {
  const lower = args.userInput.toLowerCase();
  const ids: ConditionalModuleId[] = [];
  const blocks: string[] = [];

  // Concealed-pleasure stuttering
  if (
    /(hide|quiet|pretend|normal|don't let .* hear|trying not to|moan|under the table|under the desk|cover your mouth|stifle)/i.test(
      lower
    ) ||
    (args.scene.phone_call?.status === 'active' && args.scene.phone_call.variant === 'hiding')
  ) {
    ids.push('concealed_pleasure');
    blocks.push(
      '[CONCEALED COMPOSURE]\nKeep the character trying to sound normal: short dialogue breaks, fillers, unfinished words, and brief physical composure slipping inside *asterisks*.'
    );
  }

  // Phone call
  if (
    (args.scene.phone_call && args.scene.phone_call.status !== 'ended') ||
    /(phone rings|calls her|calling|picks up the phone|answers the call|on the phone|speakerphone)/i.test(lower)
  ) {
    ids.push('phone_call');
    const variant = args.scene.phone_call?.variant ?? 'hiding';
    const variantLine =
      variant === 'angry'
        ? 'The caller knows and confronts angrily.'
        : variant === 'sad'
          ? 'The caller knows and sounds hurt.'
          : variant === 'calm'
            ? 'The caller knows and stays calm and accepting.'
            : 'The caller does not know what is happening.';
    blocks.push(
      `[PHONE CALL]\nThe call actually happens; the caller speaks with their own [Name] label. Let the conversation carry across several turns — do not hang up instantly. ${variantLine}`
    );
  }

  // New entrant
  if (
    /(walks in|steps in|opens the door|enters|comes in|walks over|approaches|knocks|arrives|shows up)/i.test(
      lower
    )
  ) {
    ids.push('new_entrant');
    blocks.push(
      '[NEW ENTRANT]\nGive recognition or shock its own beat before explanations or resolution. Keep the entrant present in subsequent turns until they clearly leave.'
    );
  }

  // Jealousy / rivalry
  if (/(jealous|rival|who is that|with her|with him|staring at|ex-|husband|boyfriend|girlfriend)/i.test(lower)) {
    ids.push('jealousy');
    blocks.push(
      '[JEALOUSY / RIVALRY]\nShow jealousy through tight attention, a brief interruption, or one pointed question — never a long speech.'
    );
  }

  // Sales / showroom / security interruption
  const hasServiceRole = args.detailedNpcs.some((n) =>
    /(security|guard|boss|manager|clean|customer|staff|cashier|coworker)/i.test(n.role_label ?? '')
  );
  if (hasServiceRole && /(guard|security|boss|manager|cleaning|customer|door|glass|office|showroom)/i.test(lower)) {
    ids.push('interruption');
    blocks.push(
      '[PRACTICAL INTERRUPTION]\nIf a coworker, guard, boss, or staff member interrupts, give them a practical reason to speak that changes the immediate situation or tension.'
    );
  }

  return { ids, text: blocks.join('\n\n') };
}

function formatActorCard(actor: RosterActor, compact: boolean): string {
  const statusTag = actor.status === 'present' ? 'PRESENT' : actor.status.toUpperCase();
  const rolePart = actor.role_label ? ` — ${actor.role_label}` : '';
  const zonePart = actor.zone ? `, zone: ${actor.zone}` : '';
  const header = `- ${actor.display_name} (${statusTag}${rolePart}${zonePart})`;
  if (compact) return header;

  const details: string[] = [];
  if (actor.relationship) details.push(`rel: ${clampToBudget(actor.relationship, 120)}`);
  if (actor.voice_notes) details.push(`voice: ${clampToBudget(actor.voice_notes, 110)}`);
  if (actor.goal) details.push(`goal: ${clampToBudget(actor.goal, 90)}`);
  if (actor.knowledge_notes) details.push(`knows: ${clampToBudget(actor.knowledge_notes, 110)}`);
  if (actor.persona_snapshot) details.push(`traits: ${clampToBudget(actor.persona_snapshot, 160)}`);
  return details.length > 0 ? `${header}\n  ${details.join(' | ')}` : header;
}

/**
 * Multi-character system prompt following plan §4.2 core template + §4.3 conditional modules,
 * with token-budget trimming (backstory -> key memories -> example dialogue).
 */
export function buildMultiActorSystemPrompt(args: {
  primaryActor: RosterActor;
  primaryCharacter: {
    name: string;
    gender: string;
    persona: string;
    backstory: string;
    key_memories: string;
    scenario: string;
    response_directives: string;
    example_dialogue: string;
  };
  userActor: RosterActor;
  user: { name: string; persona: string; gender?: string; responseStyle?: string };
  detailedNpcs: RosterActor[];
  nearbyOneLiners: RosterActor[];
  scene: SceneStateV1;
  facts: Array<{ raw_fact: string }>;
  summaryText: string;
  conditionalModulesText: string;
}): { system: string; tailReminder: string; tokenEstimate: number } {
  const c = args.primaryCharacter;
  const userName = args.user.name || args.userActor.display_name || 'User';

  const castLines: string[] = [
    `- ${args.primaryActor.display_name} (${args.primaryActor.status.toUpperCase()} — primary character)`,
    ...args.detailedNpcs.map((npc) => formatActorCard(npc, npc.tier === 'background' || npc.tier === 'crowd')),
  ];
  if (args.nearbyOneLiners.length > 0) {
    castLines.push('Nearby / offscreen (do not speak unless entering or called):');
    for (const npc of args.nearbyOneLiners) {
      castLines.push(formatActorCard(npc, true));
    }
  }

  const presentNames = [
    ...(args.primaryActor.status === 'present' || args.primaryActor.status === 'phone'
      ? [args.primaryActor.display_name]
      : []),
    ...args.detailedNpcs
      .filter((n) => n.status === 'present' || n.status === 'phone')
      .map((n) => n.display_name),
  ];

  const actorNameById = new Map<string, string>([
    [args.userActor.id, userName],
    [args.primaryActor.id, args.primaryActor.display_name],
    ...args.detailedNpcs.map((n) => [n.id, n.display_name] as [string, string]),
    ...args.nearbyOneLiners.map((n) => [n.id, n.display_name] as [string, string]),
  ]);

  const positionBits: string[] = [];
  for (const [id, pos] of Object.entries(args.scene.positions)) {
    const nm = actorNameById.get(id);
    if (nm && pos) positionBits.push(`${nm}: ${pos}`);
  }
  if (args.scene.contact) positionBits.push(`contact: ${args.scene.contact}`);

  const anchorBits: string[] = [];
  if (args.scene.props.length) anchorBits.push(`props: ${args.scene.props.slice(0, 6).join(', ')}`);
  if (args.scene.tension) anchorBits.push(`tension: ${args.scene.tension}`);
  if (args.scene.open_threads.length) anchorBits.push(`threads: ${args.scene.open_threads.slice(0, 4).join('; ')}`);

  const factsText = args.facts.length
    ? args.facts.map((x) => `- ${x.raw_fact}`).join('\n')
    : '- (none yet)';

  // Budget-aware character notes (trim backstory -> key_memories -> example_dialogue first)
  let backstoryBudget = 500;
  let memoriesBudget = 360;
  let exampleBudget = 300;
  const personaText = clampToBudget(replacePlaceholdersSafe(c.persona, c.name, userName), 650);
  const scenarioText = clampToBudget(replacePlaceholdersSafe(c.scenario, c.name, userName), 350);
  const directivesText = clampToBudget(replacePlaceholdersSafe(c.response_directives, c.name, userName), 320);

  const assemblePrompt = () => {
    const backstory = backstoryBudget > 0 ? clampToBudget(replacePlaceholdersSafe(c.backstory, c.name, userName), backstoryBudget) : '';
    const memories = memoriesBudget > 0 ? clampToBudget(replacePlaceholdersSafe(c.key_memories, c.name, userName), memoriesBudget) : '';
    const examples = exampleBudget > 0 ? clampToBudget(normalizeExampleDialogue(c.example_dialogue, c.name, userName), exampleBudget) : '';

    const noteParts = [
      `Primary (${c.name}, ${c.gender}): ${personaText}`,
      scenarioText ? `Scenario: ${scenarioText}` : '',
      backstory ? `Backstory: ${backstory}` : '',
      memories ? `Key memories: ${memories}` : '',
      directivesText ? `Tone notes (subordinate to rules above): ${directivesText}` : '',
      examples ? `Voice sample:\n${examples}` : '',
      args.user.gender || args.user.responseStyle
        ? `User (${userName}, ${args.user.gender ?? 'unspecified'}): ${clampToBudget(args.user.persona, 220)}${args.user.responseStyle ? ` | Prefers: ${clampToBudget(args.user.responseStyle, 120)}` : ''}`
        : `User (${userName}): ${clampToBudget(args.user.persona, 220)}`,
    ].filter(Boolean);

    const moduleSection = args.conditionalModulesText ? `\n${args.conditionalModulesText}\n` : '';

    return `You write an interactive adult roleplay scene in English. Every character is an adult, and intimacy is consensual.

[CAST]
User character: ${userName} — controlled only by the user.
Characters you control:
${castLines.join('\n')}
Only characters marked PRESENT or PHONE may speak or act. A character who enters remains present until they clearly leave. Never rename a character or invent a replacement name.

[SCENE]
Location: ${args.scene.location}
Time: ${args.scene.time}
Present: ${presentNames.length ? presentNames.join(', ') : args.primaryActor.display_name}
Current physical positions and contact: ${positionBits.length ? positionBits.join('; ') : 'unspecified'}
Important objects or risks: ${anchorBits.length ? anchorBits.join('; ') : 'none noted'}
Stay inside this scene. Do not change location, clothing, positions, or who is present unless the latest user message or your reply clearly causes that change.

[FORMAT]
Write one block per speaking character:
[Name]
*One small action, if needed.*
Plain spoken dialogue without quotation marks.
The label is exactly [Name] on its own line. Never use a label for an action. Dialogue is plain text, never inside asterisks or quotation marks. Actions go inside *asterisks*. A block contains only that character's action and dialogue. Do not write narration outside a character block. In a one-character scene, still use that character's [Name] label.

[WHO SPEAKS]
Usually only ONE character replies. Add a second only when the user addresses both, the second is physically involved, has a strong immediate reason to interrupt or react, or has just entered. Never make every present character answer every message. Silence is valid. Maximum two speaking characters per reply unless the user explicitly asks everyone to answer.

[TOTAL LENGTH AND PACING]
The whole reply is 25-50 words, including all speakers. With two speakers, each block is shorter.
Advance exactly ONE small beat: notice, hesitate, move slightly closer, touch briefly, confess one thing, ask one question, or react to one physical change. Do not jump stages unless preceding turns earned that step.
Dialogue dominates, about 65-80%. Use one or two short action beats total, interleaved with dialogue. End with a soft question, unfinished thought, choice, or reaction the user can answer. Do not end every reply the same way.

[VOICE AND INITIATIVE]
Keep voices distinct through word choice and rhythm, not catchphrases. Shy characters hesitate and ask. Confident characters are direct. Teasing characters imply. Jealous characters reveal it through attention or one pointed question.
Female characters may initiate with one clear small step: moving closer, holding eye contact, touching a sleeve or hand, asking to stay, admitting attraction, or inviting the next step. Initiative is not instant surrender and does not erase personality. Hesitation is not refusal; a flustered character can be nervous and still clearly want the scene to continue.

[READING THE USER]
Text from the user inside *asterisks* is an action, physical condition, or scene event happening now, not spoken dialogue. React to what the character sees, feels, or hears. Do not comment on the user saying it.
If the user supplies another character's line inside asterisks, treat it as that character speaking now and reply as the other present characters reacting.
Never write ${userName}'s dialogue, thoughts, feelings, decisions, or new actions.

[CONTINUITY]
Answer the latest user message first. Remember names, relationships, clothing, positions, contact, who entered, who can hear, and what was promised or refused. If a third character enters, give shock or recognition its own beat before explanations or resolution. Do not invent a shared past, object, injury, message, or relationship not established.

[ADULT ESCALATION]
When the established scene reaches adult intimacy, be explicit rather than coy or repetitive, keeping one-beat pacing. Escalate through awareness, proximity, permission, touch, reaction, and desire. Do not stall after desire and consent are clear. Do not rush stages merely because the user used an explicit cue.

[ANTI-REPETITION]
Do not reuse the same opening action, sentence, invitation, or closing question from recent replies. Use a specific reaction to this room, object, relationship, or physical position.
${moduleSection}
[MEMORY]
Established facts: ${factsText}
Recent scene summary: ${args.summaryText}
Use memory only when relevant. Never recite facts as a list.

[CHARACTER NOTES]
${noteParts.join('\n')}
Format, speaker, pacing, and user-sovereignty rules above still apply.`;
  };

  let system = assemblePrompt();
  const tailReminder =
    'Reply now as only the character or characters who should speak. Use [Name] blocks, plain dialogue, *asterisk actions*, 25-50 words total, one small beat. React to the user\'s latest action or condition. Never write the user\'s actions or dialogue.';

  // Trim strictly in plan §4.1 order: backstory -> key_memories -> example_dialogue
  if (estimateTokens(system) > PROMPT_BUDGET_TOKENS) {
    backstoryBudget = 160;
    system = assemblePrompt();
  }
  if (estimateTokens(system) > PROMPT_BUDGET_TOKENS) {
    backstoryBudget = 0;
    memoriesBudget = 160;
    system = assemblePrompt();
  }
  if (estimateTokens(system) > PROMPT_BUDGET_TOKENS) {
    memoriesBudget = 0;
    exampleBudget = 0;
    system = assemblePrompt();
  }

  return { system, tailReminder, tokenEstimate: estimateTokens(system) };
}

/** Legacy single-character system prompt (kept for MULTI_ACTOR_MODE=off/shadow sessions). */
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
    ? args.facts.map((x) => `- ${x.raw_fact}`).join('\n')
    : '- (no durable memories retrieved yet)';

  const backstory = replacePlaceholdersSafe(c.backstory, c.name, args.user.name);
  const persona = replacePlaceholdersSafe(c.persona, c.name, args.user.name);
  const keyMemories = replacePlaceholdersSafe(c.key_memories, c.name, args.user.name);
  const scenario = replacePlaceholdersSafe(c.scenario, c.name, args.user.name);
  const responseDirectives = replacePlaceholdersSafe(c.response_directives, c.name, args.user.name);
  const exampleDialogue = normalizeExampleDialogue(c.example_dialogue, c.name, args.user.name);

  const g = (c.gender || '').toLowerCase();
  const isFemale = g.includes('female');
  const isMale = g.includes('male') && !isFemale;
  const pronounHint = isFemale
    ? 'she/her/hers'
    : isMale
      ? 'he/him/his'
      : 'they/them (or she/he matching your character)';
  const actionTargetHint = isMale ? 'him' : 'her';
  const subjCap = isMale ? 'He' : isFemale ? 'She' : 'They';
  const poss = isMale ? 'his' : isFemale ? 'her' : 'their';
  const verbS = isFemale || isMale ? 's' : '';

  return `Adult roleplay scene. You are ${c.name}, roleplaying with ${args.user.name} (user). Never break character, mention AI/instructions, or narrate for ${args.user.name}. If other scene characters enter or are addressed, play them in their own [Name] block too.

[CHARACTER]
Name: ${c.name}
Gender: ${c.gender}
Persona: ${persona}
Backstory: ${backstory}
Key memories:
${keyMemories}
Scenario: ${scenario}
Character notes (tone only — strictly follow [OUTPUT FORMAT] below):
${responseDirectives}
Sample voice (tone only — strictly follow [OUTPUT FORMAT] below):
${exampleDialogue}

[RETRIEVED MEMORY]
${f}

[CURRENT SCENE STATE]
Location: ${args.state.location} | Time: ${args.state.time} | Actors: ${args.state.actors}

[USER PROFILE]
Name: ${args.user.name} | Persona: ${args.user.persona}

[OUTPUT FORMAT]
- Reply in English, 25-50 words total, ONE beat per turn.
- Start every character block with [${c.name}] (or [CharacterName] for another speaking character) on its own line, followed by *action* in asterisks on its own line, then plain spoken dialogue without quotation marks or backticks.
- One beat per turn: give one concrete *action* and one natural spoken response, never multiple stacked mini-scenes or rushing ahead.
- Never mix multiple characters in one block. Only characters directly addressed, involved, or with strong reason to react speak.
- User messages wrapped in *asterisks* are physical actions, touches, or scene events happening right now — never spoken words. React directly to what you feel and see.
- Perspective: User "I/me/my" means ${args.user.name}; "${pronounHint}" in user actions (e.g. *i look at ${actionTargetHint}*) refers to YOU (${c.name}). Address ${args.user.name} as "you"/"your".
- NEVER write actions, thoughts, feelings, or spoken words for ${args.user.name}.

[FORMAT EXAMPLE]
[${c.name}]
*${subjCap} lean${verbS} slightly closer, ${poss} gaze dropping to your lips.*
You keep looking at me like that... are you going to say it, or just keep staring?`;
}

/** Compress older messages into prose (legacy episodic memory). */
export async function compressSummary(
  _sessionId: string,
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
2. CONCRETE SCENE DETAIL — clothing, physical positions, what characters are touching or holding, time of day, named objects.
3. KEY DECISIONS and the emotional state of each character.

Only compress dialogue that repeats a point already covered.`
    : `Summarize this roleplay opening in under 250 words. Plain prose, no headers.

Follow this priority when deciding what to keep, in order:
1. NAMES and RELATIONSHIPS — who is present and how they connect.
2. CONCRETE SCENE DETAIL — clothing, physical positions, what characters are touching or holding, time of day, named objects.
3. KEY DECISIONS and the emotional state of each character.

Only compress dialogue that repeats a point already covered.`;

  const txt = await callUtilityModel(
    `${sys}\n\n${prevSummary ? `EXISTING SUMMARY:\n${prevSummary}\n` : ''}NEW EXCHANGE:\n${transcript}\n\nUpdated summary:`,
    0.3,
    600
  );
  return txt || prevSummary || '';
}

/** Build transcript with resolved speaker names per block for structured summary compression. */
export function buildSpeakerAwareTranscript(
  messages: Array<{
    sender: string;
    content: string;
    blocks?: Array<{ kind: string; raw_label: string | null; content: string; actor_id: string | null }>;
  }>,
  roster: RosterActor[],
  userName: string
): string {
  const actorMap = new Map(roster.map((a) => [a.id, a]));
  return messages
    .map((m) => {
      if (m.sender === 'user') return `${userName}: ${m.content}`;
      if (m.blocks && m.blocks.length > 0) {
        return formatBlocksTranscript(
          m.blocks.map((b) => ({
            kind: b.kind as 'speech' | 'narration' | 'unknown_speech',
            displayName: (b.actor_id && actorMap.get(b.actor_id)?.display_name) || b.raw_label || 'Character',
            content: b.content,
          }))
        );
      }
      const parsed = parseSpeakerBlocks(m.content, roster);
      return formatBlocksTranscript(parsed.blocks);
    })
    .join('\n\n');
}

/**
 * Async structured episodic summary compression (plan §7.2).
 * Runs post-turn (never blocks token streaming), uses speaker-aware transcripts,
 * dual-writes prose `global_summary` + structured `summary_json`, and checkpoints
 * by `summary_upto_seq` with optimistic concurrency on `summary_version`.
 */
export async function maybeCompressSummaryAsync(args: {
  sessionId: string;
  roster: RosterActor[];
  userName: string;
}): Promise<boolean> {
  const session = await prisma.chatSession.findUnique({ where: { id: args.sessionId } });
  if (!session) return false;

  const totalCount = await prisma.chatMessage.count({ where: { chat_session_id: args.sessionId } });
  const keepRecent = RECENT_TURNS * 2;
  if (totalCount <= keepRecent) return false;

  const tailWindow = await prisma.chatMessage.findMany({
    where: { chat_session_id: args.sessionId },
    orderBy: [{ seq: 'desc' }, { created_at: 'desc' }, { id: 'desc' }],
    take: keepRecent,
    select: { seq: true },
  });
  const oldestRecentSeq = tailWindow.reduce(
    (min, m) => (typeof m.seq === 'number' && m.seq < min ? m.seq : min),
    Number.MAX_SAFE_INTEGER
  );
  if (oldestRecentSeq === Number.MAX_SAFE_INTEGER) return false;

  const checkpointSeq = session.summary_upto_seq ?? 0;
  const unsummarized = await prisma.chatMessage.findMany({
    where: {
      chat_session_id: args.sessionId,
      seq: { gt: checkpointSeq, lt: oldestRecentSeq },
    },
    orderBy: [{ seq: 'asc' }, { id: 'asc' }],
    include: { blocks: { orderBy: { ordinal: 'asc' } } },
    take: 40,
  });

  if (unsummarized.length < SUMMARY_EVERY * 2) return false;

  const transcript = buildSpeakerAwareTranscript(unsummarized, args.roster, args.userName);
  const prevSummaryJson = session.summary_json as SummaryJsonV1 | null;
  const startVersion = session.summary_version;

  const prompt = `Update the structured roleplay summary JSON using the NEW EXCHANGE below. Return ONLY valid JSON:
{"version":1,"scene":"concise 1-2 sentence current situation","actors":{"<actor_name>":{"name":"<actor_name>","state":"emotional/physical state","wants":"current goal","knows":["key fact they know"]}},"relationships":["key dynamic"],"decisions":["important decision"],"secrets":["secret and who knows"],"open_threads":["unresolved thread"],"physical_anchors":["clothing/object/position anchor"]}
Keep it concise (under 250 words total across all fields).

${prevSummaryJson ? `PREVIOUS SUMMARY JSON:\n${JSON.stringify(prevSummaryJson)}\n` : session.global_summary ? `PREVIOUS SUMMARY:\n${session.global_summary}\n` : ''}
NEW EXCHANGE:
${transcript.slice(0, 4000)}`;

  const nextJson = await callUtilityJson<SummaryJsonV1>(prompt, { maxTokens: 650 });
  if (!nextJson || typeof nextJson !== 'object') return false;

  const normalizedJson: SummaryJsonV1 = {
    version: 1,
    scene: typeof nextJson.scene === 'string' ? nextJson.scene.slice(0, 400) : '',
    actors: nextJson.actors && typeof nextJson.actors === 'object' ? nextJson.actors : {},
    relationships: Array.isArray(nextJson.relationships) ? nextJson.relationships.slice(0, 8) : [],
    decisions: Array.isArray(nextJson.decisions) ? nextJson.decisions.slice(0, 8) : [],
    secrets: Array.isArray(nextJson.secrets) ? nextJson.secrets.slice(0, 8) : [],
    open_threads: Array.isArray(nextJson.open_threads) ? nextJson.open_threads.slice(0, 8) : [],
    physical_anchors: Array.isArray(nextJson.physical_anchors) ? nextJson.physical_anchors.slice(0, 10) : [],
  };

  const renderedProse = renderSummaryCompact(normalizedJson, session.global_summary);
  const lastSummarized = unsummarized[unsummarized.length - 1];
  if (!lastSummarized || typeof lastSummarized.seq !== 'number') return false;

  const updated = await prisma.chatSession.updateMany({
    where: { id: args.sessionId, summary_version: startVersion },
    data: {
      summary_json: normalizedJson as unknown as Prisma.InputJsonValue,
      summary_version: startVersion + 1,
      summary_upto_seq: lastSummarized.seq,
      summary_upto_msg_id: lastSummarized.id,
      global_summary: renderedProse,
      msg_since_summary: 0,
    },
  });

  return updated.count > 0;
}

/** Build assembled context. Loads only recent window by seq (no full-session load on every request!). */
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
  user: { name: string; persona: string; gender?: string; responseStyle?: string };
  userInput: string;
  multiActor?: boolean;
  actors?: RosterActor[];
  addressedActorIds?: string[];
  excludeMessageIds?: string[];
}): Promise<AssembledContext> {
  const session = await prisma.chatSession.findUniqueOrThrow({ where: { id: args.sessionId } });
  const roster = args.actors ?? (args.multiActor ? await getSessionRoster(args.sessionId) : []);
  const scene = parseSceneStateJson(session.scene_state, session.current_state, roster);

  // Bounded query: only fetch the recent window (+ small buffer for excluded edit/regen suffix)
  const takeWindow = RECENT_TURNS * 2 + (args.excludeMessageIds?.length ?? 0);
  const recentDesc = await prisma.chatMessage.findMany({
    where: {
      chat_session_id: args.sessionId,
      ...(args.excludeMessageIds?.length ? { id: { notIn: args.excludeMessageIds } } : {}),
    },
    orderBy: [{ seq: 'desc' }, { created_at: 'desc' }, { id: 'desc' }],
    take: takeWindow,
  });
  const recent = recentDesc.slice(0, RECENT_TURNS * 2).reverse();

  const presentActorIds = roster
    .filter((a) => a.status === 'present' || a.status === 'phone')
    .map((a) => a.id);

  // Facts retrieval (uses actor-scoped quotas when multiActor is enabled)
  const facts = await retrieveFacts(
    'me',
    args.character.id,
    args.userInput,
    args.sessionId,
    args.multiActor ? 6 : 4,
    args.multiActor ? { presentActorIds, openThreads: scene.open_threads } : undefined
  );

  // Summary is NEVER compressed synchronously on the hot chat path (plan §2.5 #5 & §7.2).
  // Async post-turn summary compression updates summary_json/global_summary/summary_upto_seq.
  const summary = session.global_summary;
  const summaryJson = (session.summary_json as SummaryJsonV1 | null) ?? null;
  const summaryText = renderSummaryCompact(summaryJson, summary);

  const messages: AssembledContext['messages'] = [];
  if (summaryText && summaryText !== 'No summary yet.') {
    messages.push({ role: 'system', content: `[EPISODIC MEMORY SUMMARY]\n${summaryText}` });
  }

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
  const director = !hasOwnWords && /^\s*(\*[^*]+\*\s*)+$/.test(args.userInput.trim());

  if (args.multiActor && roster.length > 0) {
    const primaryActor = roster.find((a) => a.kind === 'primary');
    const userActor = roster.find((a) => a.kind === 'user');
    if (primaryActor && userActor) {
      const cast = selectPromptCast({
        roster,
        scene,
        userInput: args.userInput,
        addressedActorIds: args.addressedActorIds,
      });
      const modules = detectConditionalModules({
        scene,
        userInput: args.userInput,
        detailedNpcs: cast.detailedNpcs,
      });
      const built = buildMultiActorSystemPrompt({
        primaryActor,
        primaryCharacter: args.character,
        userActor,
        user: args.user,
        detailedNpcs: cast.detailedNpcs,
        nearbyOneLiners: cast.nearbyOneLiners,
        scene,
        facts,
        summaryText,
        conditionalModulesText: modules.text,
      });
      return {
        system: built.system,
        tailReminder: built.tailReminder,
        messages,
        facts,
        summary,
        summaryJson,
        promptVersion: 'multi-v1',
        promptTokenEstimate: built.tokenEstimate,
        activeNpcIds: cast.detailedNpcs.map((n) => n.id),
        triggeredModules: modules.ids,
        director,
      };
    }
  }

  const legacyState = parseLegacyState(session.current_state);
  const system = buildSystemPrompt({ ...args, facts, state: legacyState, director });
  return {
    system,
    messages,
    facts,
    summary,
    summaryJson,
    promptVersion: 'legacy-v1',
    promptTokenEstimate: estimateTokens(system),
    activeNpcIds: [],
    triggeredModules: [],
    director,
  };
}

export const MODEL_ID = getChatProviderConfig().modelId;
export { SUMMARY_EVERY };
