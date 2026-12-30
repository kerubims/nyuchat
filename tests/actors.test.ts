import { describe, expect, it } from 'vitest';
import {
  detectMentionedActorIds,
  findMatchingNpc,
  selectPromptCast,
} from '@/lib/actors';
import { createInitialSceneState } from '@/lib/sceneState';
import type { RosterActor } from '@/lib/chat/types';

function npc(id: string, name: string, overrides: Partial<RosterActor> = {}): RosterActor {
  return {
    id,
    session_id: 's1',
    actor_key: `npc-${id}`,
    kind: 'npc',
    tier: 'background',
    character_id: null,
    display_name: name,
    aliases: [],
    role_label: null,
    gender: null,
    pronouns: null,
    avatar_url: null,
    color_seed: 'purple',
    persona_snapshot: '',
    voice_notes: '',
    relationship: '',
    directives: '',
    status: 'dormant',
    zone: 'outside',
    goal: '',
    knowledge_notes: '',
    pinned: false,
    mention_count: 0,
    speech_count: 0,
    presence_source: 'seed',
    confidence: 1,
    sort_order: 10,
    first_seen_seq: 1,
    last_seen_seq: 1,
    ...overrides,
  };
}

describe('actors roster & bounded prompt selection', () => {
  it('reuses existing NPCs by normalized name, alias, or role+zone', () => {
    const roster = [
      npc('n1', 'Security Guard', { aliases: ['Guard', 'Mr. Chen'], role_label: 'security', zone: 'entrance' }),
    ];
    expect(findMatchingNpc(roster, { displayName: 'mr. chen' })?.id).toBe('n1');
    expect(findMatchingNpc(roster, { displayName: 'Unk', roleLabel: 'security', zone: 'entrance' })?.id).toBe('n1');
    expect(findMatchingNpc(roster, { displayName: 'Boss', roleLabel: 'manager', zone: 'office' })).toBeNull();
  });

  it('bounds prompt cast with 30 seeded NPCs and resurrects dormant NPC when mentioned', () => {
    const user: RosterActor = npc('u', 'Zack', { kind: 'user', actor_key: 'user', status: 'present', tier: 'primary', sort_order: 0 });
    const primary: RosterActor = npc('p', 'Luna', { kind: 'primary', actor_key: 'primary', status: 'present', tier: 'primary', sort_order: 1 });
    const npcs: RosterActor[] = [];
    for (let i = 1; i <= 30; i++) {
      npcs.push(
        npc(`n${i}`, `Person${i}`, {
          status: i <= 2 ? 'present' : i <= 5 ? 'nearby' : i === 25 ? 'dormant' : 'offscreen',
          tier: i === 25 ? 'major' : i <= 3 ? 'recurring' : 'background',
          zone: i <= 5 ? 'showroom' : 'warehouse',
          sort_order: i + 1,
        })
      );
    }
    const roster = [user, primary, ...npcs];
    const scene = createInitialSceneState({
      location: 'showroom',
      time: 'evening',
      actors: roster,
      lastSeq: 20,
    });
    scene.open_threads = ['Person12 promised to drop off keys'];

    const sel = selectPromptCast({
      roster,
      scene,
      userInput: 'I check my phone and wonder if Person25 is coming back.',
      maxDetailed: 4,
      maxOneLiners: 3,
    });

    expect(sel.primary?.id).toBe('p');
    expect(sel.detailedNpcs.length).toBeLessThanOrEqual(4);
    expect(sel.nearbyOneLiners.length).toBeLessThanOrEqual(3);
    // Mentioned dormant major NPC must return into detailed prompt cast!
    expect(sel.detailedNpcs.some((a) => a.id === 'n25')).toBe(true);
    // Present NPCs remain in cast
    expect(sel.detailedNpcs.some((a) => a.id === 'n1')).toBe(true);
    // Most of the 30 NPCs stay out of the prompt
    expect(sel.omittedCount).toBeGreaterThanOrEqual(23);
  });

  it('detects addressed/mentioned actors cleanly', () => {
    const roster = [
      npc('n1', 'Eric', { aliases: ['husband'] }),
      npc('n2', 'Clara'),
    ];
    expect(detectMentionedActorIds('Did her husband call?', roster)).toEqual(['n1']);
    expect(detectMentionedActorIds('Clara, pass me the menu.', roster)).toEqual(['n2']);
  });
});
