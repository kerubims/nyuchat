'use client';

import { useMemo, useState } from 'react';
import { MagnifyingGlass, Plus, PushPin, X } from '@phosphor-icons/react';
import type { UiActor } from '@/lib/chat/uiTypes';

const GROUPS = [
  ['present', 'Present'],
  ['nearby', 'Nearby'],
  ['phone', 'Phone'],
  ['known', 'Known'],
  ['offscreen', 'Offscreen'],
  ['dormant', 'Dormant'],
  ['left', 'Left'],
] as const;

export function CastDrawer({
  open,
  actors,
  onClose,
  onActorsChange,
  sessionId,
}: {
  open: boolean;
  actors: UiActor[];
  onClose: () => void;
  onActorsChange: (actors: UiActor[]) => void;
  sessionId: string | null;
}) {
  const [query, setQuery] = useState('');
  const [name, setName] = useState('');
  const [role, setRole] = useState('');
  const filtered = useMemo(
    () =>
      actors.filter((actor) =>
        `${actor.display_name} ${actor.role_label ?? ''}`.toLowerCase().includes(query.toLowerCase())
      ),
    [actors, query]
  );
  if (!open) return null;

  const refresh = async () => {
    if (!sessionId) return;
    const res = await fetch(`/api/sessions/${sessionId}/actors`);
    if (res.ok) onActorsChange((await res.json()).actors ?? []);
  };
  const addNpc = async () => {
    if (!sessionId || !name.trim()) return;
    await fetch(`/api/sessions/${sessionId}/actors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: name.trim(), roleLabel: role.trim() || undefined, status: 'nearby' }),
    });
    setName('');
    setRole('');
    await refresh();
  };
  const setStatus = async (actor: UiActor, status: string) => {
    if (!sessionId) return;
    await fetch(`/api/sessions/${sessionId}/actors/${actor.id}/presence`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status }),
    });
    await refresh();
  };
  const togglePin = async (actor: UiActor) => {
    if (!sessionId) return;
    await fetch(`/api/sessions/${sessionId}/actors/${actor.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned: !actor.pinned }),
    });
    await refresh();
  };
  const mergeUnknown = async (actor: UiActor) => {
    if (!sessionId) return;
    const targets = actors.filter((item) => item.id !== actor.id && item.kind !== 'user');
    const label = window.prompt(
      `Merge ${actor.display_name} into which actor?\n${targets.map((item) => item.display_name).join(', ')}`
    );
    const target = targets.find((item) => item.display_name.toLowerCase() === label?.trim().toLowerCase());
    if (!target) return;
    await fetch(`/api/sessions/${sessionId}/actors/${actor.id}/merge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetActorId: target.id }),
    });
    await refresh();
  };

  return (
    <aside className="fixed inset-y-0 right-0 z-50 flex w-full max-w-sm flex-col border-l border-zinc-800 bg-zinc-950 shadow-2xl">
      <div className="flex items-center justify-between border-b border-zinc-900 px-4 py-3">
        <div>
          <h3 className="text-sm font-semibold">Cast</h3>
          <p className="text-[11px] text-zinc-500">Primary + NPC roster</p>
        </div>
        <button onClick={onClose} className="rounded-lg p-2 text-zinc-400 hover:bg-zinc-900"><X size={18} /></button>
      </div>
      <div className="space-y-3 border-b border-zinc-900 p-4">
        <label className="flex items-center gap-2 rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-2">
          <MagnifyingGlass size={16} className="text-zinc-500" />
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search NPCs" className="w-full bg-transparent text-sm outline-none" />
        </label>
        <div className="grid grid-cols-[1fr_1fr_auto] gap-2">
          <input value={name} onChange={(event) => setName(event.target.value)} placeholder="NPC name" className="rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm outline-none" />
          <input value={role} onChange={(event) => setRole(event.target.value)} placeholder="Role" className="rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm outline-none" />
          <button onClick={addNpc} className="rounded-xl bg-zinc-100 px-3 text-zinc-950" title="Add NPC"><Plus size={18} /></button>
        </div>
      </div>
      <div className="flex-1 overflow-y-auto p-4">
        {GROUPS.map(([status, label]) => {
          const group = filtered.filter((actor) => actor.status === status && actor.kind !== 'user');
          if (!group.length) return null;
          return (
            <section key={status} className="mb-5">
              <h4 className="mb-2 text-[10px] font-mono uppercase tracking-[0.18em] text-zinc-500">{label} · {group.length}</h4>
              <div className="space-y-2">
                {group.map((actor) => (
                  <div key={actor.id} className="rounded-2xl border border-zinc-900 bg-zinc-900/50 p-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium">{actor.display_name}</div>
                        <div className="text-[11px] text-zinc-500">{actor.kind}{actor.role_label ? ` · ${actor.role_label}` : ''}{actor.zone ? ` · ${actor.zone}` : ''}</div>
                      </div>
                      {actor.kind === 'npc' && (
                        <button onClick={() => togglePin(actor)} className={actor.pinned ? 'text-amber-300' : 'text-zinc-600'} title="Pin NPC">
                          <PushPin size={16} weight={actor.pinned ? 'fill' : 'regular'} />
                        </button>
                      )}
                    </div>
                    {actor.kind === 'npc' && (
                      <div className="mt-2 flex flex-wrap gap-1">
                        {['present', 'nearby', 'phone', 'offscreen', 'dormant', 'inactive'].map((next) => (
                          <button key={next} onClick={() => setStatus(actor, next)} className={`rounded-full px-2 py-1 text-[10px] ${actor.status === next ? 'bg-zinc-100 text-zinc-950' : 'bg-zinc-800 text-zinc-400'}`}>
                            {next}
                          </button>
                        ))}
                        <button onClick={() => mergeUnknown(actor)} className="rounded-full bg-purple-500/15 px-2 py-1 text-[10px] text-purple-300">merge</button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </section>
          );
        })}
      </div>
    </aside>
  );
}
