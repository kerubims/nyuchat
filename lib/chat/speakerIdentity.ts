import type { RosterActor } from './types';

const NAME_WORD = /^[\p{L}][\p{L}\p{M}'’.-]*$/u;
const LOWERCASE_PARTICLES = new Set(['de', 'del', 'der', 'di', 'la', 'le', 'van', 'von', 'the', 'of']);
const SENTENCE_STARTERS = new Set(['she', 'he', 'they', 'it', 'i', 'you', 'we', 'her', 'his', 'their']);

export function normalizeSpeakerLabel(label: string): string {
  return label
    .normalize('NFKC')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[’]/g, "'")
    .toLocaleLowerCase();
}

export function isSpeakerLabel(label: string): boolean {
  const trimmed = label.trim().replace(/\s+/g, ' ');
  if (!trimmed || trimmed.length > 40) return false;
  if (/[.!?,;:]/.test(trimmed)) return false;

  const words = trimmed.split(' ');
  if (words.length > 4) return false;
  if (words.length > 1 && SENTENCE_STARTERS.has(words[0].toLocaleLowerCase())) return false;

  return words.every((word) => {
    if (!NAME_WORD.test(word)) return false;
    if (LOWERCASE_PARTICLES.has(word.toLocaleLowerCase())) return true;
    const first = [...word][0];
    return first === first.toLocaleUpperCase() && first !== first.toLocaleLowerCase();
  });
}

export function resolveSpeakerActor(
  label: string,
  actors: RosterActor[] = []
): RosterActor | null {
  const wanted = normalizeSpeakerLabel(label);
  if (!wanted) return null;

  for (const actor of actors) {
    const names = [actor.displayName, actor.roleLabel ?? '', ...(actor.aliases ?? [])];
    if (names.some((name) => normalizeSpeakerLabel(name) === wanted)) return actor;
  }

  return null;
}

export function speakerInitials(displayName: string): string {
  return displayName
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((word) => [...word][0]?.toLocaleUpperCase() ?? '')
    .join('') || '?';
}

export function speakerColorIndex(seed: string, paletteSize = 8): number {
  let hash = 2166136261;
  for (const char of seed) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash) % Math.max(1, paletteSize);
}
