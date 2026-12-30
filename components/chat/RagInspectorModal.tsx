'use client';

import { X, Brain } from '@phosphor-icons/react';
import type { RosterActor, SceneStateV1 } from '@/lib/chat/types';

type Fact = {
  id: string;
  subject: string;
  predicate: string;
  object: string;
  raw_fact: string;
  subject_actor_id?: string | null;
  scope?: string;
  witness_actor_ids?: unknown;
  status?: string;
  created_at: string;
};

type GenerationRunInfo = {
  id?: string;
  provider_kind?: string;
  base_url_host?: string;
  requested_model?: string;
  returned_model?: string | null;
  prompt_version?: string;
  sampler?: Record<string, unknown>;
  prompt_tokens?: number;
  completion_tokens?: number;
  ttft_ms?: number | null;
  total_latency_ms?: number | null;
  label_coverage?: number | null;
  unknown_labels?: string[];
  invalid_user_block?: boolean;
  cost_source?: string;
  status?: string;
};

interface RagInspectorModalProps {
  isOpen: boolean;
  onClose: () => void;
  ragState: {
    global_summary: string | null;
    summary_json?: unknown;
    summary_upto_seq?: number | null;
    current_state: string | null;
    scene_state?: unknown;
    actors?: RosterActor[];
    facts: Fact[];
    latest_run?: unknown;
  };
}

export function RagInspectorModal({ isOpen, onClose, ragState }: RagInspectorModalProps) {
  if (!isOpen) return null;

  const scene = ragState.scene_state as SceneStateV1 | null | undefined;
  const run = ragState.latest_run as GenerationRunInfo | null | undefined;
  const actors = ragState.actors ?? [];
  const actorMap = new Map(actors.map((a) => [a.id, a]));

  // Group facts by subject actor name
  const groupedFacts = new Map<string, Fact[]>();
  for (const f of ragState.facts) {
    const key = (f.subject_actor_id && actorMap.get(f.subject_actor_id)?.display_name) || f.subject || 'General';
    const arr = groupedFacts.get(key) ?? [];
    arr.push(f);
    groupedFacts.set(key, arr);
  }

  return (
    <div
      className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex justify-end animate-fade-in"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md bg-zinc-950 border-l border-zinc-900 h-full p-6 flex flex-col gap-5 overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-zinc-900 pb-4">
          <div className="flex items-center gap-2">
            <Brain size={20} className="text-purple-400" />
            <h3 className="text-base font-semibold text-zinc-100">Memory & Diagnostics</h3>
          </div>
          <button onClick={onClose} className="text-xs text-zinc-500 hover:text-zinc-300">
            <X size={18} />
          </button>
        </div>

        {/* Last Generation Diagnostics */}
        {run && (
          <div className="space-y-2">
            <h4 className="text-[11px] font-mono uppercase tracking-wider text-zinc-400 font-semibold">
              Latest Generation Run
            </h4>
            <div className="bg-zinc-900 border border-zinc-800 rounded-xl p-3 text-[11px] font-mono text-zinc-300 space-y-1">
              <div>Host: <span className="text-zinc-100">{run.base_url_host || '—'}</span></div>
              <div>Model: <span className="text-zinc-100">{run.returned_model || run.requested_model || '—'}</span></div>
              <div>Prompt: <span className="text-purple-300">{run.prompt_version || '—'}</span></div>
              <div>
                Tokens: <span className="text-zinc-100">{run.prompt_tokens ?? 0} in / {run.completion_tokens ?? 0} out</span>
                {' '}· Cost: <span className="text-zinc-400">{run.cost_source || 'unknown'}</span>
              </div>
              <div>
                TTFT: <span className="text-zinc-100">{run.ttft_ms != null ? `${run.ttft_ms}ms` : '—'}</span>
                {' '}· Total: <span className="text-zinc-100">{run.total_latency_ms != null ? `${run.total_latency_ms}ms` : '—'}</span>
              </div>
              <div>
                Label coverage:{' '}
                <span className={(run.label_coverage ?? 1) >= 0.95 ? 'text-emerald-400' : 'text-amber-300'}>
                  {run.label_coverage != null ? `${Math.round(run.label_coverage * 100)}%` : '—'}
                </span>
                {run.invalid_user_block && (
                  <span className="ml-2 text-rose-400">invalid user label</span>
                )}
              </div>
              {Array.isArray(run.unknown_labels) && run.unknown_labels.length > 0 && (
                <div className="text-amber-300">Unknown labels: {run.unknown_labels.join(', ')}</div>
              )}
              {run.sampler && (
                <div className="text-zinc-500 break-all">
                  Sampler: {JSON.stringify(run.sampler)}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Roster Snapshot */}
        {actors.length > 0 && (
          <div className="space-y-2">
            <h4 className="text-[11px] font-mono uppercase tracking-wider text-zinc-400 font-semibold">
              Roster ({actors.length})
            </h4>
            <div className="flex flex-wrap gap-1.5">
              {actors.map((a) => (
                <span
                  key={a.id}
                  className="text-[10px] font-mono px-2 py-1 rounded-lg bg-zinc-900 border border-zinc-800 text-zinc-300"
                >
                  {a.display_name} · {a.status}
                  {a.kind === 'npc' ? ` (${a.tier})` : ''}
                </span>
              ))}
            </div>
          </div>
        )}

        {/* Structured Scene State */}
        <div className="space-y-2">
          <h4 className="text-[11px] font-mono uppercase tracking-wider text-zinc-400 font-semibold">
            Scene State
          </h4>
          <div className="bg-zinc-900 border border-zinc-800 rounded-xl p-3 text-xs text-zinc-300 font-mono leading-relaxed space-y-1">
            {scene && scene.version === 1 ? (
              <>
                <div>Location: <span className="text-zinc-100">{scene.location}</span></div>
                <div>Time: <span className="text-zinc-100">{scene.time}</span></div>
                {scene.contact && <div>Contact: <span className="text-zinc-100">{scene.contact}</span></div>}
                {scene.tension && <div>Tension: <span className="text-zinc-100">{scene.tension}</span></div>}
                {scene.open_threads.length > 0 && (
                  <div>Threads: <span className="text-amber-300">{scene.open_threads.join('; ')}</span></div>
                )}
                {scene.phone_call && (
                  <div>Phone: <span className="text-sky-300">{scene.phone_call.actor_name} ({scene.phone_call.variant}/{scene.phone_call.status})</span></div>
                )}
              </>
            ) : (
              ragState.current_state || 'No state tracked yet.'
            )}
          </div>
        </div>

        {/* Global Story Summary */}
        <div className="space-y-2">
          <h4 className="text-[11px] font-mono uppercase tracking-wider text-zinc-400 font-semibold">
            Episodic Summary
            {typeof ragState.summary_upto_seq === 'number' && (
              <span className="ml-2 text-zinc-500 font-normal">up to seq #{ragState.summary_upto_seq}</span>
            )}
          </h4>
          <div className="bg-zinc-900 border border-zinc-800 rounded-xl p-3 text-xs text-zinc-300 leading-relaxed whitespace-pre-wrap">
            {ragState.global_summary || 'Conversation is fresh — no summary generated yet.'}
          </div>
        </div>

        {/* Indexed Facts grouped by actor */}
        <div className="space-y-2 flex-1">
          <h4 className="text-[11px] font-mono uppercase tracking-wider text-zinc-400 font-semibold">
            Indexed Facts ({ragState.facts.length})
          </h4>
          {ragState.facts.length === 0 ? (
            <p className="text-xs text-zinc-600 italic">No facts extracted yet.</p>
          ) : (
            <div className="space-y-3">
              {Array.from(groupedFacts.entries()).map(([groupName, groupFacts]) => (
                <div key={groupName} className="space-y-1.5">
                  <div className="text-[10px] font-mono uppercase tracking-wider text-purple-300">
                    {groupName}
                  </div>
                  {groupFacts.map((f) => {
                    const witnesses = Array.isArray(f.witness_actor_ids)
                      ? (f.witness_actor_ids as string[])
                          .map((wid) => actorMap.get(wid)?.display_name)
                          .filter(Boolean)
                      : [];
                    return (
                      <div key={f.id} className="bg-zinc-900/60 border border-zinc-800 rounded-xl p-3 space-y-1">
                        <p className="text-xs text-zinc-200 font-medium">{f.raw_fact}</p>
                        <div className="flex flex-wrap items-center gap-2 text-[10px] font-mono text-zinc-500">
                          <span>{f.subject} → {f.predicate} → {f.object}</span>
                          {f.scope && (
                            <span className="px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-300">
                              {f.scope}
                            </span>
                          )}
                          {witnesses.length > 0 && (
                            <span className="text-emerald-400/80">
                              witnessed: {witnesses.join(', ')}
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
