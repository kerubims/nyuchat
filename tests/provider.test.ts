import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildProviderRequestBody,
  getChatProvider,
  getMultiActorMode,
  getUtilityProvider,
  providerCostSource,
} from '../lib/provider';

test('empty AI env values fall back to Novita defaults', () => {
  const provider = getChatProvider({
    AI_BASE_URL: '',
    AI_API_KEY: '',
    AI_MODEL_ID: '',
    NOVITA_API_KEY: 'novita-key',
  });

  assert.equal(provider.baseUrl, 'https://api.novita.ai/v3/openai');
  assert.equal(provider.chatUrl, 'https://api.novita.ai/v3/openai/chat/completions');
  assert.equal(provider.apiKey, 'novita-key');
  assert.equal(provider.isCustomEndpoint, false);
  assert.equal(providerCostSource(provider), 'estimate');
});

test('utility provider falls back to chat provider and can override it', () => {
  const env = {
    AI_BASE_URL: 'https://chat.example.test/v1/',
    AI_API_KEY: 'chat-key',
    AI_MODEL_ID: 'chat-model',
  };

  const fallback = getUtilityProvider(env);
  assert.equal(fallback.baseUrl, 'https://chat.example.test/v1');
  assert.equal(fallback.modelId, 'chat-model');
  assert.equal(fallback.apiKey, 'chat-key');
  assert.equal(providerCostSource(fallback), 'unknown');

  const utility = getUtilityProvider({
    ...env,
    UTILITY_AI_BASE_URL: 'https://utility.example.test/v1',
    UTILITY_AI_API_KEY: 'utility-key',
    UTILITY_AI_MODEL_ID: 'utility-model',
  });
  assert.equal(utility.host, 'utility.example.test');
  assert.equal(utility.modelId, 'utility-model');
  assert.equal(utility.apiKey, 'utility-key');
});

test('sampler fields are capability-gated', () => {
  const provider = getChatProvider({
    AI_BASE_URL: 'https://chat.example.test/v1',
    AI_MODEL_ID: 'nyuchat-stheno-v1',
  });

  const body = buildProviderRequestBody(
    provider,
    [{ role: 'user', content: 'hello' }],
    {
      temperature: 0.9,
      maxTokens: 160,
      minP: 0.08,
      repetitionPenalty: 1.1,
      stop: ['[Zack]'],
      stream: true,
      includeUsage: true,
    }
  );

  assert.equal(body.temperature, 0.9);
  assert.equal(body.max_tokens, 160);
  assert.equal(body.min_p, undefined);
  assert.equal(body.repetition_penalty, undefined);
  assert.equal(body.stop, undefined);
  assert.equal(body.reasoning_effort, undefined);
  assert.deepEqual(body.stream_options, { include_usage: true });
});

test('supported sampler fields are sent for a configured custom endpoint', () => {
  const provider = getChatProvider({
    AI_BASE_URL: 'https://chat.example.test/v1',
    AI_SUPPORTS_MIN_P: 'true',
    AI_SUPPORTS_REPETITION_PENALTY: '1',
    AI_SUPPORTS_STOP: 'yes',
  });

  const body = buildProviderRequestBody(provider, [{ role: 'user', content: 'hello' }], {
    minP: 0.08,
    repetitionPenalty: 1.1,
    stop: ['[Zack]'],
  });

  assert.equal(body.min_p, 0.08);
  assert.equal(body.repetition_penalty, 1.1);
  assert.deepEqual(body.stop, ['[Zack]']);
});

test('multi actor mode defaults off and parses shadow/on', () => {
  assert.equal(getMultiActorMode({}), 'off');
  assert.equal(getMultiActorMode({ MULTI_ACTOR_MODE: 'shadow' }), 'shadow');
  assert.equal(getMultiActorMode({ MULTI_ACTOR_MODE: 'ON' }), 'on');
  assert.equal(getMultiActorMode({ MULTI_ACTOR_MODE: 'yes' }), 'off');
});
