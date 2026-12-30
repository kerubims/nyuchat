'use client';

import { useState } from 'react';
import { ArrowsClockwise, GitBranch, Translate } from '@phosphor-icons/react';
import type { UiActor, UiMessage } from '@/lib/chat/uiTypes';
import { parseSpeakerBlocks } from '@/lib/chat/speakerParser';
import { toRosterActor } from '@/lib/chat/roster';
import { SpeakerBubble } from './SpeakerBubble';

export function MessageGroup({
  message,
  actors,
  previousSpeakerIds,
  onRegenerate,
  canRegenerate = true,
  onBranch,
}: {
  message: UiMessage;
  actors: UiActor[];
  previousSpeakerIds: string[];
  onRegenerate?: (id: string) => void;
  canRegenerate?: boolean;
  onBranch?: (id: string) => void;
}) {
  const [translated, setTranslated] = useState<Record<number, string>>({});
  const [translating, setTranslating] = useState(false);
  const parsed = message.blocks?.length
    ? message.blocks
    : parseSpeakerBlocks(message.content, { actors: actors.map(toRosterActor) }).blocks.map((block) => ({
        actor_id: block.actorId,
        ordinal: block.ordinal,
        kind: block.kind,
        raw_label: block.rawLabel,
        displayName: block.displayName,
        content: block.content,
      }));
  const speakerIds = [...new Set(parsed.map((block) => block.actor_id ?? block.raw_label ?? 'unknown'))];
  const translate = async () => {
    setTranslating(true);
    try {
      const next: Record<number, string> = {};
      for (const block of parsed) {
        const res = await fetch('/api/translate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: block.content }),
        });
        if (res.ok) {
          const data = await res.json();
          next[block.ordinal] = data.translated ?? data.text ?? block.content;
        }
      }
      setTranslated(next);
    } finally {
      setTranslating(false);
    }
  };

  return (
    <div className="space-y-2">
      {parsed.map((block) => {
        const actor = actors.find((item) => item.id === block.actor_id);
        const showHeader =
          speakerIds.length > 1 ||
          actor?.kind === 'npc' ||
          !actor ||
          !previousSpeakerIds.includes(block.actor_id ?? '');
        return (
          <SpeakerBubble
            key={`${message.id}-${block.ordinal}`}
            block={{ ...block, content: translated[block.ordinal] ?? block.content }}
            actor={actor}
            showHeader={showHeader}
          />
        );
      })}
      {message.isStreaming && !parsed.length && (
        <div className="pl-12 text-sm text-zinc-500">typing…</div>
      )}
      {!message.isStreaming && message.id && (
        <div className="flex gap-1 pl-12">
          <button onClick={translate} disabled={translating} className="rounded-md p-1.5 text-zinc-500 hover:bg-zinc-900 hover:text-zinc-200" title="Translate blocks">
            <Translate size={15} />
          </button>
          {onRegenerate && canRegenerate && (
            <button onClick={() => onRegenerate(message.id!)} className="rounded-md p-1.5 text-zinc-500 hover:bg-zinc-900 hover:text-zinc-200" title="Regenerate">
              <ArrowsClockwise size={15} />
            </button>
          )}
          {onBranch && (
            <button onClick={() => onBranch(message.id!)} className="rounded-md p-1.5 text-zinc-500 hover:bg-zinc-900 hover:text-zinc-200" title="Branch from here">
              <GitBranch size={15} />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
