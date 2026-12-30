'use client';

import { X, Brain } from '@phosphor-icons/react';

type Fact = {
  id: string;
  subject: string;
  predicate: string;
  object: string;
  raw_fact: string;
  subject_actor_id?: string | null;
  object_actor_id?: string | null;
  scope?: string;
  witness_actor_ids?: unknown;
  status?: string;
};

type Actor = {
  id: string;
  display_name: string;
  kind: string;
  role_label?: string | null;
  status: string;
};

export interface RagInspectorState {
  global_summary?: string | null;
  summary_json?: unknown;
  summary_upto_seq?: number | null;
  current_state?: string | null;
  scene_state?: unknown;
  scene_version?: number;
  actors?: Actor[];
  facts?: Fact[];
  generation?: Record<string, unknown> | null;
  provider?: {
    mode?: string;
    chat?: { host?: string | null; model?: string };
    utility?: { host?: string | null; model?: string };
  };
}

function JsonBlock({ value }: { value: unknown }) {
  return (
    <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-xl border border-zinc-800 bg-zinc-900 p-3 text-[11px] leading-relaxed text-zinc-300">
      {value ? JSON.stringify(value, null, 2) : '—'}
    </pre>
  );
}

export function RagInspectorModal({
  isOpen,
  onClose,
  ragState,
}: {
  isOpen: boolean;
  onClose: () => void;
  ragState: RagInspectorState;
}) {
  if (!isOpen) return null;
  const actors = ragState.actors ?? [];
  const actorName = (id?: string | null) => actors.find((actor) => actor.id === id)?.display_name ?? id ?? '—';
  const facts = ragState.facts ?? [];
  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/70 backdrop-blur-sm" onClick={onClose}>
      <div className="flex h-full w-full max-w-xl flex-col gap-5 overflow-y-auto border-l border-zinc-900 bg-zinc-950 p-6" onClick={(event) => event.stopPropagation()}>
        <div className="flex items-center justify-between border-b border-zinc-900 pb-4">
          <div className="flex items-center gap-2">
            <Brain size={20} className="text-purple-400" />
            <h3 className="text-base font-semibold">Memory &amp; Cast Inspector</h3>
          </div>
          <button onClick={onClose} className="text-zinc-500 hover:text-zinc-300"><X size={18} /></button>
        </div>
        <section>
          <h4 className="mb-2 text-xs font-mono uppercase tracking-wider text-zinc-400">Provider / generation</h4>
          <JsonBlock value={{ provider: ragState.provider, generation: ragState.generation }} />
        </section>
        <section>
          <h4 className="mb-2 text-xs font-mono uppercase tracking-wider text-zinc-400">Roster</h4>
          <div className="space-y-1">
            {actors.map((actor) => (
              <div key={actor.id} className="flex justify-between rounded-lg bg-zinc-900 px-3 py-2 text-xs">
                <span>{actor.display_name}{actor.role_label ? ` · ${actor.role_label}` : ''}</span>
                <span className="font-mono text-zinc-500">{actor.kind} · {actor.status}</span>
              </div>
            ))}
          </div>
        </section>
        <section>
          <h4 className="mb-2 text-xs font-mono uppercase tracking-wider text-zinc-400">Scene v{ragState.scene_version ?? 0}</h4>
          <div className="mb-2 rounded-xl bg-zinc-900 p-3 font-mono text-xs text-zinc-300">{ragState.current_state || 'No legacy state.'}</div>
          <JsonBlock value={ragState.scene_state} />
        </section>
        <section>
          <h4 className="mb-2 text-xs font-mono uppercase tracking-wider text-zinc-400">Summary checkpoint seq {ragState.summary_upto_seq ?? '—'}</h4>
          <div className="mb-2 rounded-xl bg-zinc-900 p-3 text-xs leading-relaxed text-zinc-300">{ragState.global_summary || 'No summary yet.'}</div>
          <JsonBlock value={ragState.summary_json} />
        </section>
        <section>
          <h4 className="mb-2 text-xs font-mono uppercase tracking-wider text-zinc-400">Facts by actor</h4>
          {!facts.length ? <p className="text-xs italic text-zinc-600">No facts yet.</p> : (
            <div className="space-y-2">
              {facts.map((fact) => (
                <div key={fact.id} className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-3">
                  <p className="text-xs font-medium text-zinc-200">{fact.raw_fact}</p>
                  <p className="mt-1 font-mono text-[10px] text-zinc-500">
                    {actorName(fact.subject_actor_id)} → {fact.predicate} → {fact.object_actor_id ? actorName(fact.object_actor_id) : fact.object}
                    {fact.scope ? ` · ${fact.scope}` : ''}{fact.status ? ` · ${fact.status}` : ''}
                  </p>
                  {Array.isArray(fact.witness_actor_ids) && fact.witness_actor_ids.length > 0 && (
                    <p className="mt-1 text-[10px] text-zinc-600">Witnesses: {fact.witness_actor_ids.map((id) => actorName(String(id))).join(', ')}</p>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
