export type ProviderKind = 'chat' | 'utility';
export type EnvLike = Record<string, string | undefined>;
export type MultiActorMode = 'off' | 'shadow' | 'on';

export interface ProviderConfig {
  kind: ProviderKind;
  baseUrl: string;
  chatUrl: string;
  apiKey?: string;
  modelId: string;
  host: string | null;
  isCustomEndpoint: boolean;
  supportsMinP: boolean;
  supportsRepetitionPenalty: boolean;
  supportsStop: boolean;
  supportsReasoningEffort: boolean;
}

export interface SamplerOptions {
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  minP?: number;
  repetitionPenalty?: number;
  stop?: string[];
  stream?: boolean;
  includeUsage?: boolean;
}

const NOVITA_BASE_URL = 'https://api.novita.ai/v3/openai';
const DEFAULT_MODEL_ID = 'zai-org/glm-5.3-flash';

function envValue(env: EnvLike, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

function envFlag(env: EnvLike, name: string): boolean {
  const value = envValue(env, name)?.toLowerCase();
  return value === '1' || value === 'true' || value === 'yes' || value === 'on';
}

function normalizeBaseUrl(value: string): string {
  return value.replace(/\/+$/, '');
}

function providerHost(baseUrl: string): string | null {
  try {
    return new URL(baseUrl).host;
  } catch {
    return null;
  }
}

function buildProvider(
  kind: ProviderKind,
  env: EnvLike,
  values: { baseUrl?: string; apiKey?: string; modelId?: string }
): ProviderConfig {
  const baseUrl = normalizeBaseUrl(values.baseUrl ?? NOVITA_BASE_URL);
  const prefix = kind === 'chat' ? 'AI' : 'UTILITY_AI';
  const isCustomEndpoint = baseUrl !== NOVITA_BASE_URL;

  return {
    kind,
    baseUrl,
    chatUrl: `${baseUrl}/chat/completions`,
    apiKey: values.apiKey,
    modelId: values.modelId ?? DEFAULT_MODEL_ID,
    host: providerHost(baseUrl),
    isCustomEndpoint,
    supportsMinP: envFlag(env, `${prefix}_SUPPORTS_MIN_P`),
    supportsRepetitionPenalty: envFlag(env, `${prefix}_SUPPORTS_REPETITION_PENALTY`),
    supportsStop: envFlag(env, `${prefix}_SUPPORTS_STOP`),
    supportsReasoningEffort:
      envFlag(env, `${prefix}_SUPPORTS_REASONING_EFFORT`) || !isCustomEndpoint,
  };
}

export function getChatProvider(env: EnvLike = process.env): ProviderConfig {
  return buildProvider('chat', env, {
    baseUrl: envValue(env, 'AI_BASE_URL'),
    apiKey: envValue(env, 'AI_API_KEY') ?? envValue(env, 'NOVITA_API_KEY'),
    modelId: envValue(env, 'AI_MODEL_ID'),
  });
}

export function getUtilityProvider(env: EnvLike = process.env): ProviderConfig {
  const chat = getChatProvider(env);
  return buildProvider('utility', env, {
    baseUrl: envValue(env, 'UTILITY_AI_BASE_URL') ?? chat.baseUrl,
    apiKey: envValue(env, 'UTILITY_AI_API_KEY') ?? chat.apiKey,
    modelId: envValue(env, 'UTILITY_AI_MODEL_ID') ?? chat.modelId,
  });
}

export function getMultiActorMode(env: EnvLike = process.env): MultiActorMode {
  const value = envValue(env, 'MULTI_ACTOR_MODE')?.toLowerCase();
  return value === 'shadow' || value === 'on' ? value : 'off';
}

export function buildProviderRequestBody(
  provider: ProviderConfig,
  messages: { role: 'system' | 'user' | 'assistant'; content: string }[],
  sampler: SamplerOptions = {}
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: provider.modelId,
    messages,
    temperature: Math.max(0.1, Math.min(1.5, sampler.temperature ?? 0.8)),
    max_tokens: sampler.maxTokens ?? 350,
    stream: Boolean(sampler.stream),
  };

  if (sampler.stream && sampler.includeUsage) {
    body.stream_options = { include_usage: true };
  }
  if (sampler.topP !== undefined) body.top_p = sampler.topP;
  if (sampler.minP !== undefined && provider.supportsMinP) body.min_p = sampler.minP;
  if (sampler.repetitionPenalty !== undefined && provider.supportsRepetitionPenalty) {
    body.repetition_penalty = sampler.repetitionPenalty;
  }
  if (sampler.stop?.length && provider.supportsStop) body.stop = sampler.stop;
  if (provider.supportsReasoningEffort) body.reasoning_effort = 'none';

  return body;
}

export function providerCostSource(provider: ProviderConfig): 'estimate' | 'unknown' {
  return provider.isCustomEndpoint ? 'unknown' : 'estimate';
}
