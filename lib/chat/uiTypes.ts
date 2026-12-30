export interface UiActor {
  id: string;
  actor_key?: string;
  kind: 'user' | 'primary' | 'npc' | string;
  tier?: string;
  display_name: string;
  aliases?: string[];
  role_label?: string | null;
  status: string;
  zone?: string | null;
  avatar_url?: string | null;
  color_seed?: string;
  persona_snapshot?: string;
  voice_notes?: string;
  relationship?: string;
  goal?: string;
  pinned?: boolean;
  sort_order?: number;
}

export interface UiBlock {
  id?: string;
  actor_id?: string | null;
  actorId?: string | null;
  ordinal: number;
  kind: string;
  raw_label?: string | null;
  rawLabel?: string | null;
  displayName?: string | null;
  content: string;
}

export interface UiMessage {
  id?: string;
  seq?: number | null;
  sender: 'user' | 'assistant' | 'system';
  content: string;
  blocks?: UiBlock[];
  isStreaming?: boolean;
  isRegenerating?: boolean;
}
