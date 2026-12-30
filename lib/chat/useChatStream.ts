'use client';

import { useCallback, useRef, useState } from 'react';
import { createSpeakerStreamParser } from './speakerParser';
import type {
  ChatMessageDTO,
  CostSource,
  RosterActor,
  SceneStateV1,
  SpeakerBlock,
  SseV2Event,
} from './types';

/** Safe UUID generator — works on HTTP (non-secure) contexts too */
export function safeUUID(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export interface UsageStats {
  promptTokens: number;
  completionTokens: number;
  totalCost: number;
  costSource: CostSource;
}

interface UseChatStreamOptions {
  activeSessionId: string | null;
  temperature: number;
  actors: RosterActor[];
  onActorsUpdated: (next: RosterActor[]) => void;
  onSceneUpdated: (scene: SceneStateV1) => void;
  onSessionsRefresh?: () => void;
}

function toProvisionalSpeakerBlocks(
  drafts: ReturnType<ReturnType<typeof createSpeakerStreamParser>['push']>['blocks'],
  messageId: string
): SpeakerBlock[] {
  return drafts.map((b) => ({
    id: `${messageId}-prov-${b.ordinal}`,
    message_id: messageId,
    actor_id: b.actorId,
    ordinal: b.ordinal,
    kind: b.kind,
    raw_label: b.rawLabel,
    content: b.content,
    diagnostics: b.diagnostics,
    display_name: b.displayName,
    avatar_url: b.avatarUrl,
    color_seed: b.colorSeed,
    initials: b.initials,
  }));
}

export function useChatStream({
  activeSessionId,
  temperature,
  actors,
  onActorsUpdated,
  onSceneUpdated,
  onSessionsRefresh,
}: UseChatStreamOptions) {
  const [messages, setMessages] = useState<ChatMessageDTO[]>([]);
  const [usage, setUsage] = useState<UsageStats>({
    promptTokens: 0,
    completionTokens: 0,
    totalCost: 0,
    costSource: 'unknown',
  });
  const [streaming, setStreaming] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState('');

  const abortRef = useRef<AbortController | null>(null);
  const actorsRef = useRef(actors);
  actorsRef.current = actors;

  const stopStream = useCallback(() => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
  }, []);

  const consumeSseStream = useCallback(
    async (
      res: Response,
      initialAssistantId: string,
      snapshotOnFail?: () => void
    ) => {
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let rawAcc = '';
      let currentId = initialAssistantId;
      let sawV2Final = false;
      const parser = createSpeakerStreamParser(actorsRef.current);

      const applyEvent = (rawPayload: string) => {
        const payload = rawPayload.replace(/^data:\s*/, '').trim();
        if (!payload || payload === '[DONE]') return;
        let parsed: (SseV2Event & {
          token?: string;
          final?: string | object;
          messageId?: string;
          error?: string;
          usage?: {
            prompt_tokens: number;
            completion_tokens: number;
            cost_usd: number | null;
            cost_source?: CostSource;
          };
        }) | null = null;
        try {
          parsed = JSON.parse(payload);
        } catch {
          return;
        }
        if (!parsed) return;

        // Typed SSE v2 events
        if (parsed.type === 'meta') {
          return;
        }
        if (parsed.type === 'error') {
          setChatError(parsed.error);
          setMessages((prev) =>
            prev.map((x) =>
              x.id === currentId
                ? {
                    ...x,
                    content: rawAcc ? `${rawAcc}\n\n[error: ${parsed!.error}]` : `[error: ${parsed!.error}]`,
                    isStreaming: false,
                    isRegenerating: false,
                  }
                : x
            )
          );
          return;
        }
        if (parsed.type === 'token' && typeof parsed.token === 'string') {
          rawAcc += parsed.token;
          const step = parser.push(parsed.token);
          const provisionalBlocks = toProvisionalSpeakerBlocks(step.blocks, currentId);
          setMessages((prev) =>
            prev.map((x) =>
              x.id === currentId
                ? { ...x, content: rawAcc, blocks: provisionalBlocks }
                : x
            )
          );
          return;
        }
        if (parsed.type === 'block') {
          // Provisional blocks are updated smoothly from the shared incremental parser above.
          return;
        }
        if (parsed.type === 'final') {
          sawV2Final = true;
          const finalId = parsed.messageId;
          rawAcc = parsed.content;
          setMessages((prev) =>
            prev.map((x) =>
              x.id === currentId
                ? {
                    ...x,
                    id: finalId,
                    seq: parsed!.seq ?? x.seq,
                    content: parsed!.content,
                    blocks: parsed!.blocks,
                    isStreaming: false,
                    isRegenerating: false,
                  }
                : x
            )
          );
          currentId = finalId;
          if (parsed.newActors && parsed.newActors.length > 0) {
            const existingIds = new Set(actorsRef.current.map((a) => a.id));
            const merged = [
              ...actorsRef.current,
              ...parsed.newActors.filter((a) => !existingIds.has(a.id)),
            ];
            onActorsUpdated(merged);
          }
          if (parsed.scene) {
            onSceneUpdated(parsed.scene);
          }
          const speakers = Array.from(
            new Set((parsed.blocks ?? []).map((b) => b.display_name).filter(Boolean))
          );
          setLiveAnnouncement(
            speakers.length ? `Reply from ${speakers.join(' and ')} received.` : 'Reply received.'
          );
          return;
        }
        if (parsed.type === 'usage' && parsed.usage) {
          setUsage((prev) => {
            const nextSource: CostSource =
              parsed!.usage?.cost_source === 'provider' || prev.costSource === 'provider'
                ? 'provider'
                : parsed!.usage?.cost_source ?? 'unknown';
            return {
              promptTokens: prev.promptTokens + (parsed!.usage?.prompt_tokens ?? 0),
              completionTokens: prev.completionTokens + (parsed!.usage?.completion_tokens ?? 0),
              totalCost: Number((prev.totalCost + (parsed!.usage?.cost_usd ?? 0)).toFixed(6)),
              costSource: nextSource,
            };
          });
          return;
        }

        // Legacy SSE fallback (handles messageId and usage independently!)
        const legacy = parsed as {
          token?: string;
          final?: string;
          messageId?: string;
          error?: string;
          usage?: {
            prompt_tokens: number;
            completion_tokens: number;
            cost_usd: number | null;
            cost_source?: CostSource;
          };
        };
        if (legacy.error) {
          setMessages((prev) =>
            prev.map((x) =>
              x.id === currentId
                ? {
                    ...x,
                    content: rawAcc + `\n\n[error: ${legacy.error}]`,
                    isStreaming: false,
                    isRegenerating: false,
                  }
                : x
            )
          );
          return;
        }
        if (typeof legacy.final === 'string' && !sawV2Final) {
          rawAcc = legacy.final;
          const flushed = parser.flush();
          setMessages((prev) =>
            prev.map((x) =>
              x.id === currentId
                ? {
                    ...x,
                    content: legacy.final as string,
                    blocks: toProvisionalSpeakerBlocks(flushed.blocks, currentId),
                  }
                : x
            )
          );
        }
        if (legacy.messageId) {
          const targetId = legacy.messageId;
          setMessages((prev) => prev.map((x) => (x.id === currentId ? { ...x, id: targetId } : x)));
          currentId = targetId;
        }
        if (typeof legacy.token === 'string' && !parsed.type) {
          rawAcc += legacy.token;
          const step = parser.push(legacy.token);
          setMessages((prev) =>
            prev.map((x) =>
              x.id === currentId
                ? { ...x, content: rawAcc, blocks: toProvisionalSpeakerBlocks(step.blocks, currentId) }
                : x
            )
          );
        }
        if (legacy.usage) {
          setUsage((prev) => ({
            promptTokens: prev.promptTokens + (legacy.usage?.prompt_tokens ?? 0),
            completionTokens: prev.completionTokens + (legacy.usage?.completion_tokens ?? 0),
            totalCost: Number((prev.totalCost + (legacy.usage?.cost_usd ?? 0)).toFixed(6)),
            costSource: legacy.usage?.cost_source ?? prev.costSource,
          }));
        }
      };

      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const frames = buf.split('\n\n');
          buf = frames.pop() ?? '';
          for (const frame of frames) {
            const lines = frame.split('\n');
            for (const line of lines) {
              if (line.trim().startsWith('data:')) {
                applyEvent(line);
              }
            }
          }
        }
        if (buf.trim().startsWith('data:')) {
          applyEvent(buf);
        }
      } catch (err) {
        if (snapshotOnFail) snapshotOnFail();
        if (err instanceof Error && err.name === 'AbortError') {
          setChatError('Generation stopped.');
        } else {
          setChatError('Stream interrupted. Your previous history is safe.');
        }
      } finally {
        setMessages((prev) => prev.map((x) => ({ ...x, isStreaming: false, isRegenerating: false })));
        setStreaming(false);
        abortRef.current = null;
        if (onSessionsRefresh) onSessionsRefresh();
      }
    },
    [onActorsUpdated, onSceneUpdated, onSessionsRefresh]
  );

  const sendMessage = useCallback(
    async (args: {
      text: string;
      editMessageId?: string | null;
      addressedActorIds?: string[];
    }) => {
      if (!activeSessionId || !args.text.trim() || streaming) return;
      const content = args.text.trim();
      const newUserMsgId = safeUUID();
      const placeholderAssistantId = safeUUID();
      const snapshot = messages;

      setMessages((m) => {
        let base = m;
        if (args.editMessageId) {
          const idx = m.findIndex((x) => x.id === args.editMessageId);
          if (idx !== -1) base = m.slice(0, idx);
        }
        return [
          ...base,
          { id: newUserMsgId, sender: 'user', content },
          { id: placeholderAssistantId, sender: 'assistant', content: '', blocks: [], isStreaming: true },
        ];
      });
      setChatError(null);
      setStreaming(true);

      const controller = new AbortController();
      abortRef.current = controller;

      let res: Response;
      try {
        res = await fetch('/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId: activeSessionId,
            message: content,
            temperature,
            editMessageId: args.editMessageId || undefined,
            clientMsgId: newUserMsgId,
            addressedActorIds: args.addressedActorIds?.length ? args.addressedActorIds : undefined,
            streamVersion: 2,
          }),
          signal: controller.signal,
        });
      } catch (err) {
        if (args.editMessageId) setMessages(snapshot);
        else setMessages((m) => m.filter((x) => x.id !== placeholderAssistantId));
        setChatError(
          err instanceof Error && err.name === 'AbortError'
            ? 'Request canceled.'
            : 'Connection failed. Please retry.'
        );
        setStreaming(false);
        abortRef.current = null;
        return;
      }

      if (!res.ok) {
        const err = await res.json().catch(() => null);
        if (args.editMessageId) {
          setMessages(snapshot);
        } else {
          setMessages((m) => m.filter((x) => x.id !== placeholderAssistantId));
        }
        setChatError(err?.error ?? `Server returned ${res.status}. Please retry.`);
        setStreaming(false);
        abortRef.current = null;
        return;
      }

      await consumeSseStream(
        res,
        placeholderAssistantId,
        args.editMessageId ? () => setMessages(snapshot) : undefined
      );
    },
    [activeSessionId, consumeSseStream, messages, streaming, temperature]
  );

  const regenerateMessage = useCallback(
    async (assistantMessageId: string) => {
      const targetIndex = messages.findIndex((m) => m.id === assistantMessageId);
      if (targetIndex === -1 || streaming || !activeSessionId) return;
      const isLastAssistant =
        messages[targetIndex].sender === 'assistant' &&
        !messages.slice(targetIndex + 1).some((m) => m.sender === 'assistant');
      if (!isLastAssistant) return;

      const snapshot = messages;
      const newAssistantId = safeUUID();
      setChatError(null);
      setStreaming(true);

      setMessages((m) => {
        const idx = m.findIndex((x) => x.id === assistantMessageId);
        if (idx === -1) return m;
        return [
          ...m.slice(0, idx),
          { id: newAssistantId, sender: 'assistant', content: '', blocks: [], isStreaming: true, isRegenerating: true },
        ];
      });

      const controller = new AbortController();
      abortRef.current = controller;

      let res: Response;
      try {
        res = await fetch('/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId: activeSessionId,
            regenerateMessageId: assistantMessageId,
            temperature,
            streamVersion: 2,
          }),
          signal: controller.signal,
        });
      } catch {
        setMessages(snapshot);
        setChatError('Regenerate failed. Original reply restored.');
        setStreaming(false);
        abortRef.current = null;
        return;
      }

      if (!res.ok) {
        const err = await res.json().catch(() => null);
        setMessages(snapshot);
        setChatError(err?.error ?? `Regenerate failed (status ${res.status}). Original reply restored.`);
        setStreaming(false);
        abortRef.current = null;
        return;
      }

      await consumeSseStream(res, newAssistantId, () => setMessages(snapshot));
    },
    [activeSessionId, consumeSseStream, messages, streaming, temperature]
  );

  return {
    messages,
    setMessages,
    usage,
    setUsage,
    streaming,
    chatError,
    setChatError,
    liveAnnouncement,
    sendMessage,
    regenerateMessage,
    stopStream,
  };
}
