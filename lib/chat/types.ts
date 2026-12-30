export type ActorKind = 'user' | 'primary' | 'npc';

export type ActorTier = 'primary' | 'major' | 'recurring' | 'background' | 'crowd';

export type ActorStatus =
  | 'known'
  | 'nearby'
  | 'present'
  | 'phone'
  | 'offscreen'
  | 'left'
  | 'dormant'
  | 'inactive';

export type PresenceSource = 'seed' | 'user' | 'model' | 'manual' | 'backfill';

export type BlockKind = 'speech' | 'narration' | 'unknown_speech';

export type FactScope = 'user' | 'session' | 'actor_private' | 'shared_scene';

export type MultiActorMode = 'off' | 'shadow' | 'new' | 'all';

export type CostSource = 'provider' | 'estimate' | 'unknown';

export interface RosterActor {
  id: string;
  session_id: string;
  actor_key: string;
  kind: ActorKind;
  tier: ActorTier;
  character_id: string | null;
  display_name: string;
  aliases: string[];
  role_label: string | null;
  gender: string | null;
  pronouns: string | null;
  avatar_url: string | null;
  color_seed: string;
  persona_snapshot: string;
  voice_notes: string;
  relationship: string;
  directives: string;
  status: ActorStatus;
  zone: string | null;
  goal: string;
  knowledge_notes: string;
  pinned: boolean;
  mention_count: number;
  speech_count: number;
  presence_source: PresenceSource;
  confidence: number;
  sort_order: number;
  first_seen_seq: number | null;
  last_seen_seq: number | null;
}

export interface SceneStateV1 {
  version: 1;
  location: string;
  time: string;
  present_actor_ids: string[];
  offscreen_actor_ids: string[];
  positions: Record<string, string>;
  clothing: Record<string, string>;
  props: string[];
  contact: string | null;
  tension: string | null;
  open_threads: string[];
  phone_call: {
    actor_id: string | null;
    actor_name: string;
    variant: 'hiding' | 'calm' | 'angry' | 'sad' | 'neutral';
    status: 'ringing' | 'active' | 'ended';
  } | null;
  last_speaker_actor_ids: string[];
  last_seq: number;
}

export interface SummaryJsonV1 {
  version: 1;
  scene: string;
  actors: Record<
    string,
    {
      name?: string;
      state: string;
      wants: string;
      knows: string[];
    }
  >;
  relationships: string[];
  decisions: string[];
  secrets: string[];
  open_threads: string[];
  physical_anchors: string[];
}

export interface BlockDiagnostics {
  matchType?: 'display_name' | 'alias' | 'actor_key' | 'fallback_primary' | 'none';
  invalidUserBlock?: boolean;
  isProvisional?: boolean;
  displayName?: string;
  initials?: string;
  colorSeed?: string;
  reason?: string;
}

export interface ParsedBlockDraft {
  actorId: string | null;
  ordinal: number;
  kind: BlockKind;
  rawLabel: string | null;
  displayName: string;
  avatarUrl: string | null;
  colorSeed: string;
  initials: string;
  content: string;
  diagnostics: BlockDiagnostics;
}

export interface SpeakerBlock {
  id: string;
  message_id: string;
  actor_id: string | null;
  ordinal: number;
  kind: BlockKind;
  raw_label: string | null;
  content: string;
  diagnostics: BlockDiagnostics;
  display_name?: string;
  avatar_url?: string | null;
  color_seed?: string;
  initials?: string;
}

export interface UsagePayload {
  prompt_tokens: number;
  completion_tokens: number;
  cost_usd: number | null;
  cost_source: CostSource;
}

export type SseV2Event =
  | {
      type: 'meta';
      clientMsgId: string;
      actors: Array<{
        id: string;
        display_name: string;
        kind: ActorKind;
        status: ActorStatus;
        avatar_url: string | null;
        color_seed: string;
      }>;
      promptVersion: string;
      model: string;
      generationRunId?: string;
    }
  | { type: 'token'; token: string }
  | {
      type: 'block';
      block: {
        actorId: string | null;
        displayName: string;
        content: string;
        ordinal: number;
        kind: BlockKind;
        rawLabel: string | null;
        avatarUrl: string | null;
        colorSeed: string;
        initials: string;
      };
    }
  | {
      type: 'final';
      messageId: string;
      seq?: number;
      content: string;
      blocks: SpeakerBlock[];
      newActors?: RosterActor[];
      scene?: SceneStateV1 | null;
    }
  | { type: 'usage'; messageId?: string; usage: UsagePayload }
  | { type: 'error'; error: string; retryable: boolean };

export interface ChatMessageDTO {
  id: string;
  seq?: number | null;
  sender: 'user' | 'assistant' | 'system';
  content: string;
  blocks?: SpeakerBlock[];
  parser_version?: number | null;
  isStreaming?: boolean;
  isRegenerating?: boolean;
}

export interface ActorColorStyle {
  id: string;
  badgeBg: string;
  badgeText: string;
  border: string;
  bubbleBg: string;
  avatarBg: string;
  avatarText: string;
  ring: string;
}

// Contrast-tested palette on dark zinc-950/900 surfaces
export const ACTOR_COLOR_PALETTE: ActorColorStyle[] = [
  {
    id: 'zinc',
    badgeBg: 'bg-zinc-800/80',
    badgeText: 'text-zinc-200',
    border: 'border-zinc-800',
    bubbleBg: 'bg-zinc-900',
    avatarBg: 'bg-zinc-800',
    avatarText: 'text-zinc-200',
    ring: 'ring-zinc-600',
  },
  {
    id: 'purple',
    badgeBg: 'bg-purple-950/80',
    badgeText: 'text-purple-200',
    border: 'border-purple-900/70',
    bubbleBg: 'bg-purple-950/20',
    avatarBg: 'bg-purple-900/70',
    avatarText: 'text-purple-100',
    ring: 'ring-purple-500',
  },
  {
    id: 'emerald',
    badgeBg: 'bg-emerald-950/80',
    badgeText: 'text-emerald-200',
    border: 'border-emerald-900/70',
    bubbleBg: 'bg-emerald-950/20',
    avatarBg: 'bg-emerald-900/70',
    avatarText: 'text-emerald-100',
    ring: 'ring-emerald-500',
  },
  {
    id: 'amber',
    badgeBg: 'bg-amber-950/80',
    badgeText: 'text-amber-200',
    border: 'border-amber-900/70',
    bubbleBg: 'bg-amber-950/20',
    avatarBg: 'bg-amber-900/70',
    avatarText: 'text-amber-100',
    ring: 'ring-amber-500',
  },
  {
    id: 'sky',
    badgeBg: 'bg-sky-950/80',
    badgeText: 'text-sky-200',
    border: 'border-sky-900/70',
    bubbleBg: 'bg-sky-950/20',
    avatarBg: 'bg-sky-900/70',
    avatarText: 'text-sky-100',
    ring: 'ring-sky-500',
  },
  {
    id: 'rose',
    badgeBg: 'bg-rose-950/80',
    badgeText: 'text-rose-200',
    border: 'border-rose-900/70',
    bubbleBg: 'bg-rose-950/20',
    avatarBg: 'bg-rose-900/70',
    avatarText: 'text-rose-100',
    ring: 'ring-rose-500',
  },
  {
    id: 'teal',
    badgeBg: 'bg-teal-950/80',
    badgeText: 'text-teal-200',
    border: 'border-teal-900/70',
    bubbleBg: 'bg-teal-950/20',
    avatarBg: 'bg-teal-900/70',
    avatarText: 'text-teal-100',
    ring: 'ring-teal-500',
  },
  {
    id: 'indigo',
    badgeBg: 'bg-indigo-950/80',
    badgeText: 'text-indigo-200',
    border: 'border-indigo-900/70',
    bubbleBg: 'bg-indigo-950/20',
    avatarBg: 'bg-indigo-900/70',
    avatarText: 'text-indigo-100',
    ring: 'ring-indigo-500',
  },
];

export function stableHash(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function pickActorColor(seed: string): ActorColorStyle {
  const byId = ACTOR_COLOR_PALETTE.find((c) => c.id === seed);
  if (byId) return byId;
  // Reserve zinc (0) for neutral/primary default when explicit; hash non-zinc for unknown actors
  const idx = (stableHash(seed || 'actor') % (ACTOR_COLOR_PALETTE.length - 1)) + 1;
  return ACTOR_COLOR_PALETTE[idx];
}

export function getColorSeedForName(name: string, kind: ActorKind = 'npc'): string {
  if (kind === 'primary') return 'zinc';
  if (kind === 'user') return 'sky';
  const idx = (stableHash(name.toLowerCase().trim() || 'npc') % (ACTOR_COLOR_PALETTE.length - 1)) + 1;
  return ACTOR_COLOR_PALETTE[idx].id;
}

export function getInitials(name: string): string {
  const parts = (name || '?')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return '?';
  return parts
    .slice(0, 2)
    .map((w) => w[0])
    .join('')
    .toUpperCase();
}
