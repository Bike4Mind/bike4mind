import type { PlatformAccounting } from '@bike4mind/services';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ModelBackend,
  type ContextTelemetry,
  type IPlatformAttempt,
  type IPlatformAttemptRegistration,
} from '@bike4mind/common';
import { createPlatformAttribution } from '../../../../b4m-core/services/src/billing/platformAccounting';
import { PlatformCompletionAccountingError } from '../../../../b4m-core/services/src/billing/platformCompletionMeter';
import { generateLLMAnalysis } from './telemetryAnalysis';

const h = vi.hoisted(() => ({
  complete: vi.fn(),
  keys: {},
  family: undefined as string | undefined,
  backend: 'anthropic',
  federated: undefined as undefined | { openai: boolean; anthropic: boolean },
}));
vi.mock('@bike4mind/database', () => ({
  Quest: {},
  apiKeyRepository: {},
  adminSettingsRepository: {},
  platformAttemptRepository: { get: async () => null },
  usageEventRepository: {},
}));
vi.mock('./config', () => ({ Config: { STAGE: 'test' } }));
vi.mock('@bike4mind/services', async () => {
  const meter = await import('../../../../b4m-core/services/src/billing/platformCompletionMeter');
  return {
    ...meter,
    apiKeyService: { getEffectiveLLMApiKeys: async () => h.keys, sharedAdminKeyProviders: () => h.federated },
  };
});
vi.mock('@bike4mind/llm-adapters', async original => {
  const actual = await original<typeof import('@bike4mind/llm-adapters')>();
  return {
    ...actual,
    getAvailableModels: async () => [
      {
        id: 'analysis-model',
        name: 'Analysis',
        type: 'text',
        backend: h.backend,
        adapterFamily: h.family,
        contextWindow: 10000,
        pricing: { 10000: { input: 1e-6, output: 2e-6 } },
      },
    ],
    getLlmByModel: () => ({ complete: h.complete }),
  };
});

const answer = { summary: 'Analysis', findings: [], recommendations: [], estimatedImpact: 'low' };
const telemetry = {
  anomalies: { anomalyScore: 50, severity: 'high', primaryAnomaly: 'slow_response' },
  model: { modelId: 'source-model', provider: 'anthropic' },
  contextWindow: { inputTokens: 10, outputTokens: 5, contextWindowLimit: 100, utilizationPercentage: 10 },
  performance: { totalResponseTimeMs: 1000 },
  costs: { totalCostUsd: 0.01 },
  tools: [],
  subagents: [],
} as unknown as ContextTelemetry;
const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } as never;
function harness() {
  const attempts = new Map<string, IPlatformAttempt>();
  const facts: unknown[] = [];
  const accounting = {
    diagnostics: vi.fn(async () => ({
      attempts: [...attempts.values()].filter(a => a.state !== 'recorded'),
      total: attempts.size,
      byState: {},
    })),
    register: vi.fn(async (input: IPlatformAttemptRegistration) => {
      if (attempts.has(input.providerCallId)) return attempts.get(input.providerCallId)!;
      const attempt = {
        ...input,
        state: 'registered',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as IPlatformAttempt;
      attempts.set(input.providerCallId, attempt);
      return attempt;
    }),
    claimDispatch: vi.fn(async (id: string, dispatchedAt: Date) => {
      const attempt = attempts.get(id)!;
      if (attempt.state !== 'registered') return false;
      attempt.state = 'dispatched';
      attempt.dispatchedAt = dispatchedAt;
      return true;
    }),
    settle: vi.fn(async (id: string, fact: unknown) => {
      facts.push(fact);
      attempts.get(id)!.state = 'recorded';
    }),
    unresolved: vi.fn(async (id: string) => {
      attempts.get(id)!.state = 'unresolved';
    }),
  };
  const context = {
    accounting: accounting as unknown as PlatformAccounting,
    attribution: createPlatformAttribution(
      { environment: 'test', operation: 'telemetry_analysis' },
      { logicalJobId: 'job', executionId: 'execution' }
    ),
    deadlineAt: Date.now() + 120000,
  };
  const run = () =>
    generateLLMAnalysis(
      telemetry,
      { modelId: 'analysis-model', temperature: 0.3, maxTokens: 2000, timeoutMs: 100 },
      logger,
      undefined,
      undefined,
      context
    );
  return { accounting, attempts, facts, context, run };
}
beforeEach(() => {
  h.keys = {};
  h.family = undefined;
  h.backend = 'anthropic';
  h.federated = undefined;
  h.complete
    .mockReset()
    .mockImplementation(async (_model, _messages, _options, callback) =>
      callback([JSON.stringify(answer)], { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 20 })
    );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('telemetry analysis platform accounting', () => {
  it('records actual usage once without charging customer credits', async () => {
    const x = harness();
    expect(await x.run()).toEqual(answer);
    expect(x.facts).toEqual([
      expect.objectContaining({
        source: 'system',
        feature: 'operations',
        creditsCharged: 0,
        provider: ModelBackend.Anthropic,
        model: 'analysis-model',
        providerInputTokens: 100,
        providerOutputTokens: 10,
        attribution: expect.objectContaining({ operation: 'telemetry_analysis' }),
      }),
    ]);
    expect(h.complete.mock.calls[0][2]).toEqual(
      expect.objectContaining({
        retryMode: 'single-attempt',
        executeTools: false,
        stream: false,
        abortSignal: expect.any(AbortSignal),
      })
    );
  });
  it('refuses paid redispatch after settlement', async () => {
    const x = harness();
    await x.run();
    await expect(x.run()).rejects.toMatchObject({ reason: 'admission_refused' });
    expect(h.complete).toHaveBeenCalledTimes(1);
    expect(x.facts).toHaveLength(1);
  });
  it.each([{}, { inputTokens: 4 }, { inputTokens: NaN, outputTokens: 2 }])(
    'persists unresolved receipt for unusable usage %j',
    async usage => {
      h.complete.mockImplementation(async (_m, _s, _o, cb) => cb([JSON.stringify(answer)], usage));
      const x = harness();
      await expect(x.run()).rejects.toBeInstanceOf(PlatformCompletionAccountingError);
      expect(x.accounting.unresolved).toHaveBeenCalledOnce();
      expect(x.facts).toEqual([]);
      await expect(x.run()).rejects.toMatchObject({ reason: 'admission_refused' });
      expect(h.complete).toHaveBeenCalledOnce();
    }
  );
  it('does not turn delayed successful settlement into another provider call', async () => {
    vi.useFakeTimers();
    const x = harness();
    x.accounting.settle.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 500));
    });
    const result = x.run();
    await vi.advanceTimersByTimeAsync(501);
    expect(await result).toEqual(answer);
    expect(h.complete).toHaveBeenCalledOnce();
    expect(x.accounting.settle).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('joins provider cleanup before reporting timeout and keeps observed usage', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    h.complete.mockImplementation(async (_m, _s, options, callback) => {
      await callback([], { inputTokens: 5, outputTokens: 0 });
      await new Promise<void>(resolve =>
        options.abortSignal.addEventListener('abort', () => {
          release = resolve;
        })
      );
    });
    const x = harness();
    let finished = false;
    const result = x.run().finally(() => {
      finished = true;
    });
    const reject = expect(result).rejects.toThrow('deadline');
    await vi.advanceTimersByTimeAsync(101);
    expect(finished).toBe(false);
    expect(x.accounting.settle).not.toHaveBeenCalled();
    release();
    await reject;
    expect(x.facts).toEqual([
      expect.objectContaining({ status: 'timeout', providerInputTokens: 5, providerOutputTokens: 0 }),
    ]);
  });
  it('propagates settlement failure and never buys a replacement answer', async () => {
    const x = harness();
    x.accounting.settle.mockRejectedValue(new Error('store unavailable'));
    await expect(x.run()).rejects.toMatchObject({ reason: 'settlement_failed' });
    expect(h.complete).toHaveBeenCalledOnce();
  });
  it('propagates failure to persist an unresolved receipt', async () => {
    h.complete.mockImplementation(async () => undefined);
    const x = harness();
    x.accounting.unresolved.mockRejectedValue(new Error('store unavailable'));
    await expect(x.run()).rejects.toMatchObject({ reason: 'unresolved_persistence_failed' });
  });
  it('settles usage before reporting invalid JSON', async () => {
    h.complete.mockImplementation(async (_m, _s, _o, cb) => cb(['invalid'], { inputTokens: 1, outputTokens: 2 }));
    const x = harness();
    await expect(x.run()).rejects.toThrow();
    expect(x.facts).toHaveLength(1);
    expect(h.complete).toHaveBeenCalledOnce();
  });
  it('settles measured usage on provider error before surfacing the error', async () => {
    const error = new Error('provider refused');
    h.complete.mockImplementation(async (_m, _s, _o, cb) => {
      await cb([], { inputTokens: 1, outputTokens: 0 });
      throw error;
    });
    const x = harness();
    await expect(x.run()).rejects.toBe(error);
    expect(x.facts).toEqual([expect.objectContaining({ status: 'error' })]);
  });
  it.each(['gemini', 'bedrock'])('refuses unsupported %s before journal claim', async backend => {
    h.backend = backend;
    const x = harness();
    await expect(x.run()).rejects.toThrow('single-attempt');
    expect(x.accounting.register).not.toHaveBeenCalled();
    expect(h.complete).not.toHaveBeenCalled();
  });
  it('refuses shared federated credentials before dispatch', async () => {
    vi.stubEnv('B4M_PROVIDER_AUTH', 'federated');
    h.keys = { anthropic: 'test-key' };
    h.federated = { openai: false, anthropic: true };
    const x = harness();
    await expect(x.run()).rejects.toThrow('single-attempt');
    expect(x.accounting.claimDispatch).not.toHaveBeenCalled();
    expect(h.complete).not.toHaveBeenCalled();
  });
  it('fails closed when the accounting identity is missing', async () => {
    await expect(
      generateLLMAnalysis(
        telemetry,
        { modelId: 'analysis-model', temperature: 0, maxTokens: 100, timeoutMs: 100 },
        logger
      )
    ).rejects.toMatchObject({ reason: 'missing_context' });
    expect(h.complete).not.toHaveBeenCalled();
  });
});
