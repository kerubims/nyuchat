'use client';

import { useMemo, useState } from 'react';
import { X, Users, Plus, PushPin, MagnifyingGlass, ArrowsMerge } from '@phosphor-icons/react';
import { getInitials, pickActorColor, type ActorStatus, type ActorTier, type RosterActor, type SceneStateV1 } from '@/lib/chat/types';

interface CastDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  sessionId: string;
  actors: RosterActor[];
  scene: SceneStateV1 | null;
  mergeSourceActorId?: string | null;
  onClearMergeSource?: () => void;
  onActorsChange: (actors: RosterActor[]) => void;
  onSceneChange: (scene: SceneStateV1) => void;
}

const STATUS_ACTIONS: Array<{ status: ActorStatus; label: string }> = [
  { status: 'present', label: 'Present' },
  { status: 'nearby', label: 'Nearby' },
  { status: 'phone', label: 'Phone' },
  { status: 'offscreen', label: 'Offscreen' },
  { status: 'dormant', label: 'Dormant' },
];

export function CastDrawer({
  isOpen,
  onClose,
  sessionId,
  actors,
  scene,
  mergeSourceActorId,
  onClearMergeSource,
  onActorsChange,
  onSceneChange,
}: CastDrawerProps) {
  const [query, setQuery] = useState('');
  const [showAdd, setShowAdd] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [newNpc, setNewNpc] = useState({
    displayName: '',
    roleLabel: '',
    aliases: '',
    voiceNotes: '',
    relationship: '',
    zone: '',
    tier: 'recurring' as ActorTier,
    status: 'nearby' as ActorStatus,
  });

  const [editDraft, setEditDraft] = useState({
    displayName: '',
    aliases: '',
    roleLabel: '',
    voiceNotes: '',
    relationship: '',
    zone: '',
  });

  const npcsAndPrimary = useMemo(
    () => actors.filter((a) => a.kind !== 'user'),
    [actors]
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return npcsAndPrimary;
    return npcsAndPrimary.filter(
      (a) =>
        a.display_name.toLowerCase().includes(q) ||
        (a.role_label ?? '').toLowerCase().includes(q) ||
        a.aliases.some((al) => al.toLowerCase().includes(q)) ||
        (a.zone ?? '').toLowerCase().includes(q)
    );
  }, [npcsAndPrimary, query]);

  const groups = useMemo(() => {
    return {
      present: filtered.filter((a) => a.status === 'present'),
      nearbyOrPhone: filtered.filter((a) => a.status === 'nearby' || a.status === 'phone'),
      offscreen: filtered.filter((a) => a.status === 'offscreen' || a.status === 'known'),
      dormant: filtered.filter((a) => a.status === 'dormant' || a.status === 'left' || a.status === 'inactive'),
    };
  }, [filtered]);

  if (!isOpen) return null;

  const refreshRoster = async () => {
    const res = await fetch(`/api/sessions/${sessionId}/actors`);
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data.actors)) onActorsChange(data.actors);
    }
  };

  const handleAddNpc = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newNpc.displayName.trim()) return;
    setError(null);
    setBusyId('add');
    try {
      const res = await fetch(`/api/sessions/${sessionId}/actors`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          displayName: newNpc.displayName.trim(),
          roleLabel: newNpc.roleLabel.trim() || undefined,
          aliases: newNpc.aliases
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          voiceNotes: newNpc.voiceNotes.trim() || undefined,
          relationship: newNpc.relationship.trim() || undefined,
          zone: newNpc.zone.trim() || undefined,
          tier: newNpc.tier,
          status: newNpc.status,
          presenceSource: 'manual',
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to add NPC');
      await refreshRoster();
      setNewNpc({
        displayName: '',
        roleLabel: '',
        aliases: '',
        voiceNotes: '',
        relationship: '',
        zone: '',
        tier: 'recurring',
        status: 'nearby',
      });
      setShowAdd(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handlePresence = async (actorId: string, status: ActorStatus) => {
    setError(null);
    setBusyId(actorId);
    try {
      const res = await fetch(`/api/sessions/${sessionId}/actors/${actorId}/presence`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to update presence');
      onActorsChange(actors.map((a) => (a.id === actorId ? data.actor : a)));
      if (data.scene) onSceneChange(data.scene);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleTogglePin = async (actor: RosterActor) => {
    setBusyId(actor.id);
    try {
      const res = await fetch(`/api/sessions/${sessionId}/actors/${actor.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pinned: !actor.pinned }),
      });
      const data = await res.json();
      if (res.ok && data.actor) {
        onActorsChange(actors.map((a) => (a.id === actor.id ? data.actor : a)));
      }
    } finally {
      setBusyId(null);
    }
  };

  const startEdit = (actor: RosterActor) => {
    setEditingId(actor.id);
    setEditDraft({
      displayName: actor.display_name,
      aliases: actor.aliases.join(', '),
      roleLabel: actor.role_label ?? '',
      voiceNotes: actor.voice_notes,
      relationship: actor.relationship,
      zone: actor.zone ?? '',
    });
  };

  const saveEdit = async (actorId: string) => {
    setBusyId(actorId);
    setError(null);
    try {
      const res = await fetch(`/api/sessions/${sessionId}/actors/${actorId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          displayName: editDraft.displayName.trim(),
          aliases: editDraft.aliases
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          roleLabel: editDraft.roleLabel.trim() || null,
          voiceNotes: editDraft.voiceNotes,
          relationship: editDraft.relationship,
          zone: editDraft.zone.trim() || null,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Update failed');
      onActorsChange(actors.map((a) => (a.id === actorId ? data.actor : a)));
      setEditingId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleMerge = async (sourceId: string, targetId: string) => {
    setBusyId(sourceId);
    setError(null);
    try {
      const res = await fetch(`/api/sessions/${sessionId}/actors/${sourceId}/merge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetActorId: targetId }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Merge failed');
      await refreshRoster();
      onClearMergeSource?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const mergeSourceActor = mergeSourceActorId ? actors.find((a) => a.id === mergeSourceActorId) : null;

  const renderSection = (title: string, items: RosterActor[]) => {
    if (items.length === 0) return null;
    return (
      <div className="space-y-2">
        <h4 className="text-[10px] font-mono uppercase tracking-wider text-zinc-500 font-semibold">
          {title} ({items.length})
        </h4>
        <div className="space-y-2">
          {items.map((a) => {
            const color = pickActorColor(a.color_seed || a.display_name);
            const isEditing = editingId === a.id;
            return (
              <div key={a.id} className={`rounded-xl border ${color.border} bg-zinc-900/60 p-3 space-y-2`}>
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className={`h-7 w-7 rounded-full ${color.avatarBg} ${color.avatarText} grid place-items-center text-[10px] font-bold shrink-0`}
                    >
                      {getInitials(a.display_name)}
                    </span>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-semibold text-zinc-100 truncate">{a.display_name}</span>
                        <span className="text-[9px] font-mono px-1 py-0.5 rounded bg-zinc-800 text-zinc-400">
                          {a.kind === 'primary' ? 'primary' : a.tier}
                        </span>
                        {a.presence_source === 'model' && a.confidence < 0.8 && (
                          <span className="text-[9px] font-mono px-1 py-0.5 rounded bg-amber-950/70 text-amber-300">
                            provisional
                          </span>
                        )}
                      </div>
                      <p className="text-[10px] text-zinc-500 truncate">
                        {[a.role_label, a.zone].filter(Boolean).join(' · ') || a.status}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    {a.kind === 'npc' && (
                      <button
                        onClick={() => handleTogglePin(a)}
                        disabled={busyId === a.id}
                        className={`p-1 rounded hover:bg-zinc-800 ${a.pinned ? 'text-amber-400' : 'text-zinc-500'}`}
                        title={a.pinned ? 'Unpin NPC' : 'Pin NPC into active prompt priority'}
                      >
                        <PushPin size={13} weight={a.pinned ? 'fill' : 'regular'} />
                      </button>
                    )}
                    <button
                      onClick={() => (isEditing ? setEditingId(null) : startEdit(a))}
                      className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-300 hover:bg-zinc-700"
                    >
                      {isEditing ? 'Close' : 'Edit'}
                    </button>
                  </div>
                </div>

                {mergeSourceActor && mergeSourceActor.id !== a.id && (
                  <button
                    onClick={() => handleMerge(mergeSourceActor.id, a.id)}
                    disabled={busyId === mergeSourceActor.id}
                    className="w-full py-1.5 rounded-lg bg-amber-950/50 border border-amber-700/60 text-amber-200 hover:bg-amber-900/50 text-[11px] font-medium flex items-center justify-center gap-1.5"
                  >
                    <ArrowsMerge size={13} />
                    Merge &quot;{mergeSourceActor.display_name}&quot; into {a.display_name}
                  </button>
                )}

                {isEditing ? (
                  <div className="space-y-1.5 pt-1 border-t border-zinc-800">
                    <input
                      value={editDraft.displayName}
                      onChange={(e) => setEditDraft({ ...editDraft, displayName: e.target.value })}
                      placeholder="Display name"
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-2 py-1 text-xs text-zinc-100"
                    />
                    <input
                      value={editDraft.aliases}
                      onChange={(e) => setEditDraft({ ...editDraft, aliases: e.target.value })}
                      placeholder="Aliases (comma-separated)"
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-2 py-1 text-xs text-zinc-100"
                    />
                    <div className="grid grid-cols-2 gap-1.5">
                      <input
                        value={editDraft.roleLabel}
                        onChange={(e) => setEditDraft({ ...editDraft, roleLabel: e.target.value })}
                        placeholder="Role (boss, guard...)"
                        className="bg-zinc-950 border border-zinc-800 rounded-lg px-2 py-1 text-xs text-zinc-100"
                      />
                      <input
                        value={editDraft.zone}
                        onChange={(e) => setEditDraft({ ...editDraft, zone: e.target.value })}
                        placeholder="Zone (entrance...)"
                        className="bg-zinc-950 border border-zinc-800 rounded-lg px-2 py-1 text-xs text-zinc-100"
                      />
                    </div>
                    <input
                      value={editDraft.voiceNotes}
                      onChange={(e) => setEditDraft({ ...editDraft, voiceNotes: e.target.value })}
                      placeholder="Voice notes"
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-2 py-1 text-xs text-zinc-100"
                    />
                    <input
                      value={editDraft.relationship}
                      onChange={(e) => setEditDraft({ ...editDraft, relationship: e.target.value })}
                      placeholder="Relationship"
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-2 py-1 text-xs text-zinc-100"
                    />
                    <button
                      onClick={() => saveEdit(a.id)}
                      disabled={busyId === a.id}
                      className="w-full py-1.5 rounded-lg bg-zinc-100 text-zinc-950 text-xs font-semibold hover:bg-zinc-200 disabled:opacity-50"
                    >
                      Save Actor
                    </button>
                  </div>
                ) : (
                  a.kind === 'npc' && (
                    <div className="flex flex-wrap gap-1">
                      {STATUS_ACTIONS.map((opt) => (
                        <button
                          key={opt.status}
                          onClick={() => handlePresence(a.id, opt.status)}
                          disabled={busyId === a.id || a.status === opt.status}
                          className={`text-[10px] font-mono px-2 py-0.5 rounded border transition-colors ${
                            a.status === opt.status
                              ? `${color.badgeBg} ${color.badgeText} ${color.border}`
                              : 'bg-zinc-950 border-zinc-800 text-zinc-400 hover:text-zinc-200'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  )
                )}
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex justify-end" onClick={onClose}>
      <div
        className="w-full max-w-md bg-zinc-950 border-l border-zinc-900 h-full p-5 flex flex-col gap-4 overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-zinc-900 pb-3">
          <div className="flex items-center gap-2">
            <Users size={18} className="text-emerald-400" />
            <h3 className="text-sm font-semibold text-zinc-100">Session Cast ({npcsAndPrimary.length})</h3>
          </div>
          <button onClick={onClose} className="text-zinc-500 hover:text-zinc-200">
            <X size={18} />
          </button>
        </div>

        {scene && (
          <div className="rounded-xl bg-zinc-900/60 border border-zinc-800 p-2.5 text-[11px] font-mono text-zinc-400 space-y-0.5">
            <div>Location: <span className="text-zinc-200">{scene.location}</span></div>
            <div>Time: <span className="text-zinc-200">{scene.time}</span></div>
          </div>
        )}

        {mergeSourceActor && (
          <div className="rounded-xl bg-amber-950/40 border border-amber-800/60 p-3 flex items-center justify-between gap-2 text-xs text-amber-200">
            <span>Select target actor to merge <strong>{mergeSourceActor.display_name}</strong> into.</span>
            <button onClick={onClearMergeSource} className="text-amber-300 underline text-[11px] shrink-0">
              Cancel
            </button>
          </div>
        )}

        {error && (
          <div className="rounded-lg bg-red-950/50 border border-red-800 px-3 py-2 text-xs text-red-200">
            {error}
          </div>
        )}

        <div className="flex items-center gap-2">
          <div className="flex-1 flex items-center gap-2 bg-zinc-900 border border-zinc-800 rounded-xl px-2.5 py-1.5">
            <MagnifyingGlass size={14} className="text-zinc-500" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search cast, role, zone..."
              className="flex-1 bg-transparent text-xs text-zinc-100 outline-none placeholder:text-zinc-600"
            />
          </div>
          <button
            onClick={() => setShowAdd(!showAdd)}
            className="px-3 py-1.5 rounded-xl bg-zinc-100 text-zinc-950 text-xs font-semibold flex items-center gap-1 hover:bg-zinc-200"
          >
            <Plus size={14} weight="bold" />
            Add NPC
          </button>
        </div>

        {showAdd && (
          <form onSubmit={handleAddNpc} className="rounded-xl bg-zinc-900 border border-zinc-800 p-3 space-y-2">
            <input
              required
              value={newNpc.displayName}
              onChange={(e) => setNewNpc({ ...newNpc, displayName: e.target.value })}
              placeholder="Name (e.g. Eric, Security Guard)"
              className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-1.5 text-xs text-zinc-100"
            />
            <div className="grid grid-cols-2 gap-2">
              <input
                value={newNpc.roleLabel}
                onChange={(e) => setNewNpc({ ...newNpc, roleLabel: e.target.value })}
                placeholder="Role (husband, guard)"
                className="bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-1.5 text-xs text-zinc-100"
              />
              <input
                value={newNpc.zone}
                onChange={(e) => setNewNpc({ ...newNpc, zone: e.target.value })}
                placeholder="Zone (entrance, office)"
                className="bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-1.5 text-xs text-zinc-100"
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <select
                value={newNpc.tier}
                onChange={(e) => setNewNpc({ ...newNpc, tier: e.target.value as ActorTier })}
                className="bg-zinc-950 border border-zinc-800 rounded-lg px-2 py-1.5 text-xs text-zinc-100"
              >
                <option value="major">major</option>
                <option value="recurring">recurring</option>
                <option value="background">background</option>
                <option value="crowd">crowd</option>
              </select>
              <select
                value={newNpc.status}
                onChange={(e) => setNewNpc({ ...newNpc, status: e.target.value as ActorStatus })}
                className="bg-zinc-950 border border-zinc-800 rounded-lg px-2 py-1.5 text-xs text-zinc-100"
              >
                <option value="present">present</option>
                <option value="nearby">nearby</option>
                <option value="phone">phone</option>
                <option value="offscreen">offscreen</option>
                <option value="dormant">dormant</option>
              </select>
            </div>
            <input
              value={newNpc.aliases}
              onChange={(e) => setNewNpc({ ...newNpc, aliases: e.target.value })}
              placeholder="Aliases (comma-separated)"
              className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-1.5 text-xs text-zinc-100"
            />
            <input
              value={newNpc.voiceNotes}
              onChange={(e) => setNewNpc({ ...newNpc, voiceNotes: e.target.value })}
              placeholder="Voice notes"
              className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-1.5 text-xs text-zinc-100"
            />
            <input
              value={newNpc.relationship}
              onChange={(e) => setNewNpc({ ...newNpc, relationship: e.target.value })}
              placeholder="Relationship"
              className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-1.5 text-xs text-zinc-100"
            />
            <button
              type="submit"
              disabled={busyId === 'add'}
              className="w-full py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-zinc-950 font-semibold text-xs disabled:opacity-50"
            >
              Add to Session Roster
            </button>
          </form>
        )}

        <div className="space-y-4 flex-1">
          {renderSection('Present', groups.present)}
          {renderSection('Nearby / Phone', groups.nearbyOrPhone)}
          {renderSection('Offscreen / Known', groups.offscreen)}
          {renderSection('Dormant / Left', groups.dormant)}
        </div>
      </div>
    </div>
  );
}
