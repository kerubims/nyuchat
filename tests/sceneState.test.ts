import { describe, expect, it } from 'vitest';
import {
  applyValidatedSceneDelta,
  createInitialSceneState,
  parseLegacyState,
  sceneStateToLegacyString,
} from '@/lib/sceneState';

describe('sceneState', () => {
  it('parses legacy pipe-delimited state without greedy capture bug', () => {
    const parsed = parseLegacyState('Location: showroom floor | Time: late evening | Actors: Luna, Zack, Guard');
    expect(parsed).toEqual({
      location: 'showroom floor',
      time: 'late evening',
      actors: 'Luna, Zack, Guard',
    });
  });

  it('handles missing or malformed legacy state strings', () => {
    expect(parseLegacyState(null)).toEqual({
      location: 'unspecified',
      time: 'unspecified',
      actors: 'unspecified',
    });
    expect(parseLegacyState('Location: kitchen')).toEqual({
      location: 'kitchen',
      time: 'unspecified',
      actors: 'unspecified',
    });
  });

  it('rejects unknown actor IDs and keeps valid roster IDs in delta validation', () => {
    const roster = [
      { id: 'u1', kind: 'user' as const, status: 'present' as const, display_name: 'Zack' },
      { id: 'p1', kind: 'primary' as const, status: 'present' as const, display_name: 'Vanessa' },
      { id: 'n1', kind: 'npc' as const, status: 'offscreen' as const, display_name: 'Eric' },
    ];
    const current = createInitialSceneState({ location: 'living room', time: 'evening', actors: roster, lastSeq: 4 });
    const { next, rejectedActorIds } = applyValidatedSceneDelta({
      current,
      roster,
      lastSeq: 5,
      lastSpeakerActorIds: ['p1', 'fake-id'],
      delta: {
        location: 'hallway',
        present_actor_ids: ['u1', 'p1', 'n1', 'ghost-99'],
        positions: { p1: 'by the door', 'ghost-99': 'floating' },
        contact: 'hand on shoulder',
      },
    });
    expect(rejectedActorIds).toContain('ghost-99');
    expect(next.location).toBe('hallway');
    expect(next.present_actor_ids).toEqual(['u1', 'p1', 'n1']);
    expect(next.offscreen_actor_ids).toEqual([]);
    expect(next.positions).toEqual({ p1: 'by the door' });
    expect(next.last_speaker_actor_ids).toEqual(['p1']);
    expect(next.last_seq).toBe(5);
    expect(sceneStateToLegacyString(next, roster)).toBe('Location: hallway | Time: evening | Actors: Zack, Vanessa, Eric');
  });
});
