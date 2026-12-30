import crypto from 'node:crypto';
import type { CostSource, MultiActorMode } from './chat/types';

// OpenAI-compatible provider layer (no Novita dependency or defaults).
// Supports separate AI_* (chat) and UTILITY_AI_* (facts/summary/state/title/character gen).

export interface ProviderCapabilities {
  minP: boolean;
  repetitionPenalty: boolean;
  stop: boolean;
  reasoningEffort: boolean;
}

export interface ProviderConfig {
  role: 'chat' | 'utility';
  baseUrl: string;
  chatUrl: string;
  baseUrlHost: string;
  apiKey: string | undefined;
  modelId: string;
  capabilities: ProviderCapabilities;
  isFallbackFromChat: boolean;
}

/** Read an env var, treating empty or whitespace-only strings as unset. */
export function cleanEnv(name: string, env: Record<string, string | undefined> = process.env): string | undefined {
  const val = env[name];
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseBoolEnv(
  name: string,
  defaultValue: boolean,
  env: Record<string, string | undefined> = process.env
): boolean {
  const v = cleanEnv(name, env)?.toLowerCase();
  if (!v) return defaultValue;
  if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true;
  if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false;
  return defaultValue;
}

export function extractBaseUrlHost(url: string): string {
  if (!url) return '';
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

export function getCapabilities(
  prefix: 'AI' | 'UTILITY_AI',
  env: Record<string, string | undefined> = process.env
): ProviderCapabilities {
  return {
    minP: parseBoolEnv(
      `${prefix}_SUPPORTS_MIN_P`,
      parseBoolEnv('AI_SUPPORTS_MIN_P', true, env),
      env
    ),
    repetitionPenalty: parseBoolEnv(
      `${prefix}_SUPPORTS_REPETITION_PENALTY`,
      parseBoolEnv('AI_SUPPORTS_REPETITION_PENALTY', true, env),
      env
    ),
    stop: parseBoolEnv(
      `${prefix}_SUPPORTS_STOP`,
      parseBoolEnv('AI_SUPPORTS_STOP', true, env),
      env
    ),
    // Default false: many OpenAI-compatible servers reject reasoning_effort='none'.
    reasoningEffort: parseBoolEnv(
      `${prefix}_SUPPORTS_REASONING_EFFORT`,
      parseBoolEnv('AI_SUPPORTS_REASONING_EFFORT', false, env),
      env
    ),
  };
}

export function getChatProviderConfig(env: Record<string, string | undefined> = process.env): ProviderConfig {
  const rawBase = cleanEnv('AI_BASE_URL', env) ?? '';
  const baseUrl = rawBase.replace(/\/+$/, '');
  const apiKey = cleanEnv('AI_API_KEY', env);
  const modelId = cleanEnv('AI_MODEL_ID', env) ?? '';
  return {
    role: 'chat',
    baseUrl,
    chatUrl: baseUrl ? `${baseUrl}/chat/completions` : '',
    baseUrlHost: extractBaseUrlHost(baseUrl),
    apiKey,
    modelId,
    capabilities: getCapabilities('AI', env),
    isFallbackFromChat: false,
  };
}

export function getUtilityProviderConfig(env: Record<string, string | undefined> = process.env): ProviderConfig {
  const chat = getChatProviderConfig(env);
  const utilBase = cleanEnv('UTILITY_AI_BASE_URL', env);
  const utilKey = cleanEnv('UTILITY_AI_API_KEY', env);
  const utilModel = cleanEnv('UTILITY_AI_MODEL_ID', env);

  const isFallbackFromChat = !utilBase;
  const baseUrl = (utilBase ?? chat.baseUrl).replace(/\/+$/, '');
  const apiKey = utilKey ?? chat.apiKey;
  const modelId = utilModel ?? chat.modelId;

  return {
    role: 'utility',
    baseUrl,
    chatUrl: baseUrl ? `${baseUrl}/chat/completions` : '',
    baseUrlHost: extractBaseUrlHost(baseUrl),
    apiKey,
    modelId,
    capabilities: isFallbackFromChat ? chat.capabilities : getCapabilities('UTILITY_AI', env),
    isFallbackFromChat,
  };
}

export function isSameEndpoint(a: ProviderConfig, b: ProviderConfig): boolean {
  return Boolean(a.chatUrl && b.chatUrl && a.chatUrl === b.chatUrl);
}

export function getMultiActorMode(env: Record<string, string | undefined> = process.env): MultiActorMode {
  const raw = cleanEnv('MULTI_ACTOR_MODE', env)?.toLowerCase();
  if (raw === 'shadow') return 'shadow';
  if (raw === 'new' || raw === 'canary') return 'new';
  if (raw === 'all' || raw === 'on' || raw === 'true' || raw === '1') return 'all';
  return 'off';
}

export function isMultiActorEnabledForSession(
  session: { multi_actor_enabled?: boolean | null },
  mode: MultiActorMode = getMultiActorMode()
): boolean {
  if (mode === 'all') return true;
  if (mode === 'new') return Boolean(session.multi_actor_enabled);
  return false;
}

export function hashPrompt(
  system: string,
  messages: Array<{ role: string; content: string }>
): string {
  return crypto
    .createHash('sha256')
    .update(system)
    .update('\n---\n')
    .update(JSON.stringify(messages))
    .digest('hex')
    .slice(0, 16);
}

export interface ChatSamplerOptions {
  temperature?: number;
  minP?: number;
  repetitionPenalty?: number;
  maxTokens?: number;
  stop?: string[];
  reasoningEffort?: string;
}

export function buildChatRequestBody(args: {
  config: ProviderConfig;
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  stream: boolean;
  sampler: ChatSamplerOptions;
}): Record<string, unknown> {
  const { config, messages, stream, sampler } = args;
  const body: Record<string, unknown> = {
    model: config.modelId,
    messages,
    stream,
    temperature: Math.max(0.1, Math.min(1.5, sampler.temperature ?? 0.9)),
    max_tokens: sampler.maxTokens ?? 160,
  };
  if (stream) {
    body.stream_options = { include_usage: true };
  }
  if (config.capabilities.minP && typeof sampler.minP === 'number') {
    body.min_p = sampler.minP;
  }
  if (config.capabilities.repetitionPenalty && typeof sampler.repetitionPenalty === 'number') {
    body.repetition_penalty = sampler.repetitionPenalty;
  }
  if (config.capabilities.stop && sampler.stop && sampler.stop.length > 0) {
    body.stop = sampler.stop;
  }
  if (config.capabilities.reasoningEffort && sampler.reasoningEffort) {
    body.reasoning_effort = sampler.reasoningEffort;
  }
  return body;
}

/** Extract provider-reported cost without ever hardcoding external pricing. */
export function resolveUsageCost(usage: Record<string, unknown> | undefined | null): {
  promptTokens: number;
  completionTokens: number;
  costUsd: number | null;
  costSource: CostSource;
} {
  if (!usage || typeof usage !== 'object') {
    return { promptTokens: 0, completionTokens: 0, costUsd: null, costSource: 'unknown' };
  }
  const promptTokens = typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : 0;
  const completionTokens = typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0;
  const rawCost =
    typeof usage.cost_usd === 'number'
      ? usage.cost_usd
      : typeof usage.cost === 'number'
        ? usage.cost
        : null;
  return {
    promptTokens,
    completionTokens,
    costUsd: rawCost,
    costSource: rawCost !== null ? 'provider' : 'unknown',
  };
}

// Serialized queue for utility calls when sharing a single runtime with chat.
let utilityTail: Promise<void> = Promise.resolve();
let activeChatStreams = 0;
const chatIdleWaiters: Array<() => void> = [];

function notifyChatIdleIfReady() {
  if (activeChatStreams === 0 && chatIdleWaiters.length > 0) {
    const waiters = chatIdleWaiters.splice(0);
    for (const w of waiters) w();
  }
}

async function waitForChatIdle(timeoutMs = 15000): Promise<void> {
  if (activeChatStreams === 0) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    chatIdleWaiters.push(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export function withUtilityQueue<T>(
  fn: () => Promise<T>,
  sharedEndpoint: boolean
): Promise<T> {
  if (!sharedEndpoint) return fn();
  const run = utilityTail.then(async () => {
    await waitForChatIdle();
    return fn();
  });
  utilityTail = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

export function assertProviderReady(config: ProviderConfig): void {
  if (!config.chatUrl) {
    throw new Error(
      config.role === 'utility'
        ? 'UTILITY_AI_BASE_URL / AI_BASE_URL not configured'
        : 'AI_BASE_URL not configured'
    );
  }
  if (!config.apiKey) {
    throw new Error(
      config.role === 'utility'
        ? 'UTILITY_AI_API_KEY / AI_API_KEY not configured'
        : 'AI_API_KEY not configured'
    );
  }
  if (!config.modelId) {
    throw new Error(
      config.role === 'utility'
        ? 'UTILITY_AI_MODEL_ID / AI_MODEL_ID not configured'
        : 'AI_MODEL_ID not configured'
    );
  }
}

/** Streaming fetch against the chat model endpoint with 1 transient retry and abort tracking. */
export async function callChatModelStream(args: {
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  sampler: ChatSamplerOptions;
  signal?: AbortSignal;
  config?: ProviderConfig;
}): Promise<{ response: Response; config: ProviderConfig; requestBody: Record<string, unknown>; release: () => void }> {
  const config = args.config ?? getChatProviderConfig();
  assertProviderReady(config);

  const requestBody = buildChatRequestBody({
    config,
    messages: args.messages,
    stream: true,
    sampler: args.sampler,
  });

  activeChatStreams++;
  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      activeChatStreams = Math.max(0, activeChatStreams - 1);
      notifyChatIdleIfReady();
    }
  };

  let res: Response | null = null;
  let lastFetchErr: unknown;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        res = await fetch(config.chatUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${config.apiKey}`,
          },
          body: JSON.stringify(requestBody),
          signal: args.signal,
        });
        break;
      } catch (err) {
        if (args.signal?.aborted) throw err;
        lastFetchErr = err;
        if (attempt === 0) await new Promise((r) => setTimeout(r, 800));
      }
    }
    if (!res) {
      throw lastFetchErr instanceof Error ? lastFetchErr : new Error('AI fetch failed');
    }
    if (!res.ok) {
      return { response: res, config, requestBody, release };
    }
    return { response: res, config, requestBody, release };
  } catch (err) {
    release();
    throw err;
  }
}

/** Non-streaming completion against the utility model (queued behind chat if sharing endpoint). */
export async function callUtilityModel(
  userPrompt: string,
  temperature = 0.8,
  maxTokens = 350,
  system?: string,
  options?: { config?: ProviderConfig; signal?: AbortSignal }
): Promise<string> {
  const chatCfg = getChatProviderConfig();
  const config = options?.config ?? getUtilityProviderConfig();
  assertProviderReady(config);

  const shared = isSameEndpoint(chatCfg, config);
  return withUtilityQueue(async () => {
    const messages: Array<{ role: 'system' | 'user'; content: string }> = [
      ...(system ? [{ role: 'system' as const, content: system }] : []),
      { role: 'user' as const, content: userPrompt },
    ];
    const body = JSON.stringify(
      buildChatRequestBody({
        config,
        messages,
        stream: false,
        sampler: {
          temperature,
          maxTokens,
          reasoningEffort: config.capabilities.reasoningEffort ? 'none' : undefined,
        },
      })
    );

    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(config.chatUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${config.apiKey}`,
          },
          body,
          signal: options?.signal,
        });
        if (!res.ok) {
          const t = await res.text().catch(() => '');
          const transient = res.status === 429 || res.status >= 500;
          if (!transient || attempt === 1) {
            throw new Error(`AI provider ${res.status}: ${t.slice(0, 200)}`);
          }
          await new Promise((r) => setTimeout(r, 700));
          continue;
        }
        const j = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
        return j.choices?.[0]?.message?.content ?? '';
      } catch (e) {
        if (options?.signal?.aborted) throw e;
        lastErr = e;
        if (attempt === 1) break;
        await new Promise((r) => setTimeout(r, 700));
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('AI utility call failed');
  }, shared);
}

/** Extract JSON from a utility LLM call. Returns null on failure. */
export async function callUtilityJson<T>(
  userPrompt: string,
  options?: { maxTokens?: number; system?: string; config?: ProviderConfig }
): Promise<T | null> {
  try {
    const txt = await callUtilityModel(
      userPrompt,
      0.2,
      options?.maxTokens ?? 450,
      options?.system ?? 'You are a JSON-only extraction assistant. Output valid JSON, nothing else.',
      { config: options?.config }
    );
    const md = txt.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
    const candidate = md ? md[1] : txt;
    const m = candidate.match(/\{[\s\S]*\}/);
    return m ? (JSON.parse(m[0]) as T) : null;
  } catch (e) {
    console.error('[provider] JSON extraction failed:', e instanceof Error ? e.message : e);
    return null;
  }
}
