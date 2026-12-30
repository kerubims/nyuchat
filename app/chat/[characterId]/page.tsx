'use client';

import { useEffect, useState, useCallback, useRef, useMemo } from 'react';
import { useParams, useSearchParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { motion, AnimatePresence } from 'motion/react';
import { SidebarSimple, Brain, Coins, BookOpen, Circle, PencilSimple, Users } from '@phosphor-icons/react';

import { SessionSidebar } from '@/components/chat/SessionSidebar';
import { MessageGroup } from '@/components/chat/MessageGroup';
import { CastDrawer } from '@/components/chat/CastDrawer';
import { ChatInput } from '@/components/chat/ChatInput';
import { TokenModal } from '@/components/chat/TokenModal';
import { RagInspectorModal } from '@/components/chat/RagInspectorModal';
import { StoryViewerModal } from '@/components/chat/StoryViewerModal';
import { safeUUID, useChatStream } from '@/lib/chat/useChatStream';
import { getInitials, pickActorColor, type RosterActor, type SceneStateV1, type SpeakerBlock } from '@/lib/chat/types';

type Character = {
  id: string;
  name: string;
  avatar_url: string | null;
  gender: string;
  persona: string;
  greeting: string;
  scenario: string;
};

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
  cast_summary?: {
    actor_count: number;
    present_actor_names: string[];
    primary_avatar_url: string | null;
  };
};

type Fact = {
  id: string;
  subject: string;
  predicate: string;
  object: string;
  raw_fact: string;
  subject_actor_id?: string | null;
  scope?: string;
  created_at: string;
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
  const [actors, setActors] = useState<RosterActor[]>([]);
  const [scene, setScene] = useState<SceneStateV1 | null>(null);

  const [temperature, setTemperature] = useState<number>(0.9);
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);

  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [showTokenModal, setShowTokenModal] = useState(false);
  const [showRagModal, setShowRagModal] = useState(false);
  const [showStoryModal, setShowStoryModal] = useState(false);
  const [showCastDrawer, setShowCastDrawer] = useState(false);
  const [mergeSourceActorId, setMergeSourceActorId] = useState<string | null>(null);

  const [ragState, setRagState] = useState<{
    global_summary: string | null;
    summary_json?: unknown;
    current_state: string | null;
    scene_state?: unknown;
    facts: Fact[];
    actors?: RosterActor[];
    latest_run?: unknown;
  }>({
    global_summary: null,
    current_state: null,
    facts: [],
  });

  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const shouldStickBottomRef = useRef(true);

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
    const charSessions = data.filter(
      (s) => (s.character?.id || (s as unknown as { character_id: string }).character_id) === characterId
    );
    setSessions(charSessions);
    return charSessions;
  }, [characterId]);

  const {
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
  } = useChatStream({
    activeSessionId,
    temperature,
    actors,
    onActorsUpdated: setActors,
    onSceneUpdated: setScene,
    onSessionsRefresh: () => {
      void loadSessions();
    },
  });

  // Auto-scroll only when the user is already near the bottom
  const handleScroll = useCallback(() => {
    const el = messagesContainerRef.current;
    if (!el) return;
    shouldStickBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  }, []);

  useEffect(() => {
    const el = messagesContainerRef.current;
    if (el && shouldStickBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, streaming]);

  const openSession = useCallback(
    async (sessionId: string, skipHistory?: boolean) => {
      setActiveSessionId(sessionId);
      setEditingMessageId(null);
      if (!skipHistory) {
        router.replace(`/chat/${characterId}?sessionId=${sessionId}`, { scroll: false });
      }
      const res = await fetch(`/api/sessions/${sessionId}`);
      if (res.ok) {
        const data = await res.json();
        const loadedMsgs = (data.messages || []).map(
          (m: { id?: string; sender: 'user' | 'assistant' | 'system'; content: string; blocks?: SpeakerBlock[]; seq?: number | null }) => ({
            ...m,
            id: m.id || safeUUID(),
          })
        );
        setMessages(loadedMsgs);
        setActors(Array.isArray(data.actors) ? data.actors : []);
        setScene(data.scene ?? null);
        setUsage({
          promptTokens: data.session?.total_prompt_tokens || 0,
          completionTokens: data.session?.total_completion_tokens || 0,
          totalCost: data.session?.total_cost_usd || 0,
          costSource: (data.session?.total_cost_usd || 0) > 0 ? 'provider' : 'unknown',
        });
        shouldStickBottomRef.current = true;
      }
    },
    [characterId, router, setMessages, setUsage]
  );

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
    setActors(Array.isArray(s.actors) ? s.actors : []);
    setScene(s.scene ?? null);
    setMessages(
      Array.isArray(s.messages) && s.messages.length > 0
        ? s.messages
        : [{ id: safeUUID(), sender: 'assistant', content: character.greeting }]
    );
    setUsage({ promptTokens: 0, completionTokens: 0, totalCost: 0, costSource: 'unknown' });
    shouldStickBottomRef.current = true;
  }, [character, loadSessions, setMessages, setUsage]);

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
        if (m.blocks && m.blocks.length > 0) {
          return m.blocks
            .map((b) => `[${b.display_name || b.raw_label || character?.name || 'AI'}]: ${b.content}`)
            .join('\n');
        }
        return `[${character?.name || 'AI'}]: ${m.content}`;
      })
      .join('\n\n');
    const fullExport = `=== CHAT DEBUG (LAST 20 MESSAGES) ===\nSession: ${activeSessionId}\nCharacter: ${character?.name}\nTime: ${new Date().toLocaleString()}\n\n${text}`;
    navigator.clipboard.writeText(fullExport);
  }, [messages, character, activeSessionId]);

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
    [activeSessionId, streaming, loadSessions, openSession, setChatError]
  );

  const handleSendMessage = async (text: string, addressedActorIds?: string[]) => {
    let currentEditId: string | null = null;
    if (editingMessageId) {
      currentEditId = editingMessageId;
      setEditingMessageId(null);
    }
    await sendMessage({ text, editMessageId: currentEditId, addressedActorIds });
  };

  const handleEditRequest = (messageId: string, content: string) => {
    setEditingMessageId(messageId);
    window.dispatchEvent(new CustomEvent('setChatInput', { detail: content }));
  };

  const handleCancelEdit = () => {
    setEditingMessageId(null);
    window.dispatchEvent(new CustomEvent('setChatInput', { detail: '' }));
  };

  const handleMergeUnknown = (block: SpeakerBlock) => {
    if (!block.actor_id) return;
    setMergeSourceActorId(block.actor_id);
    setShowCastDrawer(true);
  };

  const presentCast = useMemo(
    () => actors.filter((a) => a.kind !== 'user' && (a.status === 'present' || a.status === 'phone')),
    [actors]
  );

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
      <div className="sr-only" aria-live="polite">
        {liveAnnouncement}
      </div>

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

      <section className="flex-1 flex flex-col min-h-0 relative overflow-hidden">
        <header className="h-14 px-4 md:px-6 border-b border-zinc-900 flex items-center justify-between shrink-0 bg-zinc-950 z-30 select-none">
          <div className="flex items-center gap-3 min-w-0">
            <button
              onClick={() => setSidebarOpen(true)}
              className="p-1.5 rounded-lg bg-zinc-900 text-zinc-400 hover:text-zinc-100 transition-colors"
              title="Toggle Sidebar"
            >
              <SidebarSimple size={18} />
            </button>

            <button
              onClick={() => setShowCastDrawer(true)}
              className="flex -space-x-2 shrink-0"
              title="Open Cast Drawer"
            >
              <Avatar url={character.avatar_url} name={character.name} />
              {presentCast
                .filter((a) => a.kind === 'npc')
                .slice(0, 3)
                .map((npc) => {
                  const color = pickActorColor(npc.color_seed || npc.display_name);
                  return (
                    <span
                      key={npc.id}
                      className={`h-8 w-8 rounded-full ${color.avatarBg} ${color.avatarText} border-2 border-zinc-950 grid place-items-center text-[10px] font-bold`}
                      title={npc.display_name}
                    >
                      {getInitials(npc.display_name)}
                    </span>
                  );
                })}
            </button>

            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold text-zinc-100 truncate">
                  {presentCast.length > 1
                    ? presentCast.map((a) => a.display_name).join(', ')
                    : character.name}
                </h2>
                <span className="text-[10px] font-mono text-zinc-500 bg-zinc-900 px-1.5 py-0.5 rounded border border-zinc-800 shrink-0">
                  {presentCast.length > 1 ? `${presentCast.length} present` : character.gender}
                </span>
              </div>
              <p className="text-[11px] font-mono text-zinc-500 truncate flex items-center gap-1">
                <Circle
                  size={6}
                  weight="fill"
                  className={streaming ? 'text-purple-400 animate-pulse' : 'text-emerald-500'}
                />
                <span>{streaming ? 'typing...' : scene?.location && scene.location !== 'unspecified' ? scene.location : 'online'}</span>
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={() => setShowCastDrawer(true)}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-900 border border-zinc-800 text-zinc-300 hover:text-zinc-100 hover:bg-zinc-800 text-xs font-medium transition-colors"
              title="Session Cast"
            >
              <Users size={16} className="text-emerald-400" />
              <span className="hidden sm:inline">Cast</span>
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
              title="Edit Primary Character"
            >
              <PencilSimple size={16} className="text-purple-400" />
              <span className="hidden sm:inline">Edit</span>
            </Link>
          </div>
        </header>

        <div
          ref={messagesContainerRef}
          onScroll={handleScroll}
          className="flex-1 overflow-y-auto min-h-0 p-4 md:p-6 space-y-4"
        >
          <div className="max-w-3xl mx-auto space-y-3">
            <AnimatePresence initial={false}>
              {messages.map((m, i) => {
                const prevAssistant = i > 0 ? [...messages.slice(0, i)].reverse().find((x) => x.sender === 'assistant') : undefined;
                const prevLastBlock =
                  prevAssistant?.blocks && prevAssistant.blocks.length > 0
                    ? prevAssistant.blocks[prevAssistant.blocks.length - 1]
                    : undefined;
                const isLastAssistant =
                  m.sender === 'assistant' && !messages.slice(i + 1).some((x) => x.sender === 'assistant');

                return (
                  <motion.div
                    key={m.id || `msg-${i}`}
                    initial={{ opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ type: 'spring', stiffness: 120, damping: 20 }}
                  >
                    <MessageGroup
                      id={m.id || `msg-${i}`}
                      role={m.sender === 'user' ? 'user' : 'assistant'}
                      content={m.content}
                      blocks={m.blocks}
                      actors={actors}
                      primaryName={character.name}
                      primaryAvatarUrl={character.avatar_url}
                      previousSpeakerActorId={prevLastBlock?.actor_id ?? null}
                      isStreaming={m.isStreaming}
                      isRegenerating={m.isRegenerating}
                      onRegenerate={m.sender === 'assistant' && isLastAssistant ? regenerateMessage : undefined}
                      onEdit={m.sender === 'user' ? handleEditRequest : undefined}
                      onBranch={m.sender === 'assistant' ? handleBranch : undefined}
                      onMergeUnknown={handleMergeUnknown}
                    />
                  </motion.div>
                );
              })}
            </AnimatePresence>
          </div>
        </div>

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
              actors={actors}
              onOpenTokenModal={() => setShowTokenModal(true)}
              onOpenStoryJournal={() => setShowStoryModal(true)}
              onCopy20Chats={handleCopy20Chats}
              onCopyFacts={handleCopyFacts}
              editingMessageId={editingMessageId}
              onCancelEdit={handleCancelEdit}
            />
          </div>
        </footer>
      </section>

      <TokenModal isOpen={showTokenModal} onClose={() => setShowTokenModal(false)} usage={usage} />
      <RagInspectorModal isOpen={showRagModal} onClose={() => setShowRagModal(false)} ragState={ragState} />
      {activeSessionId && (
        <CastDrawer
          isOpen={showCastDrawer}
          onClose={() => {
            setShowCastDrawer(false);
            setMergeSourceActorId(null);
          }}
          sessionId={activeSessionId}
          actors={actors}
          scene={scene}
          mergeSourceActorId={mergeSourceActorId}
          onClearMergeSource={() => setMergeSourceActorId(null)}
          onActorsChange={setActors}
          onSceneChange={setScene}
        />
      )}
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
  const initials = getInitials(name);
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
