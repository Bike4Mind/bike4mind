/**
 * Catalog-record consumption on the Anthropic request builder (spec 5.4).
 *
 * The adapter table wins for every id it lists. A model only the catalog knows
 * gets its thinking shape and its sampling gate from the record instead of from
 * an id substring nobody updated.
 */

import { describe, expect, it } from 'vitest';
import { ChatModels, type ModelInfo } from '@bike4mind/common';
import { AnthropicBackend } from './anthropicBackend';

function buildBackend() {
  const backend = new AnthropicBackend('test-key');
  const captured: Array<Record<string, unknown>> = [];
  (backend as unknown as { _api: unknown })._api = {
    messages: {
      create: async (apiParams: Record<string, unknown>) => {
        captured.push(apiParams);
        return { content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } };
      },
    },
  };
  return { backend, captured };
}

function record(id: string, overrides: Partial<ModelInfo> = {}): ModelInfo {
  return {
    id: id as ModelInfo['id'],
    type: 'text',
    name: id,
    backend: 'anthropic',
    contextWindow: 200_000,
    max_tokens: 64_000,
    supportsImageVariation: false,
    pricing: {},
    ...overrides,
  };
}

async function run(backend: AnthropicBackend, model: string, options: Record<string, unknown> = {}) {
  await backend.complete(
    model,
    [{ role: 'user', content: 'hi' }],
    { maxTokens: 1024, temperature: 0.3, topP: 0.5, topK: 40, ...options },
    async () => {}
  );
}

function expectNoSampling(request: Record<string, unknown>) {
  expect(request).not.toHaveProperty('temperature');
  expect(request).not.toHaveProperty('top_p');
  expect(request).not.toHaveProperty('top_k');
}

describe('AnthropicBackend with no catalog record', () => {
  it('lists every model as taking no sampling params', async () => {
    const models = await buildBackend().backend.getModelInfo();
    expect(models.filter(model => model.acceptsSamplingParams !== false)).toEqual([]);
  });

  it.each([
    ChatModels.CLAUDE_4_5_HAIKU,
    ChatModels.CLAUDE_4_6_SONNET,
    ChatModels.CLAUDE_5_SONNET,
    ChatModels.CLAUDE_5_5_SONNET,
    ChatModels.CLAUDE_5_5_HAIKU,
  ])('omits every sampling param for listed model %s', async model => {
    const { backend, captured } = buildBackend();
    await run(backend, model);
    expectNoSampling(captured[0]);
  });

  it.each([ChatModels.CLAUDE_4_5_HAIKU, ChatModels.CLAUDE_4_6_SONNET])(
    'omits every sampling param for %s with thinking enabled',
    async model => {
      const { backend, captured } = buildBackend();
      await run(backend, model, { thinking: { enabled: true, budget_tokens: 2000 } });
      expect(captured[0].thinking).toMatchObject({ type: 'enabled' });
      expectNoSampling(captured[0]);
    }
  );

  it('omits top_k for claude-3-7 and keeps temperature', async () => {
    const { backend, captured } = buildBackend();
    await run(backend, ChatModels.CLAUDE_3_7_SONNET_ANTHROPIC);
    expect(captured[0]).not.toHaveProperty('top_k');
    expect(captured[0]).toMatchObject({ temperature: 0.3 });
  });
});

describe('AnthropicBackend with a catalog record', () => {
  it('leaves a listed model on the adapter table', async () => {
    const { backend, captured } = buildBackend();
    // A record claiming the adaptive surface must not reshape a model the table lists.
    backend.setDispatchModel(record(ChatModels.CLAUDE_4_5_HAIKU, { thinkingStyle: 'adaptive', can_think: true }));
    await run(backend, ChatModels.CLAUDE_4_5_HAIKU, { thinking: { enabled: true, budget_tokens: 2000 } });
    expect(captured[0].thinking).toMatchObject({ type: 'enabled' });
  });

  it('keeps sampling params for a catalog-only model that does not opt out', async () => {
    const { backend, captured } = buildBackend();
    backend.setDispatchModel(record('claude-sonnet-9'));
    await run(backend, 'claude-sonnet-9');
    expect(captured[0]).toMatchObject({ temperature: 0.3, top_p: 0.5 });
  });

  it.each([{}, { thinking: { enabled: true, budget_tokens: 2000 } }, { reasoningEffort: 'high' }])(
    'omits every sampling param for a catalog-only model that opts out (%o)',
    async options => {
      const { backend, captured } = buildBackend();
      backend.setDispatchModel(record('claude-sonnet-9', { can_think: true, acceptsSamplingParams: false }));
      await run(backend, 'claude-sonnet-9', options);
      expectNoSampling(captured[0]);
    }
  );

  it('drops top_k for a model only the catalog knows', async () => {
    const { backend, captured } = buildBackend();
    backend.setDispatchModel(record('claude-sonnet-9'));
    await run(backend, 'claude-sonnet-9');
    expect(captured[0]).not.toHaveProperty('top_k');
    expect(captured[0]).toMatchObject({ temperature: 0.3 });
  });

  it('drops every sampling param when the record says the thinking style is adaptive', async () => {
    const { backend, captured } = buildBackend();
    backend.setDispatchModel(record('claude-opus-9', { can_think: true, thinkingStyle: 'adaptive' }));
    await run(backend, 'claude-opus-9');
    expect(captured[0]).not.toHaveProperty('temperature');
    expect(captured[0]).not.toHaveProperty('top_p');
    expect(captured[0]).not.toHaveProperty('top_k');
  });

  it('applies the adaptive thinking shape for a model only the catalog knows', async () => {
    const { backend, captured } = buildBackend();
    backend.setDispatchModel(record('claude-opus-9', { can_think: true, thinkingStyle: 'adaptive' }));
    await run(backend, 'claude-opus-9', { thinking: { enabled: true, budget_tokens: 8000 } });
    expect(captured[0].thinking).toEqual({ type: 'adaptive' });
  });

  it('ignores a record describing a different model', async () => {
    const { backend, captured } = buildBackend();
    backend.setDispatchModel(record('claude-opus-9', { can_think: true, thinkingStyle: 'adaptive' }));
    await run(backend, ChatModels.CLAUDE_3_7_SONNET_ANTHROPIC);
    expect(captured[0]).toMatchObject({ temperature: 0.3 });
  });
});
