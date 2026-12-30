'use client';

import { useEffect, useState, useCallback, useRef } from 'react';
import { useParams, useSearchParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { motion, AnimatePresence } from 'motion/react';
import { SidebarSimple, Brain, Coins, BookOpen, Circle, PencilSimple } from '@phosphor-icons/react';

import { SessionSidebar } from '@/components/chat/SessionSidebar';
import { ChatMessage } from '@/components/chat/ChatMessage';
import { MessageGroup } from '@/components/chat/MessageGroup';
import { CastDrawer } from '@/components/chat/CastDrawer';
import { useChatStream } from '@/lib/chat/useChatStream';
import type { UiActor, UiMessage } from '@/lib/chat/uiTypes';
import { ChatInput } from '@/components/chat/ChatInput';
import { TokenModal } from '@/components/chat/TokenModal';
import { RagInspectorModal, type RagInspectorState } from '@/components/chat/RagInspectorModal';
import { StoryViewerModal } from '@/components/chat/StoryViewerModal';

/** Safe UUID generator — works on HTTP (non-secure) contexts too */
function safeUUID(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // Fallback for HTTP contexts where crypto.randomUUID is unavailable
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

type Character = {
  id: string;
  name: string;
  avatar_url: string | null;
  gender: string;
  persona: string;
  greeting: string;
  scenario: string;
};

type Message = UiMessage;

type Session = {
  id: string;
  title: string;
  created_at?: string;
  character?: { id: string; name: string; avatar_url: string | null };
  total_prompt_tokens?: number;
  total_completion_tokens?: number;
  total_cost_usd?: number;
  parent_session_id?: string | null;
  branch_label?: string | null;
  castSummary?: { presentNames: string[]; npcCount: number; totalActors: number };
};

type Fact = {
  id: string;
  subject: string;
  predicate: string;
  object: string;
  raw_fact: string;
  created_at: string;
};

type UsageStats = {
  promptTokens: number;
  completionTokens: number;
  totalCost: number;
};

export default function DedicatedChatRoom() {
  const params = useParams();
  const searchParams = useSearchParams();
  const router = useRouter();

  const characterId = params?.characterId as string;
  const initialSessionId = searchParams?.get('sessionId');

  const [character, setCharacter] = useState<Character | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);

  // Settings
  const [temperature, setTemperature] = useState<number>(0.9);
  const [actors, setActors] = useState<UiActor[]>([]);
  const [castOpen, setCastOpen] = useState(false);

  // Editing state
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);

  // Usage & Token tracking
  const [usage, setUsage] = useState<UsageStats>({
    promptTokens: 0,
    completionTokens: 0,
    totalCost: 0,
  });

  // UI state & Modals
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [liveAnnouncement, setLiveAnnouncement] = useState('');
  const [loading, setLoading] = useState(true);

  const [showTokenModal, setShowTokenModal] = useState(false);
  const [showRagModal, setShowRagModal] = useState(false);
  const [showStoryModal, setShowStoryModal] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);

  const [ragState, setRagState] = useState<RagInspectorState>({
    global_summary: null,
    current_state: null,
    facts: [],
  });

  const { streaming, run: runChatStream } = useChatStream({
    onUsage: (usageEvent) =>
      setUsage((prev) => ({
        promptTokens: prev.promptTokens + usageEvent.prompt_tokens,
        completionTokens: prev.completionTokens + usageEvent.completion_tokens,
        totalCost: Number((prev.totalCost + (usageEvent.cost_usd || 0)).toFixed(6)),
      })),
    onActors: (nextActors) =>
      setActors((prev) => {
        const byId = new Map(prev.map((actor) => [actor.id, actor]));
        for (const actor of nextActors) byId.set(actor.id, { ...byId.get(actor.id), ...actor });
        return [...byId.values()];
      }),
    onError: setChatError,
  });

  const messagesContainerRef = useRef<HTMLDivElement>(null);

  // Scroll ONLY the message list container so header is 100% permanently fixed
  useEffect(() => {
    const el = messagesContainerRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 220;
    if (nearBottom) el.scrollTop = el.scrollHeight;
  }, [messages]);

  const loadCharacter = useCallback(async () => {
    const res = await fetch(`/api/characters/${characterId}`);
    if (!res.ok) {
      router.push('/characters');
      return null;
    }
    const data = await res.json();
    setCharacter(data);
    return data;
  }, [characterId, router]);

  const loadSessions = useCallback(async () => {
    const res = await fetch('/api/sessions');
    const data: Session[] = await res.json();
    const charSessions = data.filter((s) => (s.character?.id || (s as unknown as { character_id: string }).character_id) === characterId);
    setSessions(charSessions);
    return charSessions;
  }, [characterId]);

  const openSession = useCallback(async (sessionId: string, skipHistory?: boolean) => {
    setActiveSessionId(sessionId);
    setEditingMessageId(null);
    // Keep the session in the URL so a reload returns to the same room.
    if (!skipHistory) {
      router.replace(`/chat/${characterId}?sessionId=${sessionId}`, { scroll: false });
    }
    const res = await fetch(`/api/sessions/${sessionId}`);
    if (res.ok) {
      const data = await res.json();
      const loadedMsgs = (data.messages || []).map((m: { id?: string; sender: string; content: string }) => ({ ...m, id: m.id || safeUUID() }));
      setMessages(loadedMsgs);
      setActors(data.actors ?? []);
      setUsage({
        promptTokens: data.session?.total_prompt_tokens || 0,
        completionTokens: data.session?.total_completion_tokens || 0,
        totalCost: data.session?.total_cost_usd || 0,
      });
    }
  }, [characterId, router]);

  const createNewSession = useCallback(async () => {
    if (!character) return;
    const res = await fetch('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ characterId: character.id }),
    });
    const s = await res.json();
    await loadSessions();
    setActiveSessionId(s.id);
    setActors(s.actors ?? []);
    await openSession(s.id, true);
    setUsage({ promptTokens: 0, completionTokens: 0, totalCost: 0 });
  }, [character, loadSessions]);

  const deleteSession = async (sessionId: string) => {
    try {
      const res = await fetch(`/api/sessions/${sessionId}`, { method: 'DELETE' });
      if (res.ok) {
        const remaining = sessions.filter((s) => s.id !== sessionId);
        setSessions(remaining);
        if (activeSessionId === sessionId) {
          if (remaining.length > 0) openSession(remaining[0].id);
          else createNewSession();
        }
      }
    } catch (err) {
      console.error(err);
    }
  };

  useEffect(() => {
    (async () => {
      setLoading(true);
      const ch = await loadCharacter();
      if (ch) {
        const list = await loadSessions();
        if (initialSessionId) {
          const matched = list.find((s) => s.id === initialSessionId);
          if (matched) {
            await openSession(matched.id);
          } else {
            // initialSessionId may belong to a different character (cross-character
            // deep-link). Fetch it unfiltered rather than silently opening list[0],
            // which previously caused regenerate() to run against the wrong session.
            try {
              const res = await fetch(`/api/sessions/${initialSessionId}`);
              if (res.ok) {
                await openSession(initialSessionId);
              } else if (list.length > 0) {
                await openSession(list[0].id);
              } else {
                await createNewSession();
              }
            } catch {
              if (list.length > 0) await openSession(list[0].id);
              else await createNewSession();
            }
          }
        } else if (list.length > 0) {
          await openSession(list[0].id);
        } else {
          await createNewSession();
        }
      }
      setLoading(false);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [characterId]);

  const fetchRagFacts = async () => {
    if (!activeSessionId) return;
    try {
      const res = await fetch(`/api/sessions/${activeSessionId}/facts`);
      if (res.ok) {
        const data = await res.json();
        setRagState(data);
      }
    } catch (err) {
      console.error(err);
    }
    setShowRagModal(true);
  };

  const handleCopy20Chats = useCallback(() => {
    const last20 = messages.slice(-20);
    const text = last20
      .map((m) => {
        if (m.sender === 'user') return `[User]: ${m.content}`;
        if (m.blocks?.length) {
          return m.blocks
            .map((block) => `[${actors.find((actor) => actor.id === block.actor_id)?.display_name ?? block.raw_label ?? character?.name ?? 'AI'}]: ${block.content}`)
            .join('\n');
        }
        return `[${character?.name || 'AI'}]: ${m.content}`;
      })
      .join('\n\n');
    const fullExport = `=== CHAT DEBUG (LAST 20 MESSAGES) ===\nSession: ${activeSessionId}\nCharacter: ${character?.name}\nTime: ${new Date().toLocaleString()}\n\n${text}`;
    navigator.clipboard.writeText(fullExport);
  }, [messages, character, activeSessionId, actors]);

  const handleCopyFacts = useCallback(async () => {
    if (!activeSessionId) return;
    try {
      const res = await fetch(`/api/sessions/${activeSessionId}/facts`);
      if (!res.ok) return;
      const data = await res.json();
      const facts: Fact[] = data.facts ?? [];
      const lines = facts.map((f) => `- ${f.subject} ${f.predicate} ${f.object}`);
      const fullExport = `=== INDEXED FACTS DEBUG ===\nSession: ${activeSessionId}\nCharacter: ${character?.name}\nTime: ${new Date().toLocaleString()}\nCount: ${facts.length}\n\n${facts.length ? lines.join('\n') : '(none indexed)'}\n\n=== GLOBAL SUMMARY ===\n${data.global_summary ?? '(none)'}\n\n=== CURRENT STATE ===\n${data.current_state ?? '(none)'}`;
      await navigator.clipboard.writeText(fullExport);
    } catch (err) {
      console.error('Copy facts failed', err);
    }
  }, [activeSessionId, character]);

  // Fork the session at a character message: copy everything up to that message
  // (chat history, summary, facts) into a new session, then switch to it.
  const handleBranch = useCallback(
    async (assistantMessageId: string) => {
      if (!activeSessionId || streaming) return;
      try {
        const res = await fetch(`/api/sessions/${activeSessionId}/branch`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ upToMessageId: assistantMessageId }),
        });
        if (!res.ok) {
          const e = await res.json().catch(() => null);
          setChatError(e?.error ?? `Branch failed (status ${res.status}).`);
          return;
        }
        const { branch } = await res.json();
        await loadSessions();
        await openSession(branch.id);
      } catch (err) {
        setChatError('Branch failed unexpectedly. Please try again.');
        console.error('Branch failed', err);
      }
    },
    [activeSessionId, streaming, loadSessions, openSession]
  );

  const handleSendMessage = async (text: string) => {
    if (!activeSessionId || !text.trim() || streaming) return;
    const currentEditId = editingMessageId || null;
    if (currentEditId) setEditingMessageId(null);
    const content = text.trim();
    const newUserMsgId = safeUUID();
    const assistantId = safeUUID();
    const addressedActorIds = actors
      .filter((actor) => actor.kind !== 'user' && new RegExp(`@${actor.display_name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(content))
      .map((actor) => actor.id);
    setMessages((m) => {
      let base = m;
      if (currentEditId) {
        const targetIndex = m.findIndex((x) => x.id === currentEditId);
        if (targetIndex !== -1) base = m.slice(0, targetIndex);
      }
      return [
        ...base,
        { id: newUserMsgId, sender: 'user', content },
        { id: assistantId, sender: 'assistant', content: '', blocks: [], isStreaming: true },
      ];
    });
    setChatError(null);
    const ok = await runChatStream({
      assistantId,
      setMessages,
      payload: {
        sessionId: activeSessionId,
        message: content,
        temperature,
        editMessageId: currentEditId || undefined,
        clientMsgId: newUserMsgId,
        addressedActorIds: addressedActorIds.length ? addressedActorIds : undefined,
      },
    });
    if (ok) {
      setLiveAnnouncement('Reply complete');
      const actorsRes = await fetch(`/api/sessions/${activeSessionId}/actors`);
      if (actorsRes.ok) setActors((await actorsRes.json()).actors ?? []);
      void loadSessions();
    }
  };

  const handleRegenerate = async (assistantMessageId: string) => {
    const targetIndex = messages.findIndex((m) => m.id === assistantMessageId);
    if (targetIndex === -1 || streaming || !activeSessionId) return;
    const isLastAssistant =
      messages[targetIndex].sender === 'assistant' &&
      !messages.slice(targetIndex + 1).some((m) => m.sender === 'assistant');
    if (!isLastAssistant) return;
    const original = messages[targetIndex];
    const newAssistantId = safeUUID();
    setChatError(null);
    setMessages((m) => {
      const idx = m.findIndex((x) => x.id === assistantMessageId);
      if (idx === -1) return m;
      return [
        ...m.slice(0, idx),
        { id: newAssistantId, sender: 'assistant', content: '', blocks: [], isStreaming: true, isRegenerating: true },
      ];
    });
    const ok = await runChatStream({
      assistantId: newAssistantId,
      setMessages,
      payload: {
        sessionId: activeSessionId,
        regenerateMessageId: assistantMessageId,
        temperature,
      },
    });
    if (!ok) {
      setMessages((m) => {
        const idx = m.findIndex((x) => x.id === newAssistantId);
        if (idx === -1) return m;
        return [...m.slice(0, idx), { ...original, isStreaming: false, isRegenerating: false }, ...m.slice(idx + 1)];
      });
    } else {
      setLiveAnnouncement('Reply complete');
    }
  };

  const handleEditRequest = (messageId: string, content: string) => {
    setEditingMessageId(messageId);
    window.dispatchEvent(new CustomEvent('setChatInput', { detail: content }));
  };

  const handleCancelEdit = () => {
    setEditingMessageId(null);
    window.dispatchEvent(new CustomEvent('setChatInput', { detail: '' }));
  };

  if (loading || !character) {
    return (
      <main className="h-screen w-screen grid place-items-center bg-zinc-950 text-zinc-500 p-8">
        <div className="flex flex-col gap-3 items-center">
          <div className="h-8 w-8 rounded-full border-2 border-zinc-800 border-t-zinc-300 animate-spin" />
          <p className="text-xs font-mono">Entering chat room...</p>
        </div>
      </main>
    );
  }

  return (
    <main className="h-screen w-screen flex bg-zinc-950 text-zinc-100 overflow-hidden">
      {/* Session Sidebar Component */}
      <SessionSidebar
        sessions={sessions}
        activeSessionId={activeSessionId}
        onSelectSession={(id) => openSession(id)}
        onNewSession={createNewSession}
        onDeleteSession={deleteSession}
        characterName={character.name}
        temperature={temperature}
        setTemperature={setTemperature}
        usageStats={usage}
        isOpen={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
      />

      {/* Main Workspace */}
      <section className="flex-1 flex flex-col min-h-0 relative overflow-hidden">
        {/* Header Bar - Permanently Fixed at Top */}
        <header className="h-14 px-4 md:px-6 border-b border-zinc-900 flex items-center justify-between shrink-0 bg-zinc-950 z-30 select-none">
          <div className="flex items-center gap-3 min-w-0">
            <button
              onClick={() => setSidebarOpen(true)}
              className="p-1.5 rounded-lg bg-zinc-900 text-zinc-400 hover:text-zinc-100 transition-colors"
              title="Toggle Sidebar"
            >
              <SidebarSimple size={18} />
            </button>

            <Avatar url={character.avatar_url} name={character.name} />

            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold text-zinc-100 truncate">{character.name}</h2>
                <span className="text-[10px] font-mono text-zinc-500 bg-zinc-900 px-1.5 py-0.5 rounded border border-zinc-800">
                  {character.gender}
                </span>
              </div>
              <p className="text-[11px] font-mono text-zinc-500 truncate flex items-center gap-1">
                <Circle size={6} weight="fill" className={streaming ? 'text-purple-400 animate-pulse' : 'text-emerald-500'} />
                <span>{streaming ? 'typing...' : 'online'}</span>
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={() => setCastOpen(true)}
              className="flex items-center gap-2 px-3 py-1.5 rounded-xl bg-zinc-900 border border-zinc-800 text-zinc-300 hover:text-zinc-100 hover:bg-zinc-800 text-xs font-medium transition-colors"
              title="Cast and NPCs"
            >
              <span className="flex -space-x-1">
                {actors.filter((actor) => actor.status === 'present' && actor.kind !== 'user').slice(0, 4).map((actor) => (
                  <span key={actor.id} className="grid h-5 w-5 place-items-center rounded-full border border-zinc-950 bg-zinc-700 text-[9px] font-semibold">
                    {actor.display_name.slice(0, 1)}
                  </span>
                ))}
              </span>
              <span className="hidden sm:inline">
                Cast {actors.filter((actor) => actor.kind === 'npc').length ? `· ${actors.filter((actor) => actor.kind === 'npc').length} NPC` : ''}
              </span>
            </button>
            <button
              onClick={() => setShowStoryModal(true)}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-900 border border-zinc-800 text-zinc-300 hover:text-zinc-100 hover:bg-zinc-800 text-xs font-medium transition-colors"
              title="Story Journal"
            >
              <BookOpen size={16} className="text-amber-400" />
              <span className="hidden sm:inline">Journal</span>
            </button>

            <button
              onClick={() => setShowTokenModal(true)}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-900 border border-zinc-800 text-zinc-300 hover:text-zinc-100 hover:bg-zinc-800 text-xs font-medium transition-colors"
              title="Token Usage"
            >
              <Coins size={16} className="text-emerald-400" />
              <span className="hidden sm:inline">Tokens</span>
            </button>

            <button
              onClick={fetchRagFacts}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-900 border border-zinc-800 text-zinc-300 hover:text-zinc-100 hover:bg-zinc-800 text-xs font-medium transition-colors"
              title="RAG Memory Inspector"
            >
              <Brain size={16} className="text-purple-400" />
              <span className="hidden sm:inline">Memory</span>
            </button>

            <Link
              href={`/characters/${character.id}/edit`}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-900 border border-zinc-800 text-zinc-300 hover:text-zinc-100 hover:bg-zinc-800 text-xs font-medium transition-colors"
              title="Edit Persona Karakter"
            >
              <PencilSimple size={16} className="text-purple-400" />
              <span className="hidden sm:inline">Edit Persona</span>
            </Link>
          </div>
        </header>

        {/* Message Log - Strictly Scrollable Inner Container */}
        <div ref={messagesContainerRef} className="flex-1 overflow-y-auto min-h-0 p-4 md:p-6 space-y-4">
          <div className="max-w-3xl mx-auto space-y-3">
            <AnimatePresence initial={false}>
              {messages.map((m, i) => (
                <motion.div
                  key={m.id || `msg-${i}`}
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ type: 'spring', stiffness: 120, damping: 20 }}
                >
                  {m.sender === 'assistant' ? (
                    <MessageGroup
                      message={m}
                      actors={actors}
                      previousSpeakerIds={(messages[i - 1]?.blocks ?? []).map((block) => block.actor_id ?? '')}
                      onRegenerate={handleRegenerate}
                      canRegenerate={!messages.slice(i + 1).some((next) => next.sender === 'assistant')}
                      onBranch={handleBranch}
                    />
                  ) : (
                    <ChatMessage
                      id={m.id || `msg-${i}`}
                      role="user"
                      content={m.content}
                      onEdit={handleEditRequest}
                    />
                  )}
                </motion.div>
              ))}
            </AnimatePresence>
          </div>
        </div>

        {/* Input Composer */}
        <footer className="border-t border-zinc-900 bg-zinc-950 p-4 shrink-0 z-10">
          <div className="max-w-3xl mx-auto">
            {chatError && (
              <div className="mb-2 flex items-start gap-2 rounded-lg border border-red-800 bg-red-950/60 px-3 py-2 text-sm text-red-200">
                <span className="flex-1">{chatError}</span>
                <button
                  type="button"
                  onClick={() => setChatError(null)}
                  className="text-red-400 hover:text-red-200 transition-colors shrink-0"
                  aria-label="Dismiss error"
                >
                  ✕
                </button>
              </div>
            )}
            <ChatInput
              onSend={handleSendMessage}
              disabled={!activeSessionId}
              isStreaming={streaming}
              onOpenTokenModal={() => setShowTokenModal(true)}
              onOpenStoryJournal={() => setShowStoryModal(true)}
              onCopy20Chats={handleCopy20Chats}
              onCopyFacts={handleCopyFacts}
              editingMessageId={editingMessageId}
              onCancelEdit={handleCancelEdit}
              actorNames={actors.filter((actor) => actor.kind !== 'user').map((actor) => actor.display_name)}
            />
          </div>
        </footer>
      </section>

      <div aria-live="polite" className="sr-only">{liveAnnouncement}</div>
      <CastDrawer
        open={castOpen}
        actors={actors}
        sessionId={activeSessionId}
        onClose={() => setCastOpen(false)}
        onActorsChange={setActors}
      />

      {/* Modals */}
      <TokenModal isOpen={showTokenModal} onClose={() => setShowTokenModal(false)} usage={usage} />

      <RagInspectorModal isOpen={showRagModal} onClose={() => setShowRagModal(false)} ragState={ragState} />

      {activeSessionId && (
        <StoryViewerModal
          isOpen={showStoryModal}
          onClose={() => setShowStoryModal(false)}
          sessionId={activeSessionId}
        />
      )}
    </main>
  );
}

function Avatar({ url, name }: { url: string | null; name: string }) {
  const initials = name
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0])
    .join('')
    .toUpperCase();

  if (url) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={url} alt={name} className="h-9 w-9 rounded-full object-cover shrink-0 border border-zinc-800" />;
  }
  return (
    <span className="h-9 w-9 rounded-full bg-zinc-800 border border-zinc-700 grid place-items-center text-xs font-medium shrink-0 text-zinc-300">
      {initials}
    </span>
  );
}
