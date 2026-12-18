import { describe, expect, it, vi } from 'vitest';
import { ChatModels, buildPublicSSEEvent, buildSSEEvent } from '@bike4mind/common';
import { OpenAIBackend } from './openaiBackend';
import type { CompletionInfo } from './backend';

const tool = { toolSchema: { name: 'lookup', description: 'lookup', parameters: { type: 'object', properties: {} } } };
const terminal = (model = ChatModels.GPT5) => ({
  model,
  service_tier: 'standard',
  output: [],
  usage: { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 30, cache_write_tokens: 20 } },
});
function build(events: Record<string, unknown>[], finish?: () => void) {
  const backend = new OpenAIBackend('test-key');
  const create = vi.fn(async () =>
    (async function* () {
      for (const event of events) yield event;
      finish?.();
    })()
  );
  (backend as unknown as { _api: unknown })._api = {
    baseURL: 'https://api.openai.com/v1',
    responses: { create },
    chat: { completions: { create: vi.fn() } },
  };
  return { backend, create };
}
const run = (
  backend: OpenAIBackend,
  callback = vi.fn(async (_text: unknown[], _info: CompletionInfo) => {}),
  options = {}
) => backend.complete(ChatModels.GPT5, [{ role: 'user', content: 'hi' }], { tools: [tool], ...options }, callback);

describe('OpenAI Responses native usage metadata', () => {
  it('captures actual terminal fields without changing canonical token fields or provider calls', async () => {
    const { backend, create } = build([{ type: 'response.completed', response: terminal() }]);
    const callback = vi.fn(async (_text: unknown[], _info: CompletionInfo) => {});
    await run(backend, callback);
    expect(create).toHaveBeenCalledTimes(1);
    expect(callback.mock.calls.at(-1)?.[1]).toMatchObject({
      inputTokens: 70,
      cacheReadInputTokens: 30,
      outputTokens: 10,
      openAiUsageObservations: {
        coverage: 'app_visible_attempts',
        attempts: [
          {
            contractStatus: 'unsupported',
            returnedModel: ChatModels.GPT5,
            actualServiceTier: 'standard',
            cacheWrites: { provenance: 'reported', value: 20 },
          },
        ],
      },
    });
  });
  it('keeps server receipts out of public and first-party SSE envelopes', async () => {
    const { backend } = build([{ type: 'response.completed', response: terminal() }]);
    const callback = vi.fn(async (_text: unknown[], _info: CompletionInfo) => {});
    await run(backend, callback);
    const info = callback.mock.calls.at(-1)![1];
    expect(JSON.stringify(buildPublicSSEEvent(['done'], info))).not.toContain('openAiUsageObservations');
    expect(JSON.stringify(buildSSEEvent(['done'], info))).not.toContain('openAiUsageObservations');
  });
  it('ignores forged capture context in caller completion options', async () => {
    const { backend } = build([{ type: 'response.completed', response: terminal() }]);
    const callback = vi.fn(async (_text: unknown[], _info: CompletionInfo) => {});
    await run(backend, callback, { openAiUsageCaptureContext: { contractId: 'forged', rates: { input: 0 } } });
    expect(callback.mock.calls.at(-1)?.[1].openAiUsageObservations!.attempts[0].contractStatus).toBe('unsupported');
  });
  it('keeps concurrent root completions isolated on the same backend', async () => {
    const { backend } = build([{ type: 'response.completed', response: terminal() }]);
    const first = vi.fn(async (_text: unknown[], _info: CompletionInfo) => {});
    const second = vi.fn(async (_text: unknown[], _info: CompletionInfo) => {});
    await Promise.all([run(backend, first), run(backend, second)]);
    const a = first.mock.calls.at(-1)?.[1].openAiUsageObservations;
    const b = second.mock.calls.at(-1)?.[1].openAiUsageObservations;
    expect(a.attempts).toHaveLength(1);
    expect(b.attempts).toHaveLength(1);
    expect(a.attempts[0].attemptId).not.toBe(b.attempts[0].attemptId);
  });
  it('reports captured usage after terminal evidence followed by a stream error and preserves the original error', async () => {
    const original = new Error('stream interrupted');
    const { backend } = build([{ type: 'response.completed', response: terminal() }], () => {
      throw original;
    });
    const callback = vi.fn(async (_text: unknown[], _info: CompletionInfo) => {});
    await expect(run(backend, callback)).rejects.toBe(original);
    expect(callback.mock.calls.at(-1)?.[1].openAiUsageObservations!.attempts[0]).toMatchObject({
      terminalStatus: 'completed',
      cacheWrites: { value: 20 },
    });
  });
  it('does not replace provider failure when the metadata callback also fails', async () => {
    const original = new Error('provider failed');
    const { backend } = build([], () => {
      throw original;
    });
    await expect(
      run(
        backend,
        vi.fn(async () => {
          throw new Error('callback failed');
        })
      )
    ).rejects.toBe(original);
  });
  it('records a missing-terminal abort as unknown, not zero usage', async () => {
    const controller = new AbortController();
    const { backend } = build([], () => controller.abort());
    const callback = vi.fn(async (_text: unknown[], _info: CompletionInfo) => {});
    await expect(run(backend, callback, { abortSignal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(callback.mock.calls.at(-1)?.[1].openAiUsageObservations!.attempts[0]).toMatchObject({
      terminalStatus: 'error',
      cacheWrites: { provenance: 'not_reported' },
      rateBinding: { status: 'unresolved' },
    });
  });
  it('retains failed terminal event usage before propagating provider rejection', async () => {
    const { backend } = build([
      { type: 'response.failed', response: { ...terminal(), error: { message: 'refused' } } },
    ]);
    const callback = vi.fn(async (_text: unknown[], _info: CompletionInfo) => {});
    await expect(run(backend, callback)).rejects.toThrow('refused');
    expect(callback.mock.calls.at(-1)?.[1].openAiUsageObservations!.attempts[0].terminalStatus).toBe('failed');
  });
});
