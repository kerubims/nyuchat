'use client';

import { useCallback, useRef, useState } from 'react';
import type { UiActor, UiBlock, UiMessage } from './uiTypes';

export interface ChatUsage {
  prompt_tokens: number;
  completion_tokens: number;
  cost_usd: number | null;
  cost_source?: string;
}

export function useChatStream(args: {
  onUsage: (usage: ChatUsage) => void;
  onActors?: (actors: UiActor[]) => void;
  onError: (error: string) => void;
}) {
  const [streaming, setStreaming] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const run = useCallback(
    async (options: {
      payload: Record<string, unknown>;
      assistantId: string;
      setMessages: React.Dispatch<React.SetStateAction<UiMessage[]>>;
    }): Promise<boolean> => {
      const controller = new AbortController();
      abortRef.current = controller;
      setStreaming(true);
      let currentId = options.assistantId;
      let acc = '';
      try {
        const res = await fetch('/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...options.payload, streamVersion: 2 }),
          signal: controller.signal,
        });
        if (!res.ok || !res.body) {
          const error = await res.json().catch(() => null);
          args.onError(error?.error ?? `Server returned ${res.status}. Your message is saved — try again.`);
          return false;
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n\n');
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            const payload = line.replace(/^data:\s*/, '').trim();
            if (!payload || payload === '[DONE]') continue;
            let event: {
              type?: string;
              token?: string;
              final?: string;
              content?: string;
              messageId?: string;
              blocks?: UiBlock[];
              usage?: ChatUsage;
              error?: string;
              actors?: { id: string; displayName: string; kind: string; status: string; roleLabel?: string | null }[];
            };
            try {
              event = JSON.parse(payload);
            } catch {
              continue;
            }
            if (event.error) args.onError(event.error);
            if (event.actors && args.onActors) {
              args.onActors(
                event.actors.map((actor) => ({
                  id: actor.id,
                  display_name: actor.displayName,
                  kind: actor.kind,
                  status: actor.status,
                  role_label: actor.roleLabel,
                }))
              );
            }
            if (event.token) {
              acc += event.token;
              const content = acc;
              options.setMessages((messages) =>
                messages.map((message) => (message.id === currentId ? { ...message, content } : message))
              );
            }
            if (event.type === 'blocks' && event.blocks) {
              const blocks = event.blocks;
              options.setMessages((messages) =>
                messages.map((message) => (message.id === currentId ? { ...message, blocks } : message))
              );
            }
            if (event.final || event.content) {
              acc = event.final ?? event.content ?? acc;
              const content = acc;
              const blocks = event.blocks;
              options.setMessages((messages) =>
                messages.map((message) =>
                  message.id === currentId ? { ...message, content, blocks: blocks ?? message.blocks } : message
                )
              );
            }
            if (event.messageId) {
              const nextId = event.messageId;
              options.setMessages((messages) =>
                messages.map((message) => (message.id === currentId ? { ...message, id: nextId } : message))
              );
              currentId = nextId;
            }
            if (event.usage) args.onUsage(event.usage);
          }
        }
        return true;
      } catch (error) {
        if ((error as Error).name !== 'AbortError') {
          args.onError('Connection failed. Your message is saved — try again.');
        }
        return false;
      } finally {
        options.setMessages((messages) =>
          messages.map((message) => ({ ...message, isStreaming: false, isRegenerating: false }))
        );
        setStreaming(false);
        abortRef.current = null;
      }
    },
    [args]
  );

  const abort = useCallback(() => abortRef.current?.abort(), []);
  return { streaming, run, abort };
}
