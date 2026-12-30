import assert from 'node:assert/strict';
import test from 'node:test';

import { IncrementalSpeakerParser, parseSpeakerBlocks } from '../lib/chat/speakerParser';
import { isSpeakerLabel } from '../lib/chat/speakerIdentity';
import type { RosterActor } from '../lib/chat/types';

const actors: RosterActor[] = [
  {
    id: 'user-1',
    actorKey: 'user',
    kind: 'user',
    tier: 'primary',
    displayName: 'Zack',
    status: 'present',
  },
  {
    id: 'primary-1',
    actorKey: 'primary',
    kind: 'primary',
    tier: 'primary',
    displayName: 'Vanessa',
    status: 'present',
  },
  {
    id: 'npc-security',
    actorKey: 'npc-security-1',
    kind: 'npc',
    tier: 'recurring',
    displayName: 'Dimas',
    aliases: ['Security'],
    roleLabel: 'security guard',
    status: 'nearby',
    zone: 'entrance',
  },
  {
    id: 'npc-boss',
    actorKey: 'npc-boss-1',
    kind: 'npc',
    tier: 'major',
    displayName: 'Ratna',
    aliases: ['Boss'],
    roleLabel: 'sales manager',
    status: 'phone',
  },
];

test('parses primary and NPC blocks with aliases', () => {
  const result = parseSpeakerBlocks(
    '[Vanessa]\n*She freezes.*\nWait, not here...\n\n[Security]\n*He stops by the display.*\nIs everything okay, miss?',
    { actors }
  );

  assert.equal(result.blocks.length, 2);
  assert.equal(result.blocks[0].actorId, 'primary-1');
  assert.equal(result.blocks[1].actorId, 'npc-security');
  assert.equal(result.labelCoverage, 1);
  assert.deepEqual(result.speakerActorIds, ['primary-1', 'npc-security']);
});

test('supports a label and action on the same line', () => {
  const result = parseSpeakerBlocks('[Boss] *Her voice sharpens over the phone.*\nVanessa?', {
    actors,
  });

  assert.equal(result.blocks[0].actorId, 'npc-boss');
  assert.match(result.blocks[0].content, /voice sharpens/);
});

test('falls back to primary for an unlabeled legacy reply', () => {
  const result = parseSpeakerBlocks('*She smiles.*\nCome here for a second.', { actors });

  assert.equal(result.blocks.length, 1);
  assert.equal(result.blocks[0].actorId, 'primary-1');
  assert.equal(result.blocks[0].diagnostics.fallbackPrimary, true);
  assert.equal(result.labelCoverage, 0);
});

test('unknown NPC labels stay visible as unknown speech', () => {
  const result = parseSpeakerBlocks('[Cleaning Service]\n*She pauses with the mop.*\nExcuse me.', {
    actors,
  });

  assert.equal(result.blocks[0].kind, 'unknown_speech');
  assert.equal(result.blocks[0].actorId, null);
  assert.deepEqual(result.unknownLabels, ['Cleaning Service']);
});

test('model-written user labels never become user speech', () => {
  const result = parseSpeakerBlocks('[Zack]\nI walk closer.\n\n[Vanessa]\nWait...', { actors });

  assert.equal(result.invalidUserBlock, true);
  assert.equal(result.blocks[0].kind, 'narration');
  assert.equal(result.blocks[0].actorId, null);
  assert.equal(result.blocks[1].actorId, 'primary-1');
});

test('action brackets are not speaker labels', () => {
  assert.equal(isSpeakerLabel('She steps closer.'), false);
  assert.equal(isSpeakerLabel('Cleaning Service'), true);
  assert.equal(isSpeakerLabel('Other Customer'), true);

  const result = parseSpeakerBlocks('[Vanessa]\n[She steps closer.]\nDo not move yet...', {
    actors,
  });
  assert.equal(result.blocks.length, 1);
  assert.match(result.blocks[0].content, /\[She steps closer\.\]/);
});

test('preamble becomes narration and repeated speakers merge', () => {
  const result = parseSpeakerBlocks(
    'The showroom lights hum.\n\n[Vanessa]\nWait...\n\n[Vanessa]\nNot here.',
    { actors }
  );

  assert.equal(result.blocks.length, 2);
  assert.equal(result.blocks[0].kind, 'narration');
  assert.equal(result.blocks[1].content, 'Wait...\nNot here.');
});

test('incremental parsing is stable across every chunk split', () => {
  const raw =
    '[Vanessa]\n*She glances at the entrance.*\nHe is coming back...\n\n[Security]\nMiss, the showroom closes in ten minutes.';
  const expected = parseSpeakerBlocks(raw, { actors });

  for (let split = 0; split <= raw.length; split++) {
    const parser = new IncrementalSpeakerParser({ actors });
    parser.push(raw.slice(0, split));
    parser.push(raw.slice(split));
    assert.deepEqual(parser.finish(), expected, `split at ${split}`);
  }
});

test('streaming parser holds a partial label', () => {
  const parser = new IncrementalSpeakerParser({ actors });
  const provisional = parser.push('[Vanessa]\nWait...\n\n[Sec');

  assert.equal(provisional.blocks.length, 1);
  assert.equal(provisional.blocks[0].actorId, 'primary-1');
});
