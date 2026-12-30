import { describe, expect, it } from 'vitest';
import {
  buildChatRequestBody,
  cleanEnv,
  extractBaseUrlHost,
  getChatProviderConfig,
  getMultiActorMode,
  getUtilityProviderConfig,
  isMultiActorEnabledForSession,
  isSameEndpoint,
  resolveUsageCost,
  withUtilityQueue,
} from '@/lib/provider';

describe('provider configuration', () => {
  it('treats empty env strings as unset (no unsafe /chat/completions)', () => {
    const env: Record<string, string | undefined> = {
      AI_BASE_URL: '   ',
      AI_API_KEY: '',
      AI_MODEL_ID: '',
    };
    expect(cleanEnv('AI_BASE_URL', env)).toBeUndefined();
    const cfg = getChatProviderConfig(env);
    expect(cfg.baseUrl).toBe('');
    expect(cfg.chatUrl).toBe('');
    expect(cfg.apiKey).toBeUndefined();
    expect(cfg.modelId).toBe('');
  });

  it('has zero Novita defaults or fallback even if NOVITA_API_KEY exists', () => {
    const env: Record<string, string | undefined> = {
      NOVITA_API_KEY: 'should-be-ignored',
    };
    const cfg = getChatProviderConfig(env);
    expect(cfg.baseUrl).toBe('');
    expect(cfg.chatUrl).toBe('');
    expect(cfg.apiKey).toBeUndefined();
    expect(cfg.modelId).toBe('');
  });

  it('falls back utility provider to AI_* when UTILITY_AI_* is unset or empty', () => {
    const env: Record<string, string | undefined> = {
      AI_BASE_URL: 'https://example-colab.test/v1/',
      AI_API_KEY: 'chat-key',
      AI_MODEL_ID: 'lora-v6',
      UTILITY_AI_BASE_URL: '',
      UTILITY_AI_API_KEY: '   ',
      UTILITY_AI_MODEL_ID: '',
    };
    const chat = getChatProviderConfig(env);
    const util = getUtilityProviderConfig(env);
    expect(util.isFallbackFromChat).toBe(true);
    expect(util.chatUrl).toBe('https://example-colab.test/v1/chat/completions');
    expect(util.apiKey).toBe('chat-key');
    expect(util.modelId).toBe('lora-v6');
    expect(isSameEndpoint(chat, util)).toBe(true);
  });

  it('keeps separate utility endpoint when UTILITY_AI_* is set', () => {
    const env: Record<string, string | undefined> = {
      AI_BASE_URL: 'https://chat.test/v1',
      AI_API_KEY: 'chat-key',
      AI_MODEL_ID: 'chat-model',
      UTILITY_AI_BASE_URL: 'https://util.test/v1',
      UTILITY_AI_API_KEY: 'util-key',
      UTILITY_AI_MODEL_ID: 'util-model',
      UTILITY_AI_SUPPORTS_MIN_P: 'false',
    };
    const chat = getChatProviderConfig(env);
    const util = getUtilityProviderConfig(env);
    expect(util.isFallbackFromChat).toBe(false);
    expect(util.baseUrlHost).toBe('util.test');
    expect(util.capabilities.minP).toBe(false);
    expect(isSameEndpoint(chat, util)).toBe(false);
  });

  it('extracts host only without credentials or path', () => {
    expect(extractBaseUrlHost('https://user:pass@my-tunnel.test:8443/v1?key=secret')).toBe('my-tunnel.test:8443');
    expect(extractBaseUrlHost('')).toBe('');
  });

  it('filters unsupported sampler fields based on provider capability flags', () => {
    const cfg = getChatProviderConfig({
      AI_BASE_URL: 'https://chat.test/v1',
      AI_API_KEY: 'k',
      AI_MODEL_ID: 'm',
      AI_SUPPORTS_MIN_P: 'false',
      AI_SUPPORTS_REPETITION_PENALTY: 'true',
      AI_SUPPORTS_STOP: 'false',
      AI_SUPPORTS_REASONING_EFFORT: 'false',
    });
    const body = buildChatRequestBody({
      config: cfg,
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      sampler: {
        temperature: 0.9,
        minP: 0.08,
        repetitionPenalty: 1.1,
        maxTokens: 160,
        stop: ['\n[Zack]'],
        reasoningEffort: 'none',
      },
    });
    expect(body.temperature).toBe(0.9);
    expect(body.max_tokens).toBe(160);
    expect(body.repetition_penalty).toBe(1.1);
    expect('min_p' in body).toBe(false);
    expect('stop' in body).toBe(false);
    expect('reasoning_effort' in body).toBe(false);
  });

  it('never hardcodes provider cost when usage omits pricing', () => {
    expect(resolveUsageCost({ prompt_tokens: 100, completion_tokens: 50 })).toEqual({
      promptTokens: 100,
      completionTokens: 50,
      costUsd: null,
      costSource: 'unknown',
    });
    expect(resolveUsageCost({ prompt_tokens: 100, completion_tokens: 50, cost_usd: 0.002 })).toEqual({
      promptTokens: 100,
      completionTokens: 50,
      costUsd: 0.002,
      costSource: 'provider',
    });
  });

  it('evaluates MULTI_ACTOR_MODE rollout flag cleanly', () => {
    expect(getMultiActorMode({})).toBe('off');
    expect(getMultiActorMode({ MULTI_ACTOR_MODE: 'shadow' })).toBe('shadow');
    expect(getMultiActorMode({ MULTI_ACTOR_MODE: 'canary' })).toBe('new');
    expect(getMultiActorMode({ MULTI_ACTOR_MODE: 'all' })).toBe('all');

    expect(isMultiActorEnabledForSession({ multi_actor_enabled: true }, 'off')).toBe(false);
    expect(isMultiActorEnabledForSession({ multi_actor_enabled: true }, 'shadow')).toBe(false);
    expect(isMultiActorEnabledForSession({ multi_actor_enabled: false }, 'new')).toBe(false);
    expect(isMultiActorEnabledForSession({ multi_actor_enabled: true }, 'new')).toBe(true);
    expect(isMultiActorEnabledForSession({ multi_actor_enabled: false }, 'all')).toBe(true);
  });

  it('serializes utility calls when sharing endpoint', async () => {
    const order: string[] = [];
    const p1 = withUtilityQueue(async () => {
      order.push('a-start');
      await new Promise((r) => setTimeout(r, 20));
      order.push('a-end');
      return 1;
    }, true);
    const p2 = withUtilityQueue(async () => {
      order.push('b-start');
      order.push('b-end');
      return 2;
    }, true);
    await Promise.all([p1, p2]);
    expect(order).toEqual(['a-start', 'a-end', 'b-start', 'b-end']);
  });
});
