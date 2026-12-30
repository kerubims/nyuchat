import { describe, expect, it } from 'vitest';
import { sanitizeExtractedFact } from '@/lib/memory';
import { remapSceneActorIds, remapSummaryActorIds, buildChaptersFromMessages } from '@/lib/chat/historyHelpers';
import { buildSpeakerAwareTranscript, renderSummaryCompact } from '@/lib/rag';
import { createInitialSceneState } from '@/lib/sceneState';
import type { RosterActor, SummaryJsonV1 } from '@/lib/chat/types';

function actor(id: string, name: string, kind: RosterActor['kind'], status: RosterActor['status'] = 'present'): RosterActor {
  return {
    id,
    session_id: 's1',
    actor_key: kind === 'npc' ? `npc-${id}` : kind,
    kind,
    tier: kind === 'npc' ? 'recurring' : 'primary',
    character_id: null,
    display_name: name,
    aliases: [],
    role_label: null,
    gender: null,
    pronouns: null,
    avatar_url: null,
    color_seed: 'zinc',
    persona_snapshot: '',
    voice_notes: '',
    relationship: '',
    directives: '',
    status,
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
  };
}

describe('P2 memory, summary, branch remapping, and chapters', () => {
  const roster = [
    actor('u1', 'Zack', 'user'),
    actor('p1', 'Vanessa', 'primary'),
    actor('n1', 'Eric', 'npc', 'offscreen'),
  ];

  it('validates extracted fact actor IDs and witness lists against roster', () => {
    const f = sanitizeExtractedFact(
      {
        subject: 'Vanessa',
        subject_actor_id: 'fake-id',
        predicate: 'hid',
        object: 'a note from Eric',
        object_actor_id: 'n1',
        scope: 'actor_private',
        witness_actor_ids: ['u1', 'p1', 'ghost'],
      },
      roster,
      ['u1', 'p1']
    );
    expect(f?.subject_actor_id).toBe('p1');
    expect(f?.object_actor_id).toBe('n1');
    expect(f?.scope).toBe('actor_private');
    expect(f?.witness_actor_ids).toEqual(['u1', 'p1']);
  });

  it('remaps scene and summary actor IDs cleanly on branch', () => {
    const idMap = new Map([
      ['u1', 'u2'],
      ['p1', 'p2'],
      ['n1', 'n2'],
    ]);
    const scene = createInitialSceneState({ location: 'living room', time: 'night', actors: roster, lastSeq: 10 });
    scene.positions = { p1: 'by window' };
    scene.last_speaker_actor_ids = ['p1', 'n1'];
    scene.phone_call = { actor_id: 'n1', actor_name: 'Eric', variant: 'hiding', status: 'active' };

    const remappedScene = remapSceneActorIds(scene, idMap)!;
    expect(remappedScene.present_actor_ids).toEqual(['u2', 'p2']);
    expect(remappedScene.offscreen_actor_ids).toEqual(['n2']);
    expect(remappedScene.positions).toEqual({ p2: 'by window' });
    expect(remappedScene.last_speaker_actor_ids).toEqual(['p2', 'n2']);
    expect(remappedScene.phone_call?.actor_id).toBe('n2');

    const summary: SummaryJsonV1 = {
      version: 1,
      scene: 'Tense call.',
      actors: { p1: { name: 'Vanessa', state: 'nervous', wants: 'stay quiet', knows: ['Zack is here'] } },
      relationships: [],
      decisions: [],
      secrets: ['Zack is inside'],
      open_threads: ['Eric coming home'],
      physical_anchors: ['phone on table'],
    };
    const remappedSum = remapSummaryActorIds(summary, idMap)!;
    expect(Object.keys(remappedSum.actors)).toEqual(['p2']);
    expect(renderSummaryCompact(remappedSum, null)).toContain('Vanessa: nervous');
  });

  it('builds speaker-aware summary transcripts and chapters with real block attribution', () => {
    const messages = [
      {
        id: 'm1',
        sender: 'assistant',
        content: '[Vanessa]\nHello.',
        blocks: [{ kind: 'speech', raw_label: 'Vanessa', actor_id: 'p1', content: 'Hello.' }],
      },
      { id: 'm2', sender: 'user', content: 'Where is Eric?' },
      {
        id: 'm3',
        sender: 'assistant',
        content: '[Eric]\nRight here.',
        blocks: [{ kind: 'speech', raw_label: 'Eric', actor_id: 'n1', content: 'Right here.' }],
      },
    ];
    const transcript = buildSpeakerAwareTranscript(messages, roster, 'Zack');
    expect(transcript).toContain('[Vanessa]\nHello.');
    expect(transcript).toContain('Zack: Where is Eric?');
    expect(transcript).toContain('[Eric]\nRight here.');

    const chapters = buildChaptersFromMessages({
      primaryName: 'Vanessa',
      greeting: 'Hello.',
      roster,
      messages,
    });
    expect(chapters).toHaveLength(2);
    expect(chapters[1].title).toContain('Eric');
    expect(chapters[1].content).toContain('Eric: Right here.');
    expect(chapters[1].content).not.toContain('Vanessa: Right here.');
  });
});
