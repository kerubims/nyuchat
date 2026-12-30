'use client';

import type { UiActor, UiBlock } from '@/lib/chat/uiTypes';
import { speakerColorIndex } from '@/lib/chat/speakerIdentity';

const COLORS = [
  'border-purple-500/40 bg-purple-500/10',
  'border-emerald-500/40 bg-emerald-500/10',
  'border-amber-500/40 bg-amber-500/10',
  'border-sky-500/40 bg-sky-500/10',
  'border-rose-500/40 bg-rose-500/10',
  'border-teal-500/40 bg-teal-500/10',
];

export function renderActionText(content: string) {
  return content.split(/(\*[^*]+\*)/g).map((part, index) =>
    part.startsWith('*') && part.endsWith('*') && part.length > 2 ? (
      <span key={index} className="text-purple-300 italic">{part}</span>
    ) : (
      <span key={index}>{part}</span>
    )
  );
}

export function SpeakerBubble({
  block,
  actor,
  showHeader,
}: {
  block: UiBlock;
  actor?: UiActor;
  showHeader: boolean;
}) {
  const name = actor?.display_name ?? block.displayName ?? block.raw_label ?? block.rawLabel ?? 'Unknown';
  const initials = name.split(/\s+/).slice(0, 2).map((word) => word[0]).join('').toUpperCase();
  const color = COLORS[speakerColorIndex(actor?.color_seed ?? name) % COLORS.length];
  return (
    <div className="flex gap-3">
      <div className="h-9 w-9 shrink-0 overflow-hidden rounded-full border border-zinc-800 bg-zinc-900 grid place-items-center text-[11px] font-semibold text-zinc-300">
        {actor?.avatar_url ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={actor.avatar_url} alt={name} className="h-full w-full object-cover" />
        ) : initials}
      </div>
      <div className={`max-w-[82%] rounded-2xl border px-4 py-3 ${color}`}>
        {showHeader && (
          <div className="mb-1 text-[10px] font-mono uppercase tracking-[0.18em] text-zinc-400">
            {name}{actor?.role_label ? ` · ${actor.role_label}` : ''}{!actor && block.kind === 'unknown_speech' ? ' · unknown' : ''}
          </div>
        )}
        <div className="whitespace-pre-wrap text-[15px] leading-6 text-zinc-100">
          {renderActionText(block.content)}
        </div>
      </div>
    </div>
  );
}
