import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CompletionInfo, TurnUsage } from '@bike4mind/common';
import type { ICompletionOptions } from '@bike4mind/llm-adapters';

const h = vi.hoisted(() => ({
  first: { inputTokens: 70, outputTokens: 10, cacheReadInputTokens: 30, cacheCreationInputTokens: 20 } as TurnUsage,
  terminalExtension: false,
  error: new Error('later request failed'),
}));
const model = {
  id: 'claude-haiku-4-5',
  type: 'text',
  backend: 'anthropic',
  contextWindow: 200000,
  max_tokens: 8192,
  pricing: { 200000: { input: 1e-6, output: 2e-6, cache_read: 0.1e-6, cache_write: 1.25e-6 } },
};
vi.mock('./llm/llmUsageSettledLog', () => ({ logLlmUsageSettled: vi.fn() }));
vi.mock('./llm/modelAdmission', async original => ({
  ...(await original<typeof import('./llm/modelAdmission')>()),
  loadFreeTierAllowedModels: async () => undefined,
}));
vi.mock('./apiKeyService', () => ({ getEffectiveLLMApiKeys: vi.fn().mockResolvedValue({}) }));
vi.mock('@bike4mind/llm-adapters', async original => ({
  ...(await original<typeof import('@bike4mind/llm-adapters')>()),
  getAvailableModels: vi.fn(async () => [model]),
  getLlmByModel: () => ({
    async complete(
      model: string,
      messages: unknown[],
      options: ICompletionOptions,
      callback: (text: string[], info?: CompletionInfo) => Promise<void>
    ) {
      if (!options._internal?.accumTurnUsage?.length) {
        await this.complete(
          model,
          messages,
          { ...options, _internal: { ...options._internal, accumTurnUsage: [{ ...h.first }] } },
          callback
        );
        return;
      }
      if (h.terminalExtension) {
        await callback([], {
          inputTokens: 100,
          outputTokens: 15,
          cacheReadInputTokens: 40,
          cacheCreationInputTokens: 30,
          turnUsage: [
            { ...h.first },
            { inputTokens: 30, outputTokens: 5, cacheReadInputTokens: 10, cacheCreationInputTokens: 10 },
          ],
        });
      }
      throw h.error;
    },
  }),
}));
vi.mock('@bike4mind/utils', async original => ({
  ...(await original<typeof import('@bike4mind/utils')>()),
  getSettingsMap: vi.fn().mockResolvedValue({}),
  getSettingsValue: vi.fn(() => false),
  getSettingsByNames: vi.fn(),
}));
import { executeCompletion, type CompletionParams } from './cliCompletions';

beforeEach(() => {
  h.first = { inputTokens: 70, outputTokens: 10, cacheReadInputTokens: 30, cacheCreationInputTokens: 20 };
  h.terminalExtension = false;
});
async function failedUsage() {
  const record = vi.fn().mockResolvedValue(undefined);
  const db = {
    adminSettings: { findOne: vi.fn().mockResolvedValue(null) },
    apiKeys: {},
    creditTransactions: {},
    users: { findById: vi.fn().mockResolvedValue({ id: 'user1', currentCredits: 1000000 }) },
    spendFreezes: { findActiveForSubject: vi.fn().mockResolvedValue(null) },
    usageEvents: { record },
  } as unknown as CompletionParams['db'];
  await expect(
    executeCompletion({
      userId: 'user1',
      model: model.id,
      messages: [{ role: 'user', content: 'hi' }],
      options: { stream: false, cacheTtl: '1h' },
      db,
      onChunk: vi.fn().mockResolvedValue(undefined),
      alwaysRecordUsage: true,
      serverTools: [
        {
          toolSchema: { name: 'lookup', description: 'lookup', parameters: { type: 'object', properties: {} } },
          toolFn: async () => 'ok',
        },
      ],
    })
  ).rejects.toBe(h.error);
  return record;
}
describe('completed error-turn cache TTL pricing', () => {
  it('prices unsplit completed writes at the same requested one-hour rate as normal callbacks', async () => {
    const record = await failedUsage();
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][0]).toMatchObject({
      cacheWriteTokens: 20,
      costUsd: expect.closeTo(0.000133, 12),
      creditsCharged: 0,
      status: 'error',
    });
    expect(h.first.cacheWrite1hInputTokens).toBeUndefined();
  });
  it('accepts a normalized terminal extension of the same completed prefix', async () => {
    h.terminalExtension = true;
    const record = await failedUsage();
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][0]).toMatchObject({
      inputTokens: 100,
      outputTokens: 15,
      cachedInputTokens: 40,
      cacheWriteTokens: 30,
      costUsd: expect.closeTo(0.000194, 12),
      creditsCharged: 0,
    });
  });
  it.each([
    [0, 0.000118],
    [5, 0.00012175],
    [20, 0.000133],
  ])('preserves an explicit one-hour split of %s', async (split, expected) => {
    h.first.cacheWrite1hInputTokens = split;
    const record = await failedUsage();
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][0].costUsd).toBeCloseTo(expected, 12);
    expect(h.first.cacheWrite1hInputTokens).toBe(split);
  });
  it.each([-1, Number.NaN, 21])('rejects invalid raw split %s before TTL normalization', async split => {
    h.first.cacheWrite1hInputTokens = split;
    const record = await failedUsage();
    expect(record).not.toHaveBeenCalled();
  });
});
