import { ChatModels, getTurnsCost, type IMessage, type ModelInfo } from '@bike4mind/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

  it('stamps each turn with the time its request was sent', async () => {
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

    expect(info?.turnUsage).toEqual([{ inputTokens: 10, outputTokens: 5, startedAt: MONDAY_PEAK }]);
  });
});
