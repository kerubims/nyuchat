import {
  cleanDisplayLabel,
  getPrimaryActor,
  isNameShapedLabel,
  normalizeLabel,
  resolveSpeakerActor,
} from './speakerIdentity';
import {
  BlockKind,
  getColorSeedForName,
  getInitials,
  ParsedBlockDraft,
  RosterActor,
} from './types';

export const PARSER_VERSION = 1;
const MAX_LABEL_HOLD_CHARS = 64;

export interface ParserDiagnostics {
  sawAnyLabel: boolean;
  labelCount: number;
  knownLabelCount: number;
  unknownLabels: string[];
  invalidUserBlock: boolean;
  labelCoverage: number;
}

export interface ParseResult {
  blocks: ParsedBlockDraft[];
  pending: string;
  diagnostics: ParserDiagnostics;
}

interface LineLabelMatch {
  rawLabel: string;
  restOfLine: string;
}

/** Match a `[Name]` label strictly at line start (leading whitespace permitted). */
function matchLineStartLabel(line: string, actors: RosterActor[]): LineLabelMatch | null {
  const m = line.match(/^[ \t]*\[([^\[\]\r\n]{1,60})\](?:[ \t]*:?[ \t]*(.*))?$/);
  if (!m) return null;
  const candidate = m[1];
  const rest = m[2] ?? '';

  // Allow any label that matches an explicit roster actor even if unusual casing/words
  const resolved = resolveSpeakerActor(candidate, actors);
  if (resolved.actor) {
    return { rawLabel: candidate, restOfLine: rest };
  }

  // Otherwise reject bracketed sentences, stage directions, lowercase verbs, etc.
  if (!isNameShapedLabel(candidate)) return null;

  return { rawLabel: candidate, restOfLine: rest };
}

/** Check if an incomplete line buffer (no newline yet) could still become a `[Name]` label. */
function couldBePendingLabel(tail: string): boolean {
  if (!tail || tail.length > MAX_LABEL_HOLD_CHARS) return false;
  const trimmedStart = tail.replace(/^[ \t]+/, '');
  if (!trimmedStart.startsWith('[')) return false;
  if (trimmedStart.includes('\n') || trimmedStart.includes('\r')) return false;
  // Already has closing bracket `]`: wait only if there might be trailing whitespace/colon on same line
  // Actually once `]` is seen we can inspect immediately at line end or flush, unless nothing after `]` yet.
  const closeIdx = trimmedStart.indexOf(']');
  if (closeIdx === -1) {
    // Still inside `[...` — hold back up to MAX_LABEL_HOLD_CHARS
    return true;
  }
  // Has `]` at closeIdx, e.g. `[Maya]` without newline yet: keep holding briefly so same-line content joins cleanly,
  // unless it clearly cannot be a label (contains sentence punctuation inside brackets or too long).
  const inside = trimmedStart.slice(1, closeIdx);
  if (/[.!?*]/.test(inside) || inside.length > 44) return false;
  // If there's already content after `]` on this same line, we can parse the line right away!
  const after = trimmedStart.slice(closeIdx + 1);
  if (after.length > 0 && !/^[ \t:]*$/.test(after)) return false;
  return true;
}

function finalizeContent(s: string): string {
  return s.replace(/^\n+|\n+$/g, '').trim();
}

function canMerge(a: ParsedBlockDraft, b: ParsedBlockDraft): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'narration') return !a.diagnostics.invalidUserBlock && !b.diagnostics.invalidUserBlock;
  if (a.kind === 'speech') return Boolean(a.actorId && a.actorId === b.actorId);
  if (a.kind === 'unknown_speech') {
    return Boolean(a.rawLabel && b.rawLabel && normalizeLabel(a.rawLabel) === normalizeLabel(b.rawLabel));
  }
  return false;
}

function buildBlockFromLabel(
  rawLabel: string,
  actors: RosterActor[],
  primary: RosterActor | null
): { block: ParsedBlockDraft; isKnown: boolean; isUnknown: boolean; isUser: boolean } {
  const cleanedLabel = cleanDisplayLabel(rawLabel);
  const res = resolveSpeakerActor(rawLabel, actors);

  if (res.isUser) {
    // Never falsify history with a model-written user bubble.
    return {
      block: {
        actorId: null,
        ordinal: 0,
        kind: 'narration',
        rawLabel: cleanedLabel,
        displayName: cleanedLabel || 'User',
        avatarUrl: null,
        colorSeed: 'amber',
        initials: '!',
        content: '',
        diagnostics: {
          matchType: res.matchType,
          invalidUserBlock: true,
          reason: 'model_wrote_user_label',
        },
      },
      isKnown: true,
      isUnknown: false,
      isUser: true,
    };
  }

  if (res.actor) {
    return {
      block: {
        actorId: res.actor.id,
        ordinal: 0,
        kind: 'speech',
        rawLabel: cleanedLabel,
        displayName: res.actor.display_name,
        avatarUrl: res.actor.avatar_url,
        colorSeed: res.actor.color_seed || getColorSeedForName(res.actor.display_name, res.actor.kind),
        initials: getInitials(res.actor.display_name),
        content: '',
        diagnostics: {
          matchType: res.matchType,
          displayName: res.actor.display_name,
        },
      },
      isKnown: true,
      isUnknown: false,
      isUser: false,
    };
  }

  // Unknown name-shaped label -> provisional unknown_speech block (never silent primary!)
  const colorSeed = getColorSeedForName(cleanedLabel, 'npc');
  void primary;
  return {
    block: {
      actorId: null,
      ordinal: 0,
      kind: 'unknown_speech',
      rawLabel: cleanedLabel,
      displayName: cleanedLabel,
      avatarUrl: null,
      colorSeed,
      initials: getInitials(cleanedLabel),
      content: '',
      diagnostics: {
        matchType: 'none',
        isProvisional: true,
        displayName: cleanedLabel,
        initials: getInitials(cleanedLabel),
        colorSeed,
        reason: 'unknown_speaker_label',
      },
    },
    isKnown: false,
    isUnknown: true,
    isUser: false,
  };
}

function makePrimaryFallbackBlock(content: string, primary: RosterActor | null): ParsedBlockDraft {
  const displayName = primary?.display_name ?? 'Character';
  return {
    actorId: primary?.id ?? null,
    ordinal: 0,
    kind: 'speech',
    rawLabel: null,
    displayName,
    avatarUrl: primary?.avatar_url ?? null,
    colorSeed: primary?.color_seed ?? 'zinc',
    initials: getInitials(displayName),
    content,
    diagnostics: {
      matchType: 'fallback_primary',
      displayName,
    },
  };
}

function makeNarrationBlock(content: string): ParsedBlockDraft {
  return {
    actorId: null,
    ordinal: 0,
    kind: 'narration',
    rawLabel: null,
    displayName: 'Narration',
    avatarUrl: null,
    colorSeed: 'zinc',
    initials: 'N',
    content,
    diagnostics: {},
  };
}

function parseRawText(raw: string, actors: RosterActor[], isFinal: boolean): ParseResult {
  const normalized = raw.replace(/\r\n/g, '\n');
  const primary = getPrimaryActor(actors);

  let parseable = normalized;
  let pending = '';

  if (!isFinal) {
    const lastNl = normalized.lastIndexOf('\n');
    const tail = lastNl === -1 ? normalized : normalized.slice(lastNl + 1);
    if (couldBePendingLabel(tail)) {
      parseable = lastNl === -1 ? '' : normalized.slice(0, lastNl + 1);
      pending = tail;
    }
  }

  const lines = parseable.split('\n');
  const rawBlocks: ParsedBlockDraft[] = [];
  let current: ParsedBlockDraft | null = null;
  let sawAnyLabel = false;
  let labelCount = 0;
  let knownLabelCount = 0;
  let invalidUserBlock = false;
  const unknownLabels: string[] = [];

  const commitCurrent = () => {
    if (!current) return;
    const text = finalizeContent(current.content);
    if (text) {
      rawBlocks.push({ ...current, content: text });
    }
    current = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const matched = matchLineStartLabel(line, actors);

    if (matched) {
      commitCurrent();
      sawAnyLabel = true;
      labelCount++;
      const built = buildBlockFromLabel(matched.rawLabel, actors, primary);
      if (built.isKnown) knownLabelCount++;
      if (built.isUser) invalidUserBlock = true;
      if (built.isUnknown) {
        const cleaned = cleanDisplayLabel(matched.rawLabel);
        if (!unknownLabels.some((u) => normalizeLabel(u) === normalizeLabel(cleaned))) {
          unknownLabels.push(cleaned);
        }
      }
      current = {
        ...built.block,
        content: matched.restOfLine ? matched.restOfLine : '',
      };
      continue;
    }

    if (current) {
      current.content = current.content ? `${current.content}\n${line}` : line;
    } else {
      // Preamble before the first valid label
      if (line.trim().length > 0) {
        current = makeNarrationBlock(line);
      }
    }
  }

  commitCurrent();

  let finalBlocks: ParsedBlockDraft[];
  if (!sawAnyLabel) {
    // Legacy / solo reply with zero labels falls back to primary actor.
    const combined = finalizeContent(parseable);
    finalBlocks = combined ? [makePrimaryFallbackBlock(combined, primary)] : [];
  } else {
    // Merge consecutive blocks from same speaker (keeping raw text unchanged)
    finalBlocks = [];
    for (const blk of rawBlocks) {
      const prev = finalBlocks[finalBlocks.length - 1];
      if (prev && canMerge(prev, blk)) {
        prev.content = `${prev.content}\n${blk.content}`;
      } else {
        finalBlocks.push({ ...blk });
      }
    }
  }

  // Re-assign contiguous ordinals
  finalBlocks = finalBlocks.map((blk, ordinal) => ({ ...blk, ordinal }));

  const labelCoverage = sawAnyLabel
    ? labelCount > 0
      ? knownLabelCount / labelCount
      : 0
    : finalBlocks.length > 0
      ? 0
      : 1;

  return {
    blocks: finalBlocks,
    pending,
    diagnostics: {
      sawAnyLabel,
      labelCount,
      knownLabelCount,
      unknownLabels,
      invalidUserBlock,
      labelCoverage,
    },
  };
}

/** Batch parser for final server persistence, backfill, and tests. */
export function parseSpeakerBlocks(raw: string, actors: RosterActor[]): ParseResult {
  return parseRawText(raw, actors, true);
}

/**
 * Pure incremental streaming parser. Holds back incomplete line-start `[Name]`
 * labels (capped at 64 chars) across chunk boundaries.
 */
export function createSpeakerStreamParser(actors: RosterActor[]) {
  let buffer = '';
  return {
    push(chunk: string): ParseResult {
      buffer += chunk;
      return parseRawText(buffer, actors, false);
    },
    flush(): ParseResult {
      return parseRawText(buffer, actors, true);
    },
    getRaw(): string {
      return buffer;
    },
    reset(): void {
      buffer = '';
    },
  };
}

/**
 * Trim an incomplete trailing sentence fragment caused by hitting max_tokens,
 * without cutting off `[Name]` headers or properly closed action/dialogue lines.
 */
export function sanitizeIncompleteTrailingSentence(raw: string): string {
  const t = raw.trimEnd();
  if (!t) return t;
  if (/[.!?*'"]$/.test(t)) return t;

  // Never chop a lone `[Name]` header line if there is nothing else yet
  if (/^[ \t]*\[[^\[\]\r\n]+\]\s*$/.test(t)) return t;

  const last = Math.max(t.lastIndexOf('.'), t.lastIndexOf('!'), t.lastIndexOf('?'));
  if (last <= 0) return t;

  // Do not cut before a `[Name]` line header if the text after it is just empty
  let cut = t.slice(0, last + 1);
  const opens = (cut.match(/\*/g) ?? []).length;
  if (opens % 2 !== 0) {
    const star = cut.lastIndexOf('*');
    const before = cut.slice(0, star).trimEnd();
    if (before.length > 0 && /[.!?]$/.test(before)) cut = before;
  }
  return cut;
}

/** Format parsed blocks with explicit speaker names (used by summary, export, chapters). */
export function formatBlocksTranscript(
  blocks: Array<{ kind: BlockKind; displayName: string; content: string }>
): string {
  return blocks
    .map((b) => (b.kind === 'narration' ? b.content : `[${b.displayName}]\n${b.content}`))
    .join('\n\n');
}

/** Helper for block-safe translation: replaces `*action*` spans with indexed placeholders so markup survives. */
export function protectAsterisksForTranslation(text: string): {
  masked: string;
  restore: (translated: string) => string;
} {
  const tokens: string[] = [];
  const masked = text.replace(/\*([^*\n]+)\*/g, (_m, inner: string) => {
    const idx = tokens.length;
    tokens.push(inner);
    return `[[ACT_${idx}]]`;
  });
  return {
    masked,
    restore: (translated: string) =>
      translated.replace(/\[\[\s*ACT_(\d+)\s*\]\]/gi, (_m, numStr: string) => {
        const inner = tokens[Number(numStr)];
        return inner !== undefined ? `*${inner}*` : _m;
      }),
  };
}
