'use client';

import { useMemo, useState } from 'react';
import { Translate, ArrowClockwise, PencilSimple, SpinnerGap, GitBranch } from '@phosphor-icons/react';
import { parseSpeakerBlocks, protectAsterisksForTranslation } from '@/lib/chat/speakerParser';
import { getInitials, type RosterActor, type SpeakerBlock } from '@/lib/chat/types';
import { SpeakerBubble, renderAsteriskText } from './SpeakerBubble';

interface MessageGroupProps {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  blocks?: SpeakerBlock[];
  actors: RosterActor[];
  primaryName: string;
  primaryAvatarUrl?: string | null;
  previousSpeakerActorId?: string | null;
  isStreaming?: boolean;
  isRegenerating?: boolean;
  onRegenerate?: (id: string) => void;
  onEdit?: (id: string, content: string) => void;
  onBranch?: (id: string) => void;
  onMergeUnknown?: (block: SpeakerBlock) => void;
}

export function MessageGroup({
  id,
  role,
  content,
  blocks,
  actors,
  primaryName,
  primaryAvatarUrl,
  previousSpeakerActorId,
  isStreaming,
  isRegenerating,
  onRegenerate,
  onEdit,
  onBranch,
  onMergeUnknown,
}: MessageGroupProps) {
  const [translatedBlocks, setTranslatedBlocks] = useState<string[] | null>(null);
  const [isTranslating, setIsTranslating] = useState(false);
  const [showTranslation, setShowTranslation] = useState(false);
  const [translateError, setTranslateError] = useState<string | null>(null);

  const primaryActor = useMemo(() => actors.find((a) => a.kind === 'primary') ?? null, [actors]);

  const effectiveBlocks: SpeakerBlock[] = useMemo(() => {
    if (role === 'user') return [];
    if (blocks && blocks.length > 0) {
      // Enrich actor display metadata dynamically in case an actor was renamed or merged
      const map = new Map(actors.map((a) => [a.id, a]));
      return blocks.map((b) => {
        const a = b.actor_id ? map.get(b.actor_id) : undefined;
        const displayName = a?.display_name || b.display_name || b.raw_label || primaryName || 'Character';
        return {
          ...b,
          display_name: displayName,
          avatar_url: a?.avatar_url ?? b.avatar_url ?? (a?.kind === 'primary' ? primaryAvatarUrl ?? null : null),
          color_seed: a?.color_seed ?? b.color_seed ?? 'zinc',
          initials: getInitials(displayName),
        };
      });
    }
    if (!content.trim()) return [];
    const parsed = parseSpeakerBlocks(content, actors);
    return parsed.blocks.map((b) => ({
      id: `${id}-fallback-${b.ordinal}`,
      message_id: id,
      actor_id: b.actorId,
      ordinal: b.ordinal,
      kind: b.kind,
      raw_label: b.rawLabel,
      content: b.content,
      diagnostics: b.diagnostics,
      display_name: b.displayName || primaryName,
      avatar_url: b.avatarUrl ?? (b.actorId === primaryActor?.id ? primaryAvatarUrl ?? null : null),
      color_seed: b.colorSeed,
      initials: b.initials,
    }));
  }, [actors, blocks, content, id, primaryActor?.id, primaryAvatarUrl, primaryName, role]);

  const handleTranslateGroup = async () => {
    if (translatedBlocks) {
      setShowTranslation(!showTranslation);
      return;
    }
    if (effectiveBlocks.length === 0) return;

    setIsTranslating(true);
    setTranslateError(null);
    try {
      // Translate per block while protecting `*asterisk*` action markup and never sending `[Name]`.
      const results = await Promise.all(
        effectiveBlocks.map(async (blk) => {
          const { masked, restore } = protectAsterisksForTranslation(blk.content);
          const res = await fetch('/api/translate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: masked, to: 'id', from: 'en' }),
          });
          const data = await res.json();
          if (!data.translation) throw new Error(data.error ?? 'Translation failed');
          return restore(data.translation);
        })
      );
      setTranslatedBlocks(results);
      setShowTranslation(true);
    } catch (err) {
      console.error('Translation failed', err);
      setTranslateError('Gagal menerjemahkan. Coba lagi.');
    } finally {
      setIsTranslating(false);
    }
  };

  if (role === 'user') {
    return (
      <div className="flex justify-end my-2">
        <div className="max-w-[88%] sm:max-w-[80%] flex items-end gap-1.5">
          {!isStreaming && onEdit && (
            <button
              onClick={() => onEdit(id, content)}
              className="p-1.5 rounded-lg bg-zinc-900 border border-zinc-800 text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition-colors shrink-0 shadow-sm"
              title="Edit message"
            >
              <PencilSimple size={14} weight="bold" />
            </button>
          )}
          <div className="rounded-2xl bg-zinc-100 text-zinc-950 px-4 py-3 text-[14px] leading-relaxed font-medium shadow-sm">
            <div className="whitespace-pre-wrap">{renderAsteriskText(content)}</div>
          </div>
        </div>
      </div>
    );
  }

  const speechBlocks = effectiveBlocks.filter((b) => b.kind !== 'narration');
  const multiSpeaker = new Set(speechBlocks.map((b) => b.actor_id ?? b.raw_label ?? b.display_name)).size > 1;

  return (
    <div className="flex flex-col gap-1.5 my-2 max-w-[92%] sm:max-w-[84%]">
      {isRegenerating && effectiveBlocks.length === 0 && (
        <div className="flex items-center gap-2 text-purple-400 text-xs animate-pulse px-4 py-3 rounded-2xl bg-zinc-900 border border-zinc-800 font-mono">
          <ArrowClockwise className="animate-spin" size={14} />
          <span>Regenerating response...</span>
        </div>
      )}

      {isStreaming && !isRegenerating && effectiveBlocks.length === 0 && (
        <div className="flex items-center gap-2 text-zinc-500 text-xs px-4 py-3 rounded-2xl bg-zinc-900 border border-zinc-800 font-mono">
          <span className="inline-block w-2 h-4 bg-purple-400 animate-pulse" />
          <span>thinking…</span>
        </div>
      )}

      <div className="space-y-2">
        {effectiveBlocks.map((blk, idx) => {
          const isPrimary = blk.actor_id && primaryActor ? blk.actor_id === primaryActor.id : false;
          const prevBlkActor = idx > 0 ? effectiveBlocks[idx - 1].actor_id : previousSpeakerActorId;
          const speakerChanged = blk.actor_id !== prevBlkActor;
          // Show header/avatar when: multi-speaker reply, non-primary/unknown speaker, or speaker changed from previous group.
          const showHeader =
            multiSpeaker ||
            !isPrimary ||
            blk.kind === 'unknown_speech' ||
            idx === 0 && speakerChanged;

          const displayBlk =
            showTranslation && translatedBlocks && translatedBlocks[idx]
              ? { ...blk, content: translatedBlocks[idx] }
              : blk;

          return (
            <SpeakerBubble
              key={blk.id || `${id}-${idx}`}
              block={displayBlk}
              showHeader={showHeader}
              isStreaming={Boolean(isStreaming && idx === effectiveBlocks.length - 1)}
              onMergeUnknown={onMergeUnknown}
            />
          );
        })}
      </div>

      {/* Group-level actions appear ONCE per message group */}
      {!isStreaming && effectiveBlocks.length > 0 && (
        <div className="flex items-center gap-1 pt-0.5 pl-10">
          <button
            onClick={handleTranslateGroup}
            disabled={isTranslating}
            className={`relative p-1.5 rounded-lg border transition-colors shadow-sm disabled:opacity-50 ${
              translateError
                ? 'bg-red-950/60 border-red-800 text-red-400 hover:bg-red-900'
                : showTranslation
                  ? 'bg-emerald-950/60 border-emerald-800 text-emerald-400 hover:bg-emerald-900'
                  : 'bg-zinc-900 border-zinc-800 text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800'
            }`}
            title={
              translateError ??
              (showTranslation ? 'Show original (English)' : 'Translate reply to Indonesian')
            }
          >
            <Translate size={14} weight="bold" />
            {isTranslating && (
              <SpinnerGap
                size={14}
                className="absolute -right-1 -top-1 animate-spin text-cyan-400 drop-shadow"
                aria-hidden="true"
              />
            )}
          </button>
          {isTranslating && (
            <span className="text-[10px] text-purple-400/80 font-mono animate-pulse">Translating…</span>
          )}
          {!isTranslating && translateError && (
            <span className="text-[10px] text-red-400/90 font-mono">{translateError}</span>
          )}

          {onRegenerate && (
            <button
              onClick={() => onRegenerate(id)}
              className="p-1.5 rounded-lg bg-zinc-900 border border-zinc-800 text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition-colors shadow-sm"
              title="Regenerate reply"
            >
              <ArrowClockwise size={14} weight="bold" />
            </button>
          )}

          {onBranch && (
            <button
              onClick={() => onBranch(id)}
              className="p-1.5 rounded-lg bg-zinc-900 border border-zinc-800 text-zinc-400 hover:text-emerald-300 hover:bg-emerald-950/60 transition-colors shadow-sm"
              title="Branch story from here"
            >
              <GitBranch size={14} weight="bold" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
