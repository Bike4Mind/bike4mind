import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { ChatModels, ModelBackend, type ModelInfo } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { getLlmByModel } from '../index';
import { BaseBedrockBackend } from './base';
import AnthropicBedrockBackend from './anthropic';
import ConverseBedrockBackend from './converse';

const families = [
  {
    name: 'Invoke',
    id: ChatModels.CLAUDE_5_5_HAIKU_BEDROCK,
    family: 'bedrock-anthropic',
    constructor: AnthropicBedrockBackend,
    payload: {
      content: [{ type: 'text', text: 'completed' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 12, output_tokens: 4, cache_read_input_tokens: 5, cache_creation_input_tokens: 3 },
    },
  },
  {
    name: 'Converse',
    id: ChatModels.NOVA_PRO_BEDROCK,
    family: 'bedrock-converse',
    constructor: ConverseBedrockBackend,
    payload: {
      output: { message: { content: [{ text: 'completed' }] } },
      stopReason: 'end_turn',
      usage: { inputTokens: 12, outputTokens: 4, cacheReadInputTokens: 5, cacheWriteInputTokens: 3 },
    },
  },
] as const;
type Family = (typeof families)[number];
const messages = [{ role: 'user' as const, content: 'hello' }];
function success(payload: unknown) {
  return {
    response: {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify(payload)),
    },
  };
}
function factory(family: Family, adapterFamily = false) {
  const model: ModelInfo = {
    id: family.id,
    backend: ModelBackend.Bedrock,
    type: 'text',
    contextWindow: 200000,
    max_tokens: 8192,
    pricing: { 200000: { input: 1e-6, output: 2e-6 } },
    ...(adapterFamily ? { adapterFamily: family.family } : {}),
  };
  const backend = getLlmByModel({}, { modelInfo: model, logger: new Logger() });
  expect(backend).toBeInstanceOf(family.constructor);
  expect(backend).toBeInstanceOf(BaseBedrockBackend);
  return backend as BaseBedrockBackend;
}
function instrument(backend: BaseBedrockBackend) {
  const internals = backend as unknown as {
    createAbortAwareClient(model: string): BedrockRuntimeClient;
    updateClientForModel(model: string): void;
    _bedrockRuntime: BedrockRuntimeClient;
  };
  const clients: Array<{ client: BedrockRuntimeClient; transport: ReturnType<typeof transport> }> = [];
  function transport() {
    return {
      handle:
        vi.fn<
          (request: { path: string }, options?: { abortSignal?: AbortSignal }) => Promise<ReturnType<typeof success>>
        >(),
      destroy: vi.fn(),
      metadata: { handlerProtocol: 'h2' },
    };
  }
  const inject = (client: BedrockRuntimeClient) => {
    const handler = transport();
    Object.assign(client.config, {
      requestHandler: handler,
      credentials: async () => ({ accessKeyId: 'synthetic-key', secretAccessKey: 'synthetic-secret' }),
    });
    clients.push({ client, transport: handler });
    return client;
  };
  const create = internals.createAbortAwareClient.bind(backend);
  const update = internals.updateClientForModel.bind(backend);
  vi.spyOn(internals, 'createAbortAwareClient').mockImplementation(model => inject(create(model)));
  vi.spyOn(internals, 'updateClientForModel').mockImplementation(model => {
    update(model);
    inject(internals._bedrockRuntime);
  });
  return clients;
}
afterEach(() => vi.restoreAllMocks());

describe.each(families)('$name real factory single-attempt transport', family => {
  it.each([false, true])(
    'keeps the dispatched model and canonical usage through family routing=%s',
    async adapterFamily => {
      const backend = factory(family, adapterFamily);
      const clients = instrument(backend);
      const controller = new AbortController();
      const callback = vi.fn(async () => {});
      const completion = backend.complete(
        family.id,
        messages,
        { stream: false, maxTokens: 32, retryMode: 'single-attempt', abortSignal: controller.signal },
        callback
      );
      expect(clients).toHaveLength(1);
      clients[0].transport.handle.mockResolvedValue(success(family.payload));
      await completion;
      expect(clients[0].transport.handle).toHaveBeenCalledOnce();
      const [request, options] = clients[0].transport.handle.mock.calls[0];
      expect(decodeURIComponent(request.path)).toContain(family.id);
      expect(request.path).toMatch(family.name === 'Invoke' ? /\/invoke$/ : /\/converse$/);
      expect(options?.abortSignal).toBe(controller.signal);
      expect(await clients[0].client.config.maxAttempts()).toBe(1);
      expect(await clients[0].client.config.retryStrategy()).toMatchObject({ mode: 'standard' });
      expect(callback).toHaveBeenCalledExactlyOnceWith(
        ['completed'],
        expect.objectContaining({
          inputTokens: 12,
          outputTokens: 4,
          cacheReadInputTokens: 5,
          cacheCreationInputTokens: 3,
        })
      );
      expect(clients[0].transport.destroy).toHaveBeenCalledOnce();
    }
  );

  it('keeps concurrent legacy and single-attempt clients isolated while joining cancellation', async () => {
    const backend = factory(family);
    const clients = instrument(backend);
    const controller = new AbortController();
    const pending = Promise.withResolvers<ReturnType<typeof success>>();
    const callback = vi.fn(async () => {});
    const completion = backend.complete(
      family.id,
      messages,
      { stream: false, retryMode: 'single-attempt', abortSignal: controller.signal },
      callback
    );
    expect(clients).toHaveLength(1);
    clients[0].transport.handle.mockReturnValue(pending.promise);
    await vi.waitFor(() => expect(clients[0].transport.handle).toHaveBeenCalledOnce());
    const legacy = backend.complete(family.id, messages, { stream: false }, async () => {});
    expect(clients).toHaveLength(2);
    clients[1].transport.handle.mockResolvedValue(success(family.payload));
    await legacy;
    expect(await clients[1].client.config.maxAttempts()).toBe(6);
    expect(await clients[1].client.config.retryStrategy()).toMatchObject({ mode: 'adaptive' });
    expect(clients[1].transport.destroy).not.toHaveBeenCalled();
    expect(clients[0].transport.destroy).not.toHaveBeenCalled();
    controller.abort();
    const rejected = expect(completion).rejects.toMatchObject({ name: 'AbortError' });
    pending.resolve(success(family.payload));
    await rejected;
    expect(callback).toHaveBeenCalledExactlyOnceWith([], expect.objectContaining({ inputTokens: 12, outputTokens: 4 }));
    expect(clients[0].transport.handle).toHaveBeenCalledOnce();
    expect(clients[0].transport.destroy).toHaveBeenCalledOnce();
    expect(clients[1].transport.destroy).not.toHaveBeenCalled();
  });
});
