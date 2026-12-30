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

export interface RosterActor {
  id: string;
  actorKey: string;
  kind: ActorKind;
  tier: ActorTier;
  displayName: string;
  aliases?: string[];
  roleLabel?: string | null;
  status: ActorStatus;
  zone?: string | null;
  colorSeed?: string;
  sortOrder?: number;
}

export type SpeakerBlockKind = 'speech' | 'narration' | 'unknown_speech';

export interface SpeakerBlock {
  ordinal: number;
  kind: SpeakerBlockKind;
  actorId: string | null;
  displayName: string | null;
  rawLabel: string | null;
  content: string;
  diagnostics: {
    unknownLabel?: boolean;
    invalidUserBlock?: boolean;
    fallbackPrimary?: boolean;
    preamble?: boolean;
  };
}

export interface ParseSpeakerOptions {
  actors?: RosterActor[];
  primaryActorId?: string | null;
  userActorId?: string | null;
  fallbackActorId?: string | null;
  streaming?: boolean;
}

export interface SpeakerParseResult {
  blocks: SpeakerBlock[];
  labelCoverage: number;
  unknownLabels: string[];
  invalidUserBlock: boolean;
  speakerActorIds: string[];
}
