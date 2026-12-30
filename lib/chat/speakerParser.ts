import { isSpeakerLabel, resolveSpeakerActor } from './speakerIdentity';
import type {
  ParseSpeakerOptions,
  RosterActor,
  SpeakerBlock,
  SpeakerParseResult,
} from './types';

export const SPEAKER_PARSER_VERSION = 1;
const MAX_LABEL_LENGTH = 64;
const LABEL_LINE = /^\s*\[([^\]\n]{1,64})\]\s*(.*)$/;

interface RawSegment {
  rawLabel: string | null;
  lines: string[];
}

function trimBlankEdges(lines: string[]): string {
  const copy = [...lines];
  while (copy.length && copy[0].trim() === '') copy.shift();
  while (copy.length && copy[copy.length - 1].trim() === '') copy.pop();
  return copy.join('\n').trim();
}

function splitSegments(raw: string, streaming: boolean): RawSegment[] {
  let text = raw.replace(/\r\n?/g, '\n');

  if (streaming && text && !text.endsWith('\n')) {
    const lastBreak = text.lastIndexOf('\n');
    const tail = text.slice(lastBreak + 1);
    // Hold a possible label until enough of the line has arrived to classify it.
    if (/^\s*\[[^\]\n]{0,64}$/.test(tail) && tail.length <= MAX_LABEL_LENGTH + 2) {
      text = lastBreak >= 0 ? text.slice(0, lastBreak + 1) : '';
    }
  }

  const segments: RawSegment[] = [];
  let current: RawSegment | null = null;

  for (const line of text.split('\n')) {
    const match = line.match(LABEL_LINE);
    if (match && isSpeakerLabel(match[1])) {
      current = { rawLabel: match[1].trim(), lines: [] };
      segments.push(current);
      if (match[2].trim()) current.lines.push(match[2]);
      continue;
    }

    if (!current) {
      current = { rawLabel: null, lines: [] };
      segments.push(current);
    }
    current.lines.push(line);
  }

  return segments.filter((segment) => trimBlankEdges(segment.lines).length > 0);
}

function actorById(actors: RosterActor[], id?: string | null): RosterActor | null {
  if (!id) return null;
  return actors.find((actor) => actor.id === id) ?? null;
}

export function parseSpeakerBlocks(
  raw: string,
  options: ParseSpeakerOptions = {}
): SpeakerParseResult {
  const actors = options.actors ?? [];
  const primary =
    actorById(actors, options.primaryActorId) ??
    actors.find((actor) => actor.kind === 'primary') ??
    null;
  const user =
    actorById(actors, options.userActorId) ??
    actors.find((actor) => actor.kind === 'user') ??
    null;
  const fallback = actorById(actors, options.fallbackActorId) ?? primary;
  const segments = splitSegments(raw, Boolean(options.streaming));
  const hasLabels = segments.some((segment) => segment.rawLabel);
  const unknownLabels: string[] = [];
  let invalidUserBlock = false;

  const unmerged: SpeakerBlock[] = segments.map((segment) => {
    const content = trimBlankEdges(segment.lines);

    if (!segment.rawLabel) {
      if (!hasLabels && fallback) {
        return {
          ordinal: 0,
          kind: 'speech',
          actorId: fallback.id,
          displayName: fallback.displayName,
          rawLabel: null,
          content,
          diagnostics: { fallbackPrimary: true },
        };
      }
      return {
        ordinal: 0,
        kind: 'narration',
        actorId: null,
        displayName: null,
        rawLabel: null,
        content,
        diagnostics: { preamble: hasLabels },
      };
    }

    const actor = resolveSpeakerActor(segment.rawLabel, actors);
    if (actor && user && actor.id === user.id) {
      invalidUserBlock = true;
      return {
        ordinal: 0,
        kind: 'narration',
        actorId: null,
        displayName: segment.rawLabel,
        rawLabel: segment.rawLabel,
        content,
        diagnostics: { invalidUserBlock: true },
      };
    }

    if (actor) {
      return {
        ordinal: 0,
        kind: 'speech',
        actorId: actor.id,
        displayName: actor.displayName,
        rawLabel: segment.rawLabel,
        content,
        diagnostics: {},
      };
    }

    if (!unknownLabels.includes(segment.rawLabel)) unknownLabels.push(segment.rawLabel);
    return {
      ordinal: 0,
      kind: 'unknown_speech',
      actorId: null,
      displayName: segment.rawLabel,
      rawLabel: segment.rawLabel,
      content,
      diagnostics: { unknownLabel: true },
    };
  });

  const blocks: SpeakerBlock[] = [];
  for (const block of unmerged) {
    const previous = blocks[blocks.length - 1];
    const sameSpeaker =
      previous &&
      previous.kind === block.kind &&
      previous.actorId === block.actorId &&
      previous.displayName === block.displayName;
    if (sameSpeaker) {
      previous.content = `${previous.content}\n${block.content}`;
      previous.diagnostics = { ...previous.diagnostics, ...block.diagnostics };
    } else {
      blocks.push({ ...block });
    }
  }
  blocks.forEach((block, index) => {
    block.ordinal = index;
  });

  const speechBlocks = blocks.filter((block) => block.kind !== 'narration');
  const labeledSpeech = speechBlocks.filter((block) => block.rawLabel);
  const speakerActorIds = [
    ...new Set(
      blocks
        .map((block) => block.actorId)
        .filter((actorId): actorId is string => Boolean(actorId))
    ),
  ];

  return {
    blocks,
    labelCoverage: speechBlocks.length ? labeledSpeech.length / speechBlocks.length : 0,
    unknownLabels,
    invalidUserBlock,
    speakerActorIds,
  };
}

export class IncrementalSpeakerParser {
  private raw = '';

  constructor(private readonly options: ParseSpeakerOptions = {}) {}

  push(chunk: string): SpeakerParseResult {
    this.raw += chunk;
    return parseSpeakerBlocks(this.raw, { ...this.options, streaming: true });
  }

  finish(): SpeakerParseResult {
    return parseSpeakerBlocks(this.raw, { ...this.options, streaming: false });
  }

  get text(): string {
    return this.raw;
  }
}
