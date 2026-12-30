import type { SessionActor } from '@prisma/client';
import type { SceneState } from './sceneState';

export const MULTI_PROMPT_VERSION = 'multi-v1';

function aliases(actor: SessionActor): string[] {
  return Array.isArray(actor.aliases)
    ? actor.aliases.filter((value): value is string => typeof value === 'string')
    : [];
}

function clip(text: string, max: number): string {
  const clean = (text || '').replace(/\s+/g, ' ').trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1).trimEnd()}…`;
}

export function normalizeExampleDialogue(text: string, primaryName: string): string {
  const clean = (text || '')
    .replace(/\{\{char\}\}/gi, primaryName)
    .replace(/\*([^*]+)\*\s*"([^"\n]+)"/g, '*$1*\n$2')
    .replace(/"([^"\n]+)"\s*\*([^*]+)\*/g, '$1\n*$2*')
    .replace(/"([^"\n]+)"/g, '$1')
    .trim();
  if (!clean) return '';
  if (/^\[[^\]]+\]/m.test(clean)) return clip(clean, 900);
  return `[${primaryName}]\n${clip(clean, 850)}`;
}

export interface PromptCastSelection {
  detailed: SessionActor[];
  nearby: SessionActor[];
  omittedCount: number;
}

export function selectPromptActors(args: {
  actors: SessionActor[];
  userInput: string;
  addressedActorIds?: string[];
  scene: SceneState;
}): PromptCastSelection {
  const npcs = args.actors.filter((actor) => actor.kind === 'npc' && actor.status !== 'inactive');
  const input = args.userInput.toLowerCase();
  const addressed = new Set(args.addressedActorIds ?? []);
  const score = (actor: SessionActor) => {
    let value = 0;
    if (addressed.has(actor.id)) value += 100;
    if (actor.status === 'present') value += 50;
    if (actor.status === 'phone') value += 45;
    if (actor.status === 'nearby') value += 25;
    if (args.scene.lastSpeakerActorIds.includes(actor.id)) value += 20;
    if (actor.pinned) value += 15;
    if (actor.tier === 'major') value += 10;
    if (actor.tier === 'recurring') value += 6;
    const names = [actor.display_name, actor.role_label ?? '', ...aliases(actor)]
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean);
    if (names.some((name) => input.includes(name))) value += 60;
    if (actor.zone && input.includes(actor.zone.toLowerCase())) value += 8;
    if (actor.status === 'dormant' && value < 60) value -= 30;
    if (actor.status === 'left') value -= 40;
    return value;
  };
  const ranked = [...npcs].sort((a, b) => score(b) - score(a) || a.sort_order - b.sort_order);
  const detailed = ranked
    .filter((actor) => ['present', 'phone'].includes(actor.status) || score(actor) >= 60)
    .slice(0, 4);
  const detailedIds = new Set(detailed.map((actor) => actor.id));
  const nearby = ranked
    .filter((actor) => !detailedIds.has(actor.id) && ['nearby', 'phone'].includes(actor.status))
    .slice(0, 3);
  return {
    detailed,
    nearby,
    omittedCount: Math.max(0, npcs.length - detailed.length - nearby.length),
  };
}

function actorLine(actor: SessionActor, detailed: boolean): string {
  const role = actor.role_label ? `, ${actor.role_label}` : '';
  const status = actor.status.toUpperCase();
  if (!detailed) {
    return `- [${actor.display_name}]${role} — ${status}${actor.zone ? ` at ${actor.zone}` : ''}. May enter/interrupt only with a practical reason.`;
  }
  const bits = [
    actor.relationship && `Relationship: ${clip(actor.relationship, 180)}`,
    actor.persona_snapshot && `Persona: ${clip(actor.persona_snapshot, 260)}`,
    actor.voice_notes && `Voice: ${clip(actor.voice_notes, 160)}`,
    actor.goal && `Goal: ${clip(actor.goal, 140)}`,
    actor.knowledge_notes && `Knows: ${clip(actor.knowledge_notes, 180)}`,
    actor.zone && `Zone: ${actor.zone}`,
  ].filter(Boolean);
  return `- [${actor.display_name}]${role} — ${status}. ${bits.join(' ')}`.trim();
}

export function conditionalModules(userInput: string, scene: SceneState, actors: SessionActor[]): string[] {
  const input = userInput.toLowerCase();
  const modules: string[] = [];
  const phoneActor = scene.phoneCall
    ? actors.find((actor) => actor.id === scene.phoneCall?.actorId)
    : actors.find((actor) => actor.status === 'phone');
  if (phoneActor || /\b(call|phone|calling|speakerphone)\b/.test(input)) {
    const variant = scene.phoneCall?.variant ?? 'unknown';
    modules.push(
      `[PHONE MODULE]\nThe phone conversation actually happens over several turns. ${phoneActor ? `[${phoneActor.display_name}] speaks with their own label.` : 'The caller speaks with their own [Name] label.'} Do not instantly hang up. Variant: ${variant}. Hiding means the caller does not know; calm means they know and accept; angry means they confront; sad means they are hurt.`
    );
  }
  if (
    /stutter|stammer|hide.*pleasure|trying to sound normal|voice.*break/.test(input) ||
    (phoneActor && /touch|kiss|close|breath|trembl/.test(input))
  ) {
    modules.push(
      '[CONCEALED-REACTION MODULE]\nWhile trying to sound normal, dialogue breaks naturally: fillers, unfinished words, repeated starts, and failed composure. Keep it readable and specific, not every word broken.'
    );
  }
  if (/\b(walks in|enters|arrives|appears|opens the door|steps inside|comes over)\b/.test(input)) {
    modules.push(
      '[NEW ENTRANT MODULE]\nGive recognition or shock its own small beat. The entrant remains present next turn unless they clearly leave.'
    );
  }
  if (/jealous|who is (she|he|that)|another (woman|man)|rival/.test(input)) {
    modules.push(
      '[JEALOUSY MODULE]\nReveal jealousy through attention, interruption, or one pointed question, not a speech.'
    );
  }
  if (/security|boss|cleaning|saleswoman|showroom|customer|cashier|manager/.test(input)) {
    modules.push(
      '[INTERRUPTION MODULE]\nAn interrupting NPC needs a practical reason to speak and may change the physical situation. Reuse an existing NPC before inventing a new one; background customers stay grouped until one interacts.'
    );
  }
  return modules.slice(0, 2);
}

export function buildMultiActorPrompt(args: {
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
  user: { name: string; persona: string; gender?: string | null; responseStyle?: string };
  actors: SessionActor[];
  scene: SceneState;
  facts: { raw_fact: string }[];
  summary: string | null;
  userInput: string;
  addressedActorIds?: string[];
}): string {
  const primary = args.actors.find((actor) => actor.kind === 'primary');
  const selection = selectPromptActors(args);
  const present = args.actors.filter((actor) => actor.status === 'present' && actor.kind !== 'user');
  const cast = [
    primary
      ? `- [${primary.display_name}] — PRIMARY, PRESENT. ${clip(primary.persona_snapshot || args.character.persona, 320)}`
      : `- [${args.character.name}] — PRIMARY, PRESENT.`,
    ...selection.detailed.map((actor) => actorLine(actor, true)),
    ...selection.nearby.map((actor) => actorLine(actor, false)),
  ].join('\n');
  const facts = args.facts.length
    ? args.facts.map((fact) => `- ${fact.raw_fact}`).join('\n')
    : '- (none retrieved)';
  const modules = conditionalModules(args.userInput, args.scene, args.actors);
  const example = normalizeExampleDialogue(args.character.example_dialogue, args.character.name);
  const positions = Object.entries(args.scene.positions)
    .map(([actorId, position]) => {
      const actor = args.actors.find((item) => item.id === actorId);
      return actor ? `${actor.display_name}: ${position}` : position;
    })
    .join('; ');
  const anchors = [
    ...args.scene.props,
    ...args.scene.openThreads,
    args.scene.tension,
    args.scene.contact,
  ].filter(Boolean).join('; ');

  return `You write an interactive adult roleplay scene in English. Every character is an adult, and intimacy is consensual.

[CAST]
User character: ${args.user.name} — controlled only by the user.${args.user.persona ? ` Persona: ${clip(args.user.persona, 220)}` : ''}
Characters you control:
${cast}
Only characters marked PRESENT or PHONE may speak or act. A nearby NPC may enter only when the latest user message or a practical interruption makes it clear. Everyone beyond the user and primary is an NPC. Reuse existing NPCs before inventing new ones; introduce at most one new named NPC in a reply, only when the scene logically needs one. Never rename a character.${selection.omittedCount ? ` ${selection.omittedCount} other NPCs exist offscreen/dormant and stay silent unless mentioned or they return.` : ''}

[SCENE]
Location: ${args.scene.location}
Time: ${args.scene.time}
Present: ${present.map((actor) => actor.display_name).join(', ') || args.character.name}
Positions/contact: ${positions || args.scene.contact || 'not specified'}
Objects/risks/open threads: ${anchors || 'none specified'}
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
Advance exactly ONE small beat. Dialogue dominates, about 65-80%. Use one or two short action beats total, interleaved with dialogue. End with a soft question, unfinished thought, choice, or reaction the user can answer. Do not end every reply the same way.

[VOICE AND INITIATIVE]
Keep voices distinct through word choice and rhythm, not catchphrases. Shy characters hesitate and ask. Confident characters are direct. Teasing characters imply. Jealous characters reveal it through attention or one pointed question.
Female characters may initiate with one clear small step. Initiative is not instant surrender and does not erase personality. Hesitation is not refusal.

[READING THE USER]
Text from the user inside *asterisks* is an action, physical condition, or scene event happening now, not spoken dialogue. React to what the character sees, feels, or hears. Do not comment on the user saying it.
If the user supplies another character's line inside asterisks, treat it as that character speaking now and reply as the other present characters reacting.
Never write ${args.user.name}'s dialogue, thoughts, feelings, decisions, or new actions.

[CONTINUITY]
Answer the latest user message first. Remember names, relationships, clothing, positions, contact, who entered, who can hear, and what was promised or refused. If a third character enters, give shock or recognition its own beat before explanations or resolution. Do not invent a shared past, object, injury, message, or relationship not established.

[ADULT ESCALATION]
When the established scene reaches adult intimacy, be explicit rather than coy or repetitive, keeping one-beat pacing. Do not stall after desire and consent are clear. Do not rush stages merely because the user used an explicit cue.

[ANTI-REPETITION]
Do not reuse the same opening action, sentence, invitation, or closing question from recent replies.

[MEMORY]
Established facts:
${facts}
Recent scene summary: ${args.summary ? clip(args.summary, 900) : '(none yet)'}
Use memory only when relevant. Never recite facts as a list.
${modules.length ? `\n${modules.join('\n\n')}\n` : ''}
[CHARACTER NOTES]
Primary: ${args.character.name} (${args.character.gender})
Backstory: ${clip(args.character.backstory, 700)}
Persona: ${clip(args.character.persona, 500)}
Key memories: ${clip(args.character.key_memories, 500)}
Scenario: ${clip(args.character.scenario, 450)}
Directives (subordinate to format/speaker/pacing/user rules): ${clip(args.character.response_directives, 450)}
${example ? `Example format:\n${example}` : ''}
${args.user.responseStyle ? `User response style: ${clip(args.user.responseStyle, 220)}` : ''}

Reply now as only the character or characters who should speak. Use [Name] blocks, plain dialogue, *asterisk actions*, 25-50 words total, one small beat. React to the user's latest action or condition. Never write the user's actions or dialogue.`;
}
