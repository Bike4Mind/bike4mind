import { ChatModels, getTurnsCost, type IMessage, type ModelInfo } from '@bike4mind/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Stream } from 'openai/streaming';
import { DeepSeekBackend } from './deepseekBackend';
import type { CompletionInfo } from './backend';

const MONDAY_PEAK = Date.parse('2026-11-30T07:30:00Z');
const MONDAY_OFF_PEAK = Date.parse('2026-11-30T04:30:00Z');
const SATURDAY_PEAK_HOURS = Date.parse('2026-12-05T07:30:00Z');

const literal = async (id: ChatModels): Promise<ModelInfo> => {
  const model = (await new DeepSeekBackend('test-key').getModelInfo()).find(m => m.id === id);
  if (!model) throw new Error(`${id} missing from the DeepSeek table`);
  return model;
};

type Rates = { input: number; cacheHit: number; output: number };

// USD for 1M uncached input, 1M cache-hit input and 1M output tokens, each in its own request.
const expectPerMillion = (model: ModelInfo, startedAt: number, expected: Rates) => {
  expect(getTurnsCost(model, [{ inputTokens: 1_000_000, outputTokens: 0, startedAt }])).toBeCloseTo(expected.input, 9);
  expect(
    getTurnsCost(model, [{ inputTokens: 0, cacheReadInputTokens: 1_000_000, outputTokens: 0, startedAt }])
  ).toBeCloseTo(expected.cacheHit, 9);
  expect(getTurnsCost(model, [{ inputTokens: 0, outputTokens: 1_000_000, startedAt }])).toBeCloseTo(expected.output, 9);
};

describe('DeepSeek off-peak pricing', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // The published table: https://api-docs.deepseek.com/quick_start/pricing
  it.each<[ChatModels, Rates, Rates]>([
    [
      ChatModels.DEEPSEEK_FLASH,
      { input: 0.3, cacheHit: 0.006, output: 1.2 },
      { input: 0.15, cacheHit: 0.003, output: 0.6 },
    ],
    [
      ChatModels.DEEPSEEK_V4_PRO,
      { input: 1.32, cacheHit: 0.044, output: 3.96 },
      { input: 0.66, cacheHit: 0.022, output: 1.98 },
    ],
  ])('bills %s at the published peak and off-peak rates', async (id, peak, offPeak) => {
    const model = await literal(id);
    expectPerMillion(model, MONDAY_PEAK, peak);
    expectPerMillion(model, MONDAY_OFF_PEAK, offPeak);
    expectPerMillion(model, SATURDAY_PEAK_HOURS, offPeak);
  });

  it('stamps each turn with the time its request was sent and the time its usage arrived', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: MONDAY_PEAK });
    const backend = new DeepSeekBackend('test-key');
    const create = vi.fn().mockImplementation(async () => {
      // The response lands after the window closes; the request was still sent at peak.
      vi.setSystemTime(MONDAY_PEAK + 3 * 60 * 60 * 1000);
      return {
        choices: [{ index: 0, message: { content: 'hi' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      };
    });
    (backend as unknown as { _api: unknown })._api = { chat: { completions: { create } } };

    let info: CompletionInfo | undefined;
    await backend.complete(
      ChatModels.DEEPSEEK_FLASH,
      [{ role: 'user', content: 'hi' } as IMessage],
      { stream: false },
      async (_text, completionInfo) => {
        info = completionInfo;
      }
    );

    expect(info?.turnUsage).toEqual([
      { inputTokens: 10, outputTokens: 5, startedAt: MONDAY_PEAK, finishedAt: MONDAY_PEAK + 3 * 60 * 60 * 1000 },
    ]);
  });

  it('stamps an abort-aware retry with the send time of the attempt that answered', async () => {
    const backend = new DeepSeekBackend('test-key');
    const sentAt: number[] = [];
    const create = vi.fn().mockImplementation(async () => {
      sentAt.push(Date.now());
      if (sentAt.length === 1) {
        throw Object.assign(new Error('rate limited'), { status: 429, headers: { 'retry-after-ms': '5' } });
      }
      return {
        choices: [{ index: 0, message: { content: 'hi' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      };
    });
    (backend as unknown as { _api: unknown })._api = { chat: { completions: { create } } };

    let info: CompletionInfo | undefined;
    await backend.complete(
      ChatModels.DEEPSEEK_FLASH,
      [{ role: 'user', content: 'hi' } as IMessage],
      { stream: false, retryMode: 'abort-aware', abortSignal: new AbortController().signal },
      async (_text, completionInfo) => {
        info = completionInfo;
      }
    );

    expect(create).toHaveBeenCalledTimes(2);
    const startedAt = info?.turnUsage?.[0]?.startedAt;
    expect(startedAt).toBeGreaterThan(sentAt[0]);
    expect(startedAt).toBeLessThanOrEqual(sentAt[1]);
  });

  it.each([false, true])('gives each recursive tool round its own send and usage times (stream=%s)', async stream => {
    vi.useFakeTimers({ toFake: ['Date'], now: MONDAY_PEAK });
    const backend = new DeepSeekBackend('test-key');
    const toolCall = { id: 't1', type: 'function', function: { name: 'lookup', arguments: '{}' } };
    const rounds = [
      {
        choices: [
          {
            index: 0,
            ...(stream
              ? { delta: { tool_calls: [{ index: 0, ...toolCall }] } }
              : { message: { content: '', tool_calls: [toolCall] } }),
            finish_reason: 'tool_calls',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      },
      {
        choices: [
          {
            index: 0,
            ...(stream ? { delta: { content: 'done' } } : { message: { content: 'done' } }),
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 12, completion_tokens: 6 },
      },
    ];
    let call = 0;
    // Each response's usage lands 10s after its request is sent.
    const create = vi.fn().mockImplementation(async () => {
      const round = rounds[call++];
      if (!stream) {
        vi.setSystemTime(Date.now() + 10_000);
        return round;
      }
      const chunks = async function* () {
        vi.setSystemTime(Date.now() + 10_000);
        yield round;
      };
      return new Stream(chunks as never, new AbortController());
    });
    (backend as unknown as { _api: unknown })._api = { chat: { completions: { create } } };
    const tool = {
      toolSchema: { name: 'lookup', description: 'lookup', parameters: { type: 'object' as const, properties: {} } },
      toolFn: async () => {
        vi.setSystemTime(Date.now() + 60_000);
        return 'found';
      },
    };

    const reported: CompletionInfo[] = [];
    await backend.complete(
      ChatModels.DEEPSEEK_FLASH,
      [{ role: 'user', content: 'look it up' } as IMessage],
      { stream, tools: [tool] },
      async (_text, completionInfo) => {
        if (completionInfo?.turnUsage) reported.push(completionInfo);
      }
    );

    expect(create).toHaveBeenCalledTimes(2);
    expect(reported.at(-1)?.turnUsage).toEqual([
      { inputTokens: 10, outputTokens: 5, startedAt: MONDAY_PEAK, finishedAt: MONDAY_PEAK + 10_000 },
      { inputTokens: 12, outputTokens: 6, startedAt: MONDAY_PEAK + 70_000, finishedAt: MONDAY_PEAK + 80_000 },
    ]);
  });
});
