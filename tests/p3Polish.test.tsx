// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { TokenModal } from '@/components/chat/TokenModal';
import { CastDrawer } from '@/components/chat/CastDrawer';
import type { RosterActor } from '@/lib/chat/types';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const sampleActors: RosterActor[] = [
  {
    id: 'u1',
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
    id: 'p1',
    session_id: 's1',
    actor_key: 'primary',
    kind: 'primary',
    tier: 'primary',
    character_id: 'c1',
    display_name: 'Luna',
    aliases: [],
    role_label: 'saleswoman',
    gender: 'Female',
    pronouns: 'she/her',
    avatar_url: null,
    color_seed: 'zinc',
    persona_snapshot: '',
    voice_notes: '',
    relationship: '',
    directives: '',
    status: 'present',
    zone: 'showroom',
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
    id: 'n1',
    session_id: 's1',
    actor_key: 'npc-guard',
    kind: 'npc',
    tier: 'recurring',
    character_id: null,
    display_name: 'Guard Chen',
    aliases: ['security'],
    role_label: 'security',
    gender: 'Male',
    pronouns: 'he/him',
    avatar_url: null,
    color_seed: 'amber',
    persona_snapshot: '',
    voice_notes: '',
    relationship: '',
    directives: '',
    status: 'nearby',
    zone: 'entrance',
    goal: '',
    knowledge_notes: '',
    pinned: false,
    mention_count: 0,
    speech_count: 0,
    presence_source: 'seed',
    confidence: 1,
    sort_order: 2,
    first_seen_seq: 1,
    last_seen_seq: 1,
  },
  {
    id: 'n2',
    session_id: 's1',
    actor_key: 'npc-boss',
    kind: 'npc',
    tier: 'major',
    character_id: null,
    display_name: 'Boss Lin',
    aliases: [],
    role_label: 'manager',
    gender: 'Female',
    pronouns: 'she/her',
    avatar_url: null,
    color_seed: 'rose',
    persona_snapshot: '',
    voice_notes: '',
    relationship: '',
    directives: '',
    status: 'dormant',
    zone: 'office',
    goal: '',
    knowledge_notes: '',
    pinned: false,
    mention_count: 0,
    speech_count: 0,
    presence_source: 'seed',
    confidence: 1,
    sort_order: 3,
    first_seen_seq: 1,
    last_seen_seq: 1,
  },
];

describe('P3 UI polish', () => {
  it('shows unknown cost instead of fake rate when provider supplies no pricing', () => {
    render(
      <TokenModal
        isOpen
        onClose={() => {}}
        usage={{ promptTokens: 500, completionTokens: 100, totalCost: 0, costSource: 'unknown' }}
      />
    );
    expect(screen.getByText('unknown (no provider rate)')).toBeTruthy();
  });

  it('groups cast roster by status and filters via search input', () => {
    render(
      <CastDrawer
        isOpen
        onClose={() => {}}
        sessionId="s1"
        actors={sampleActors}
        scene={null}
        onActorsChange={() => {}}
        onSceneChange={() => {}}
      />
    );
    expect(screen.getByText('Present (1)')).toBeTruthy();
    expect(screen.getByText('Nearby / Phone (1)')).toBeTruthy();
    expect(screen.getByText('Dormant / Left (1)')).toBeTruthy();

    const search = screen.getByPlaceholderText('Search cast, role, zone...');
    fireEvent.change(search, { target: { value: 'entrance' } });
    expect(screen.getByText('Guard Chen')).toBeTruthy();
    expect(screen.queryByText('Boss Lin')).toBeNull();
  });
});
