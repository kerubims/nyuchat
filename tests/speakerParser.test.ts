import { describe, expect, it } from 'vitest';
import {
  createSpeakerStreamParser,
  formatBlocksTranscript,
  parseSpeakerBlocks,
  protectAsterisksForTranslation,
  sanitizeIncompleteTrailingSentence,
} from '@/lib/chat/speakerParser';
import type { RosterActor } from '@/lib/chat/types';

function makeActor(overrides: Partial<RosterActor> & Pick<RosterActor, 'id' | 'actor_key' | 'kind' | 'display_name'>): RosterActor {
  return {
    session_id: 's1',
    tier: overrides.kind === 'npc' ? 'recurring' : 'primary',
    character_id: overrides.kind === 'primary' ? 'char-1' : null,
    aliases: [],
    role_label: null,
    gender: 'Female',
    pronouns: 'she/her',
    avatar_url: null,
    color_seed: overrides.kind === 'primary' ? 'zinc' : 'purple',
    persona_snapshot: '',
    voice_notes: '',
    relationship: '',
    directives: '',
    status: 'present',
    zone: 'living room',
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
    ...overrides,
  };
}

const roster: RosterActor[] = [
  makeActor({ id: 'a-user', actor_key: 'user', kind: 'user', display_name: 'Zack', aliases: ['User'], gender: 'Male' }),
  makeActor({ id: 'a-maya', actor_key: 'primary', kind: 'primary', display_name: 'Maya', aliases: ['Maya Lin'] }),
  makeActor({ id: 'a-eric', actor_key: 'npc-eric', kind: 'npc', display_name: 'Eric', aliases: ['Husband'], gender: 'Male' }),
];

describe('speakerParser', () => {
  it('parses single and multi-speaker blocks and strips raw labels', () => {
    const raw = `[Maya]\n*Glances toward the door.*\nWait, did you hear that?\n\n[Eric]\n*Steps into the hallway.*\nMaya, are you in there?`;
    const res = parseSpeakerBlocks(raw, roster);
    expect(res.diagnostics.sawAnyLabel).toBe(true);
    expect(res.diagnostics.unknownLabels).toEqual([]);
    expect(res.diagnostics.invalidUserBlock).toBe(false);
    expect(res.diagnostics.labelCoverage).toBe(1);
    expect(res.blocks).toHaveLength(2);
    expect(res.blocks[0]).toMatchObject({
      actorId: 'a-maya',
      kind: 'speech',
      displayName: 'Maya',
      ordinal: 0,
    });
    expect(res.blocks[0].content).toBe('*Glances toward the door.*\nWait, did you hear that?');
    expect(res.blocks[1]).toMatchObject({
      actorId: 'a-eric',
      kind: 'speech',
      displayName: 'Eric',
      ordinal: 1,
    });
    expect(res.blocks[0].content).not.toContain('[Maya]');
  });

  it('handles same-line content after [Maya]', () => {
    const raw = '[Maya] *She smiles.* Hey, come closer.';
    const res = parseSpeakerBlocks(raw, roster);
    expect(res.blocks).toHaveLength(1);
    expect(res.blocks[0].actorId).toBe('a-maya');
    expect(res.blocks[0].content).toBe('*She smiles.* Hey, come closer.');
  });

  it('resolves aliases like [Husband] and parentheticals like [Eric (on phone)]', () => {
    const raw = '[Husband]\nWhere are you?\n[Eric (on phone)]\nAnswer me.';
    const res = parseSpeakerBlocks(raw, roster);
    // Same actor consecutive blocks merge!
    expect(res.blocks).toHaveLength(1);
    expect(res.blocks[0].actorId).toBe('a-eric');
    expect(res.blocks[0].content).toBe('Where are you?\nAnswer me.');
  });

  it('keeps bracketed sentences as text/narration instead of speaker labels', () => {
    const raw = '[Maya]\n[She steps closer.]\nAre you nervous?';
    const res = parseSpeakerBlocks(raw, roster);
    expect(res.blocks).toHaveLength(1);
    expect(res.blocks[0].actorId).toBe('a-maya');
    expect(res.blocks[0].content).toContain('[She steps closer.]');
  });

  it('marks unknown name-shaped labels as unknown_speech (never silent primary)', () => {
    const raw = '[Security Guard]\n*Taps the glass.*\nClosing in five minutes.';
    const res = parseSpeakerBlocks(raw, roster);
    expect(res.blocks).toHaveLength(1);
    expect(res.blocks[0].kind).toBe('unknown_speech');
    expect(res.blocks[0].actorId).toBeNull();
    expect(res.blocks[0].displayName).toBe('Security Guard');
    expect(res.blocks[0].initials).toBe('SG');
    expect(res.diagnostics.unknownLabels).toEqual(['Security Guard']);
    expect(res.diagnostics.labelCoverage).toBe(0);
  });

  it('never renders model-written user labels as user speech', () => {
    const raw = '[Zack]\n*Pulls her close.*\nStay here.\n\n[Maya]\nOkay.';
    const res = parseSpeakerBlocks(raw, roster);
    expect(res.diagnostics.invalidUserBlock).toBe(true);
    expect(res.blocks[0].kind).toBe('narration');
    expect(res.blocks[0].actorId).toBeNull();
    expect(res.blocks[0].diagnostics.invalidUserBlock).toBe(true);
    expect(res.blocks[1].kind).toBe('speech');
    expect(res.blocks[1].actorId).toBe('a-maya');
  });

  it('falls back to primary actor on legacy unlabeled replies', () => {
    const raw = '*Smiles softly.*\nGlad you came back tonight.';
    const res = parseSpeakerBlocks(raw, roster);
    expect(res.diagnostics.sawAnyLabel).toBe(false);
    expect(res.blocks).toHaveLength(1);
    expect(res.blocks[0].actorId).toBe('a-maya');
    expect(res.blocks[0].kind).toBe('speech');
    expect(res.blocks[0].diagnostics.matchType).toBe('fallback_primary');
  });

  it('keeps preamble before first valid label as narration and drops empty blocks', () => {
    const raw = 'Rain taps the window.\n\n[Maya]\n\n[Eric]\nI brought tea.';
    const res = parseSpeakerBlocks(raw, roster);
    expect(res.blocks).toHaveLength(2);
    expect(res.blocks[0]).toMatchObject({ kind: 'narration', content: 'Rain taps the window.', ordinal: 0 });
    expect(res.blocks[1]).toMatchObject({ kind: 'speech', actorId: 'a-eric', content: 'I brought tea.', ordinal: 1 });
  });

  it('produces identical final output across every single 1-char and 2-way split chunk boundary', () => {
    const sample = `[Maya]\n*Leans in.*\nQuiet, he might hear.\n\n[Eric]\n*Knocks softly.*\nEverything okay in there?`;
    const expected = parseSpeakerBlocks(sample, roster).blocks;

    // 1-char streaming
    const p1 = createSpeakerStreamParser(roster);
    for (const ch of sample) {
      const mid = p1.push(ch);
      // Pending label fragments should never leak a raw "[Ma" block mid-stream
      for (const b of mid.blocks) {
        expect(b.content).not.toMatch(/^\[Ma$/);
        expect(b.content).not.toMatch(/^\[Er$/);
      }
    }
    expect(p1.flush().blocks).toEqual(expected);

    // Every single 2-chunk split boundary
    for (let i = 1; i < sample.length; i++) {
      const p = createSpeakerStreamParser(roster);
      p.push(sample.slice(0, i));
      p.push(sample.slice(i));
      expect(p.flush().blocks).toEqual(expected);
    }
  });

  it('caps pending label holdback at 64 chars', () => {
    const p = createSpeakerStreamParser(roster);
    const longLine = '[' + 'a'.repeat(80);
    const res = p.push(longLine);
    expect(res.pending).toBe('');
    expect(res.blocks.length).toBeGreaterThan(0);
  });

  it('sanitizes incomplete trailing sentence without chopping headers', () => {
    expect(sanitizeIncompleteTrailingSentence('[Maya]\n*Smiles.*\nStay right there. I just')).toBe(
      '[Maya]\n*Smiles.*\nStay right there.'
    );
    expect(sanitizeIncompleteTrailingSentence('[Maya]')).toBe('[Maya]');
  });

  it('protects asterisk actions during translation and formats transcripts with real speakers', () => {
    const { masked, restore } = protectAsterisksForTranslation('*Smiles softly.* Come over here.');
    expect(masked).toBe('[[ACT_0]] Come over here.');
    expect(restore('[[ACT_0]] Kemarilah.')).toBe('*Smiles softly.* Kemarilah.');

    const res = parseSpeakerBlocks('[Maya]\nHi.\n[Eric]\nHey.', roster);
    expect(formatBlocksTranscript(res.blocks)).toBe('[Maya]\nHi.\n\n[Eric]\nHey.');
  });
});
