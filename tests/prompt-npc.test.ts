import assert from 'node:assert/strict';
import test from 'node:test';
import type { SessionActor } from '@prisma/client';
import { buildMultiActorPrompt, selectPromptActors } from '../lib/prompt';
import { emptySceneState } from '../lib/sceneState';
import { findReusableNpc } from '../lib/npc';

function actor(partial: Partial<SessionActor>): SessionActor {
  return {
    id: partial.id ?? crypto.randomUUID(),
    session_id: 's1',
    actor_key: partial.actor_key ?? 'npc',
    kind: partial.kind ?? 'npc',
    tier: partial.tier ?? 'background',
    character_id: null,
    display_name: partial.display_name ?? 'NPC',
    aliases: partial.aliases ?? [],
    role_label: partial.role_label ?? null,
    gender: null,
    pronouns: null,
    avatar_url: null,
    color_seed: 'x',
    persona_snapshot: partial.persona_snapshot ?? '',
    voice_notes: '',
    relationship: '',
    directives: '',
    status: partial.status ?? 'known',
    zone: partial.zone ?? null,
    goal: '',
    knowledge_notes: '',
    pinned: partial.pinned ?? false,
    mention_count: 0,
    speech_count: 0,
    presence_source: 'seed',
    confidence: 1,
    sort_order: partial.sort_order ?? 2,
    first_seen_seq: null,
    last_seen_seq: null,
    created_at: new Date(),
    updated_at: new Date(),
  } as SessionActor;
}

test('large NPC roster stays bounded in prompt selection', () => {
  const actors = [
    actor({ id: 'user', kind: 'user', display_name: 'Zack', status: 'present', sort_order: 0 }),
    actor({ id: 'primary', kind: 'primary', display_name: 'Maya', status: 'present', sort_order: 1 }),
    ...Array.from({ length: 30 }, (_, index) =>
      actor({
        id: `npc-${index}`,
        display_name: `NPC ${index}`,
        status: index < 2 ? 'present' : index < 6 ? 'nearby' : 'dormant',
        sort_order: index + 2,
      })
    ),
  ];
  const selection = selectPromptActors({ actors, userInput: 'hello', scene: emptySceneState() });
  assert.ok(selection.detailed.length <= 4);
  assert.ok(selection.nearby.length <= 3);
  assert.ok(selection.omittedCount >= 23);
});

test('dormant NPC returns when mentioned by role', () => {
  const security = actor({ id: 'sec', display_name: 'Dimas', role_label: 'security guard', aliases: ['Security'], status: 'dormant' });
  const selection = selectPromptActors({
    actors: [security],
    userInput: '*Security walks over.*',
    scene: emptySceneState(),
  });
  assert.equal(selection.detailed[0]?.id, 'sec');
  assert.equal(findReusableNpc([security], 'Security')?.id, 'sec');
});

test('multi prompt has labels, pacing, NPC rule, and conditional phone module', () => {
  const scene = emptySceneState();
  scene.phoneCall = { actorId: 'eric', variant: 'hiding' };
  const prompt = buildMultiActorPrompt({
    character: {
      name: 'Vanessa', gender: 'Female', persona: 'playful', backstory: '', key_memories: '',
      scenario: 'showroom', response_directives: '', example_dialogue: '"Come closer."',
    },
    user: { name: 'Zack', persona: '' },
    actors: [
      actor({ id: 'user', kind: 'user', display_name: 'Zack', status: 'present' }),
      actor({ id: 'primary', kind: 'primary', display_name: 'Vanessa', status: 'present' }),
      actor({ id: 'eric', display_name: 'Eric', role_label: 'husband', status: 'phone', tier: 'major' }),
    ],
    scene,
    facts: [],
    summary: null,
    userInput: '*I call Eric while standing close.*',
  });
  assert.match(prompt, /Everyone beyond the user and primary is an NPC/);
  assert.match(prompt, /25-50 words/);
  assert.match(prompt, /\[PHONE MODULE\]/);
  assert.match(prompt, /\[Vanessa\]\nCome closer\./);
});
