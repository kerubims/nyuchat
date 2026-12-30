import { describe, expect, it } from 'vitest';
import {
  buildMultiActorSystemPrompt,
  detectConditionalModules,
  estimateTokens,
  normalizeExampleDialogue,
  renderSummaryCompact,
  replacePlaceholdersSafe,
} from '@/lib/rag';
import { createInitialSceneState } from '@/lib/sceneState';
import type { RosterActor } from '@/lib/chat/types';

function makeActor(id: string, name: string, kind: RosterActor['kind'], status: RosterActor['status'] = 'present'): RosterActor {
  return {
    id,
    session_id: 's1',
    actor_key: kind === 'npc' ? `npc-${id}` : kind,
    kind,
    tier: kind === 'npc' ? 'recurring' : 'primary',
    character_id: kind === 'primary' ? 'c1' : null,
    display_name: name,
    aliases: [],
    role_label: kind === 'npc' ? 'husband' : null,
    gender: 'Female',
    pronouns: 'she/her',
    avatar_url: null,
    color_seed: 'zinc',
    persona_snapshot: 'Warm and guarded.',
    voice_notes: 'Short clipped questions.',
    relationship: 'Married to Vanessa.',
    directives: '',
    status,
    zone: 'living room',
    goal: 'Find out why she sounds nervous.',
    knowledge_notes: 'Does not know Zack is there.',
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

describe('rag prompt builder', () => {
  it('replaces {{char}}/{{user}} without corrupting ordinary word "User"', () => {
    expect(replacePlaceholdersSafe('{{char}} trusts {{user}}. The User interface is clean.', 'Maya', 'Zack')).toBe(
      'Maya trusts Zack. The User interface is clean.'
    );
  });

  it('normalizes quoted example dialogue into unquoted [Name] blocks', () => {
    const out = normalizeExampleDialogue('User: Hi\nMaya: *Smiles.* "Come in."', 'Maya', 'Zack');
    expect(out).toContain('[Zack]\nHi');
    expect(out).toContain('[Maya]\n*Smiles.*\nCome in.');
    expect(out).not.toContain('"');
  });

  it('triggers conditional modules only when relevant', () => {
    const eric = makeActor('n1', 'Eric', 'npc', 'phone');
    const scene = createInitialSceneState({ actors: [eric] });
    scene.phone_call = { actor_id: 'n1', actor_name: 'Eric', variant: 'hiding', status: 'active' };

    const active = detectConditionalModules({
      scene,
      userInput: '*tries to make her stay quiet while Eric calls*',
      detailedNpcs: [eric],
    });
    expect(active.ids).toContain('phone_call');
    expect(active.ids).toContain('concealed_pleasure');
    expect(active.text).toContain('does not know what is happening');

    const calmScene = createInitialSceneState({ actors: [] });
    const none = detectConditionalModules({
      scene: calmScene,
      userInput: 'Pass me the coffee please.',
      detailedNpcs: [],
    });
    expect(none.ids).toEqual([]);
  });

  it('trims long backstory before rules and keeps core format/pacing rules intact', () => {
    const user = makeActor('u', 'Zack', 'user');
    const primary = makeActor('p', 'Vanessa', 'primary');
    const eric = makeActor('n1', 'Eric', 'npc', 'offscreen');
    const scene = createInitialSceneState({ location: 'living room', time: 'evening', actors: [user, primary] });

    const hugeText = 'Very long backstory sentence. '.repeat(200);
    const built = buildMultiActorSystemPrompt({
      primaryActor: primary,
      primaryCharacter: {
        name: 'Vanessa',
        gender: 'Female',
        persona: 'Composed saleswoman.',
        backstory: hugeText,
        key_memories: hugeText,
        scenario: 'Late evening showroom.',
        response_directives: 'Always be playful.',
        example_dialogue: hugeText,
      },
      userActor: user,
      user: { name: 'Zack', persona: 'Observant guest.', gender: 'Male', responseStyle: 'Natural pacing' },
      detailedNpcs: [eric],
      nearbyOneLiners: [],
      scene,
      facts: [{ raw_fact: 'Zack works nearby' }],
      summaryText: renderSummaryCompact(null, 'They met at dusk.'),
      conditionalModulesText: '',
    });

    expect(built.system).toContain('[FORMAT]');
    expect(built.system).toContain('[WHO SPEAKS]');
    expect(built.system).toContain('[TOTAL LENGTH AND PACING]');
    expect(built.system).toContain('25-50 words');
    expect(built.system).toContain('User (Zack, Male)');
    expect(estimateTokens(built.system)).toBeLessThan(1600);
    expect(built.tailReminder).toContain('[Name]');
  });
});
