'use client';

import { getInitials, pickActorColor, type SpeakerBlock } from '@/lib/chat/types';

interface SpeakerBubbleProps {
  block: SpeakerBlock;
  showHeader: boolean;
  isStreaming?: boolean;
  onMergeUnknown?: (block: SpeakerBlock) => void;
}

export function renderAsteriskText(text: string) {
  const parts = text.split(/(\*[^*]+\*)/g);
  return parts.map((part, i) => {
    if (part.startsWith('*') && part.endsWith('*') && part.length > 2) {
      return (
        <em key={i} className="text-purple-400 italic font-medium">
          {part}
        </em>
      );
    }
    return <span key={i}>{part}</span>;
  });
}

export function SpeakerBubble({ block, showHeader, isStreaming, onMergeUnknown }: SpeakerBubbleProps) {
  const displayName = block.display_name || block.raw_label || 'Character';
  const color = pickActorColor(block.color_seed || displayName);
  const initials = block.initials || getInitials(displayName);
  const isUnknown = block.kind === 'unknown_speech';
  const isNarration = block.kind === 'narration';
  const isInvalidUser = Boolean(block.diagnostics?.invalidUserBlock);

  if (isNarration) {
    return (
      <div
        className={`rounded-xl px-3.5 py-2 text-xs leading-relaxed border ${
          isInvalidUser
            ? 'bg-amber-950/30 border-amber-800/60 text-amber-200/90'
            : 'bg-zinc-900/40 border-zinc-800/60 text-zinc-400 italic'
        }`}
      >
        {isInvalidUser && (
          <span className="inline-block mr-2 text-[10px] font-mono uppercase tracking-wider px-1.5 py-0.5 rounded bg-amber-900/60 text-amber-200">
            Ignored user label
          </span>
        )}
        <span className="whitespace-pre-wrap">{renderAsteriskText(block.content)}</span>
      </div>
    );
  }

  return (
    <div className="flex items-start gap-2.5">
      {showHeader ? (
        block.avatar_url ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={block.avatar_url}
            alt={displayName}
            className="h-8 w-8 rounded-full object-cover shrink-0 border border-zinc-800 mt-0.5"
          />
        ) : (
          <span
            className={`h-8 w-8 rounded-full ${color.avatarBg} ${color.avatarText} border ${color.border} grid place-items-center text-[11px] font-bold shrink-0 mt-0.5`}
            aria-label={displayName}
          >
            {initials}
          </span>
        )
      ) : (
        <span className="w-8 shrink-0" aria-hidden="true" />
      )}

      <div
        className={`flex-1 min-w-0 rounded-2xl ${color.bubbleBg} border ${
          isUnknown ? 'border-amber-700/70 border-dashed' : color.border
        } text-zinc-100 px-4 py-3 text-[14px] leading-relaxed shadow-sm space-y-1.5`}
      >
        {showHeader && (
          <div className="flex items-center justify-between gap-2 pb-1 border-b border-zinc-800/50">
            <div className="flex items-center gap-2 min-w-0">
              <span className={`text-[11px] font-mono font-semibold uppercase tracking-wider truncate ${color.badgeText}`}>
                {displayName}
              </span>
              {isUnknown && (
                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-amber-950/70 border border-amber-800/60 text-amber-300 shrink-0">
                  New / Unknown
                </span>
              )}
            </div>
            {isUnknown && block.actor_id && onMergeUnknown && (
              <button
                type="button"
                onClick={() => onMergeUnknown(block)}
                className="text-[10px] font-mono px-2 py-0.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-700 shrink-0 transition-colors"
              >
                Merge…
              </button>
            )}
          </div>
        )}

        <div className="whitespace-pre-wrap">
          {renderAsteriskText(block.content)}
          {isStreaming && (
            <span className="inline-block w-2 h-4 ml-1 bg-purple-400 animate-pulse align-middle" />
          )}
        </div>
      </div>
    </div>
  );
}
