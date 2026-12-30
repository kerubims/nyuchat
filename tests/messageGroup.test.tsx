// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MessageGroup } from '@/components/chat/MessageGroup';
import type { RosterActor, SpeakerBlock } from '@/lib/chat/types';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const actors: RosterActor[] = [
  {
    id: 'a-user',
    session_id: 's1',
    actor_key: 'user',
    kind: 'user',
    tier: 'primary',
    character_id: null,
    display_name: 'Zack',
    aliases: [],
    role_label: 'user',
    gender: 'Male',
    pronouns: 'he/him',
    avatar_url: null,
    color_seed: 'sky',
    persona_snapshot: '',
    voice_notes: '',
    relationship: '',
    directives: '',
    status: 'present',
    zone: null,
    goal: '',
    knowledge_notes: '',
    pinned: false,
    mention_count: 0,
    speech_count: 0,
    presence_source: 'seed',
    confidence: 1,
    sort_order: 0,
    first_seen_seq: 1,
    last_seen_seq: 1,
  },
  {
    id: 'a-maya',
    session_id: 's1',
    actor_key: 'primary',
    kind: 'primary',
    tier: 'primary',
    character_id: 'c1',
    display_name: 'Maya',
    aliases: [],
    role_label: null,
    gender: 'Female',
    pronouns: 'she/her',
    avatar_url: null,
    color_seed: 'zinc',
    persona_snapshot: '',
    voice_notes: '',
    relationship: '',
    directives: '',
    status: 'present',
    zone: null,
    goal: '',
    knowledge_notes: '',
    pinned: false,
    mention_count: 0,
    speech_count: 0,
    presence_source: 'seed',
    confidence: 1,
    sort_order: 1,
    first_seen_seq: 1,
    last_seen_seq: 1,
  },
  {
    id: 'a-guard',
    session_id: 's1',
    actor_key: 'npc-guard',
    kind: 'npc',
    tier: 'recurring',
    character_id: null,
    display_name: 'Guard',
    aliases: [],
    role_label: 'security',
    gender: 'Male',
    pronouns: 'he/him',
    avatar_url: null,
    color_seed: 'amber',
    persona_snapshot: '',
    voice_notes: '',
    relationship: '',
    directives: '',
    status: 'present',
    zone: 'entrance',
    goal: '',
    knowledge_notes: '',
    pinned: false,
    mention_count: 0,
    speech_count: 0,
    presence_source: 'model',
    confidence: 0.6,
    sort_order: 2,
    first_seen_seq: 2,
    last_seen_seq: 2,
  },
];

describe('MessageGroup UI', () => {
  it('renders multiple speaker bubbles without raw [Name] labels and shows group-level actions once', () => {
    const blocks: SpeakerBlock[] = [
      {
        id: 'b1',
        message_id: 'm1',
        actor_id: 'a-maya',
        ordinal: 0,
        kind: 'speech',
        raw_label: 'Maya',
        content: '*Freezes.* Quiet.',
        diagnostics: {},
        display_name: 'Maya',
      },
      {
        id: 'b2',
        message_id: 'm1',
        actor_id: 'a-guard',
        ordinal: 1,
        kind: 'unknown_speech',
        raw_label: 'Guard',
        content: '*Knocks.* Everything fine?',
        diagnostics: { isProvisional: true },
        display_name: 'Guard',
      },
    ];

    render(
      <MessageGroup
        id="m1"
        role="assistant"
        content={'[Maya]\n*Freezes.* Quiet.\n[Guard]\n*Knocks.* Everything fine?'}
        blocks={blocks}
        actors={actors}
        primaryName="Maya"
        onRegenerate={() => {}}
        onBranch={() => {}}
        onMergeUnknown={() => {}}
      />
    );

    expect(screen.getByText('Maya')).toBeTruthy();
    expect(screen.getByText('Guard')).toBeTruthy();
    expect(screen.getByText('New / Unknown')).toBeTruthy();
    expect(screen.getByText('Merge…')).toBeTruthy();
    expect(screen.queryByText('[Maya]')).toBeNull();
    expect(screen.queryByText('[Guard]')).toBeNull();

    // Group-level action buttons appear exactly ONCE
    expect(screen.getAllByTitle('Regenerate reply')).toHaveLength(1);
    expect(screen.getAllByTitle('Branch story from here')).toHaveLength(1);
  });

  it('hides redundant speaker header on consecutive solo primary replies', () => {
    render(
      <MessageGroup
        id="m2"
        role="assistant"
        content={'[Maya]\n*Smiles softly.*\nGlad you stayed.'}
        actors={actors}
        primaryName="Maya"
        previousSpeakerActorId="a-maya"
      />
    );

    expect(screen.queryByText('Maya')).toBeNull();
    expect(screen.getByText('Glad you stayed.')).toBeTruthy();
  });
});
