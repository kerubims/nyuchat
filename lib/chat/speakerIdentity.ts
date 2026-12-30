import { ActorKind, RosterActor, stableHash } from './types';

const NON_NAME_SINGLE_WORDS = new Set([
  'narrator',
  'narration',
  'scene',
  'cast',
  'format',
  'memory',
  'context',
  'system',
  'note',
  'notes',
  'sfx',
  'fx',
  'error',
  'warning',
  'action',
  'laughs',
  'laugh',
  'sighs',
  'sigh',
  'gasp',
  'gasps',
  'whisper',
  'whispers',
  'silence',
  'pause',
  'beat',
  'phone',
  'text',
  'thought',
  'thoughts',
  'ooc',
  'end',
  'continue',
  'continues',
  'example',
  'who speaks',
  'reading the user',
  'continuity',
  'adult escalation',
  'anti-repetition',
  'character notes',
  'user profile',
  'current scene state',
  'retrieved memory',
  'output format',
  'format example',
]);

const SENTENCE_STARTERS_LOWER = new Set([
  'she',
  'he',
  'they',
  'her',
  'his',
  'their',
  'the',
  'a',
  'an',
  'this',
  'that',
  'then',
  'after',
  'before',
  'meanwhile',
  'suddenly',
  'quietly',
  'slowly',
  'softly',
  'as',
  'when',
  'while',
  'with',
  'without',
  'looks',
  'smiles',
  'steps',
  'turns',
  'leans',
  'sighs',
  'laughs',
]);

/** Normalize a speaker label for matching against actor names, aliases, and keys. */
export function normalizeLabel(raw: string): string {
  return raw
    .trim()
    .replace(/^\[+|\]+$/g, '')
    .replace(/[:\-–—]+$/g, '')
    .replace(/\s*\([^)]{0,24}\)\s*$/, '') // strip optional parenthetical like "(on phone)" for lookup
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Extract clean display label (preserving casing, stripping outer brackets and trailing colon). */
export function cleanDisplayLabel(raw: string): string {
  return raw
    .trim()
    .replace(/^\[+|\]+$/g, '')
    .replace(/[:]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Determine whether a bracketed token like `[Maya]` or `[Security Guard]` looks like a
 * character speaker label rather than a bracketed sentence/stage direction like
 * `[She steps closer.]`, `[laughs]`, or `[error: timeout]`.
 */
export function isNameShapedLabel(candidate: string): boolean {
  const cleaned = cleanDisplayLabel(candidate);
  if (!cleaned) return false;
  if (cleaned.length > 40) return false;
  if (/[.!?;\n\r*]/.test(cleaned)) return false;
  if (/^\d+$/.test(cleaned)) return false;
  if (/^(sfx|fx|error|note|ooc|system|scene|cast|format|memory)\s*:/i.test(cleaned)) return false;

  const withoutParen = cleaned.replace(/\s*\([^)]{0,24}\)\s*$/, '').trim();
  if (!withoutParen) return false;

  const normalized = normalizeLabel(cleaned);
  if (!normalized || NON_NAME_SINGLE_WORDS.has(normalized)) return false;

  const words = withoutParen.split(/\s+/);
  if (words.length > 4) return false;

  // Reject things like "[She steps closer]" (no period, still a sentence)
  if (words.length >= 3 && SENTENCE_STARTERS_LOWER.has(words[0].toLowerCase())) {
    return false;
  }
  // Reject bare lowercase verb/gerund stage note ("laughs", "sighing")
  if (words.length === 1 && !/^[A-Z]/.test(words[0])) {
    return false;
  }
  // Multi-word labels should only contain name-like characters (letters, digits, apostrophe, hyphen, dot inside title? dots already rejected)
  if (!/^[\p{L}\p{N}'’\- ]+$/u.test(withoutParen)) return false;
  // Require at least one letter
  if (!/\p{L}/u.test(withoutParen)) return false;
  // Require first character of first word to be uppercase (or alphanumeric) to avoid "[she smiles]"
  if (/^[a-z]/.test(words[0])) return false;

  return true;
}

export interface LabelResolution {
  actor: RosterActor | null;
  isUser: boolean;
  matchType: 'display_name' | 'alias' | 'actor_key' | 'none';
}

/** Resolve a raw label against the session roster by display name, alias, or actor key. */
export function resolveSpeakerActor(rawLabel: string, actors: RosterActor[]): LabelResolution {
  const norm = normalizeLabel(rawLabel);
  if (!norm) return { actor: null, isUser: false, matchType: 'none' };

  // Also check literal label without stripping parenthetical
  const normFull = rawLabel
    .trim()
    .replace(/^\[+|\]+$/g, '')
    .replace(/[:]+$/g, '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

  for (const actor of actors) {
    if (normalizeLabel(actor.display_name) === norm || normalizeLabel(actor.display_name) === normFull) {
      return { actor, isUser: actor.kind === 'user', matchType: 'display_name' };
    }
  }

  for (const actor of actors) {
    const aliases = Array.isArray(actor.aliases) ? actor.aliases : [];
    for (const alias of aliases) {
      if (typeof alias === 'string' && (normalizeLabel(alias) === norm || normalizeLabel(alias) === normFull)) {
        return { actor, isUser: actor.kind === 'user', matchType: 'alias' };
      }
    }
  }

  for (const actor of actors) {
    if (actor.actor_key.toLowerCase() === norm || actor.actor_key.toLowerCase() === normFull) {
      return { actor, isUser: actor.kind === 'user', matchType: 'actor_key' };
    }
  }

  // Exact match on first name when unique among roster actors
  const firstNameMatches = actors.filter((a) => {
    const first = normalizeLabel(a.display_name).split(' ')[0];
    return first && first.length >= 2 && first === norm;
  });
  if (firstNameMatches.length === 1) {
    return {
      actor: firstNameMatches[0],
      isUser: firstNameMatches[0].kind === 'user',
      matchType: 'alias',
    };
  }

  // Match literal "user" only if no NPC is named User
  if (norm === 'user') {
    const userActor = actors.find((a) => a.kind === 'user') ?? null;
    if (userActor) return { actor: userActor, isUser: true, matchType: 'actor_key' };
  }

  return { actor: null, isUser: false, matchType: 'none' };
}

/** Generate a stable, unique actor_key inside a session. */
export function makeActorKey(kind: ActorKind, displayName: string, existingKeys: Iterable<string>): string {
  if (kind === 'user') return 'user';
  if (kind === 'primary') return 'primary';

  const used = new Set(Array.from(existingKeys, (k) => k.toLowerCase()));
  const slug =
    normalizeLabel(displayName)
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 28) || `actor-${stableHash(displayName).toString(36).slice(0, 6)}`;

  const base = `npc-${slug}`;
  if (!used.has(base)) return base;
  let i = 2;
  while (used.has(`${base}-${i}`)) i++;
  return `${base}-${i}`;
}

export function getPrimaryActor(actors: RosterActor[]): RosterActor | null {
  return actors.find((a) => a.kind === 'primary') ?? null;
}
