import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { SafetyRefusalError, LlmTimeoutError } from '@bike4mind/llm-adapters';
import type {
  IChatHistoryItemDocument,
  IPlatformAttempt,
  IPlatformAttemptRegistration,
  IPlatformUsageEventInput,
  PlatformUnresolvedReason,
} from '@bike4mind/common';
import { PlatformAttemptRepository } from '../../../../packages/database/src/models/billing/PlatformAttemptModel';
import { resolveImagePrompt } from './resolveImagePrompt';
import {
  assertImagePromptAdmission,
  createImagePromptAccounting,
  IMAGE_PROMPT_CALL_KEY,
} from './imagePromptAccounting';

const h = vi.hoisted(() => ({
  complete: vi.fn(),
  attempts: new Map<string, IPlatformAttempt>(),
  facts: new Map<string, IPlatformUsageEventInput>(),
  keys: { openai: 'test-platform-key', anthropic: 'test-platform-anthropic-key' },
  federated: undefined as undefined | { openai: boolean; anthropic: boolean },
  backend: 'openai',
  family: undefined as string | undefined,
  modes: {} as Record<string, unknown>,
  userKeys: new Set<string>(),
  model: 'resolver-model',
  stageFails: false,
  writeFails: false,
  unresolvedFails: false,
  lookupFails: false,
  recoveryFails: false,
  settleDelay: 0,
  getCalls: 0,
  recoveryCalls: 0,
  factory: vi.fn(),
}));
vi.mock('@bike4mind/database', () => ({
  apiKeyRepository: {},
  adminSettingsRepository: {},
  platformAttemptRepository: {
    get: async (id: string) => {
      h.getCalls++;
      if (h.lookupFails) throw new Error('lookup failed');
      return h.attempts.get(id) ?? null;
    },
    register: async (input: IPlatformAttemptRegistration) => {
      const old = h.attempts.get(input.providerCallId);
      if (old) {
        const oldPayload = { ...input, model: old.model, leaseExpiresAt: old.leaseExpiresAt };
        if (JSON.stringify(oldPayload) !== JSON.stringify(input)) throw new Error('conflicting registration');
        return old;
      }
      const attempt = {
        ...input,
        state: 'registered',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as IPlatformAttempt;
      h.attempts.set(input.providerCallId, attempt);
      return attempt;
    },
    claimDispatch: async (id: string, dispatchedAt: Date) => {
      const attempt = h.attempts.get(id)!;
      if (attempt.state !== 'registered') return false;
      attempt.state = 'dispatched';
      attempt.dispatchedAt = dispatchedAt;
      return true;
    },
    stageUsage: async (id: string, usage: IPlatformUsageEventInput) => {
      if (h.stageFails) throw new Error('stage failed');
      const attempt = h.attempts.get(id)!;
      attempt.usage = usage;
      attempt.state = 'usage_known';
      return attempt;
    },
    markRecorded: async (id: string) => {
      h.attempts.get(id)!.state = 'recorded';
    },
    markUnresolved: async (id: string, reason: PlatformUnresolvedReason) => {
      if (h.unresolvedFails) throw new Error('unresolved failed');
      const attempt = h.attempts.get(id)!;
      attempt.state = 'unresolved';
      attempt.unresolvedReason = reason;
    },
    recoverable: async ({ executionId, now }: { executionId: string; now: Date }) => {
      h.recoveryCalls++;
      if (h.recoveryFails) throw new Error('recovery failed');
      return {
        attempts: [...h.attempts.values()].filter(
          a =>
            a.attribution.executionId === executionId &&
            (a.state === 'usage_known' ||
              (a.state !== 'recorded' && a.state !== 'unresolved' && a.leaseExpiresAt <= now))
        ),
      };
    },
    diagnostics: async ({ executionId }: { executionId: string }) => {
      const attempts = [...h.attempts.values()].filter(
        a => a.attribution.executionId === executionId && a.state !== 'recorded'
      );
      const byState = { registered: 0, dispatched: 0, usage_known: 0, unresolved: 0 };
      for (const a of attempts) byState[a.state as keyof typeof byState]++;
      return { attempts, total: attempts.length, byState };
    },
  },
  usageEventRepository: {
    findPlatformCall: async (id: string) => h.facts.get(id) ?? null,
    recordPlatform: async (fact: IPlatformUsageEventInput) => {
      if (h.writeFails) throw new Error('write failed');
      if (h.settleDelay) await new Promise(resolve => setTimeout(resolve, h.settleDelay));
      h.facts.set(fact.providerCallId, fact);
      return fact;
    },
  },
}));
vi.mock('@bike4mind/utils', async original => ({
  ...(await original<typeof import('@bike4mind/utils')>()),
  getSettingsByNames: async () => h.modes,
}));
vi.mock('@bike4mind/services', async () => ({
  ...(await import('../../../../b4m-core/services/src/billing/platformAccounting')),
  ...(await import('../../../../b4m-core/services/src/billing/platformCompletionMeter')),
  ...(await import('../../../../b4m-core/services/src/billing/auditedProviderRoute')),
  apiKeyService: {
    getEffectiveLLMApiKeys: async () => h.keys,
    sharedAdminKeyProviders: () => h.federated,
    userKeyProviders: () => h.userKeys,
  },
}));
vi.mock('@bike4mind/server-utils/services/operationsModelService', () => ({
  OperationsModelService: {
    getOperationsModel: async () => ({
      modelInfo: {
        id: h.model,
        backend: h.backend,
        adapterFamily: h.family,
        contextWindow: 10000,
        pricing: { 10000: { input: 1e-6, output: 2e-6 } },
      },
    }),
  },
}));
vi.mock('@bike4mind/llm-adapters', async original => ({
  ...(await original<typeof import('@bike4mind/llm-adapters')>()),
  getLlmByModel: (...args: unknown[]) => {
    h.factory(...args);
    return { complete: h.complete };
  },
}));
const answer = { intent: 'continuation', rewrittenPrompt: 'A darker blue boat.' };
const fallback = { intent: 'continuation', rewrittenPrompt: 'make it darker' };
const history = [{ id: 'turn', prompt: 'a blue boat', reply: 'Done' }] as IChatHistoryItemDocument[];
const loggerCalls = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
const logger = loggerCalls as never;
const run = (id = 'intent') =>
  resolveImagePrompt({
    originalPrompt: 'make it darker',
    recentMessages: history,
    logger,
    endUserId: 'actor',
    execution: { id, stage: 'test' },
  });
beforeEach(() => {
  loggerCalls.warn.mockClear();
  loggerCalls.error.mockClear();
  loggerCalls.log.mockClear();
  h.attempts.clear();
  h.facts.clear();
  h.federated = undefined;
  h.backend = 'openai';
  h.family = undefined;
  h.modes = {};
  h.userKeys = new Set();
  h.model = 'resolver-model';
  h.stageFails = h.writeFails = h.unresolvedFails = h.lookupFails = h.recoveryFails = false;
  h.settleDelay = 0;
  h.getCalls = 0;
  h.recoveryCalls = 0;
  h.factory.mockClear();
  h.complete
    .mockReset()
    .mockImplementation(async (_m, _s, _o, cb) =>
      cb([JSON.stringify(answer)], { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 10 })
    );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('image prompt durable platform metering', () => {
  it('records executed usage with frozen rates and zero customer credits', async () => {
    expect(await run()).toEqual(answer);
    expect([...h.facts.values()]).toEqual([
      expect.objectContaining({
        attribution: expect.objectContaining({ operation: 'image_prompt_resolution' }),
        provider: 'openai',
        model: 'resolver-model',
        source: 'system',
        feature: 'operations',
        creditsCharged: 0,
        providerInputTokens: 100,
        providerOutputTokens: 20,
      }),
    ]);
    expect([...h.facts.values()][0]).not.toHaveProperty('ownerId');
    expect(h.complete.mock.calls[0][2]).toMatchObject({
      retryMode: 'single-attempt',
      executeTools: false,
      stream: false,
      abortSignal: expect.any(AbortSignal),
    });
    expect(h.factory.mock.calls[0][1].endUserId).toBe('actor');
  });
  it('records the supported direct Anthropic transport without using customer keys', async () => {
    h.backend = 'anthropic';
    h.family = 'anthropic-messages';
    expect(await run()).toEqual(answer);
    expect([...h.facts.values()][0]).toMatchObject({ provider: 'anthropic', creditsCharged: 0 });
    expect(h.factory.mock.calls[0][0]).toMatchObject({ anthropic: 'test-platform-anthropic-key' });
  });

  it('admits a fresh intent by point lookups alone, with no recovery scan', async () => {
    expect(await run()).toEqual(answer);
    expect(h.getCalls).toBe(2);
    expect(h.recoveryCalls).toBe(0);
  });

  it('keeps different explicit HTTP intents distinct', async () => {
    await run('first');
    await run('second');
    expect(h.complete).toHaveBeenCalledTimes(2);
    expect(h.facts.size).toBe(2);
  });
  it('refuses a recorded replay even after model and lease change', async () => {
    await run();
    vi.useFakeTimers();
    vi.advanceTimersByTime(30000);
    h.model = 'different-model';
    expect(await run()).toEqual(fallback);
    expect(h.complete).toHaveBeenCalledTimes(1);
    expect(h.facts.size).toBe(1);
  });
  it('uses the real registration contract to refuse a changed recorded replay', async () => {
    await run();
    const stored = [...h.attempts.values()][0];
    const repo = new PlatformAttemptRepository({ findOne: () => ({ lean: async () => stored }) } as never);
    await expect(
      repo.register({
        providerCallId: stored.providerCallId,
        attribution: stored.attribution,
        provider: stored.provider,
        model: 'new-model',
        leaseExpiresAt: new Date(stored.leaseExpiresAt.getTime() + 1000),
      })
    ).rejects.toThrow('Conflicting platform');
    await expect(
      assertImagePromptAdmission(createImagePromptAccounting({ id: 'intent', stage: 'test' }))
    ).rejects.toMatchObject({ reason: 'admission_refused' });
  });
  it('preserves registered no-send replay without attempting a different lease', async () => {
    await run();
    const prior = [...h.attempts.values()][0];
    prior.state = 'registered';
    prior.usage = undefined;
    h.facts.clear();
    h.complete.mockClear();
    expect(await run()).toEqual(fallback);
    expect(h.complete).not.toHaveBeenCalled();
  });
  it.each(['dispatched', 'usage_known'] as const)('blocks pending %s recovery before dispatch', async state => {
    await run();
    const prior = [...h.attempts.values()][0];
    prior.state = state;
    prior.usage = undefined;
    h.complete.mockClear();
    await expect(run()).rejects.toMatchObject({ reason: 'recovery_pending' });
    expect(h.complete).not.toHaveBeenCalled();
  });
  it.each([{}, { inputTokens: 3 }])('persists unknown usage before allowing fallback %j', async usage => {
    h.complete.mockImplementation(async (_m, _s, _o, cb) => cb([JSON.stringify(answer)], usage));
    expect(await run()).toEqual(fallback);
    expect(h.facts.size).toBe(0);
    expect([...h.attempts.values()][0].state).toBe('unresolved');
  });
  it.each([
    { inputTokens: NaN, outputTokens: 1 },
    { inputTokens: -1, outputTokens: 2 },
  ])('propagates invalid measured usage %j', async usage => {
    h.complete.mockImplementation(async (_m, _s, _o, cb) => cb([JSON.stringify(answer)], usage));
    await expect(run()).rejects.toMatchObject({ reason: 'invalid_provider_usage' });
    expect(h.facts.size).toBe(0);
    expect([...h.attempts.values()][0].state).toBe('unresolved');
  });
  it('does not fall back before an unresolved receipt is durable', async () => {
    h.unresolvedFails = true;
    h.complete.mockResolvedValue(undefined);
    await expect(run()).rejects.toMatchObject({ reason: 'unresolved_persistence_failed' });
  });
  it.each(['stageFails', 'writeFails'] as const)('propagates %s without replacement inference', async field => {
    h[field] = true;
    await expect(run()).rejects.toMatchObject({ reason: 'settlement_failed' });
    expect(h.complete).toHaveBeenCalledTimes(1);
  });
  it.each(['lookupFails', 'recoveryFails'] as const)('refuses dispatch when %s', async field => {
    if (field === 'recoveryFails') {
      await run();
      const prior = [...h.attempts.values()][0];
      prior.state = 'usage_known';
      h.complete.mockClear();
    }
    h[field] = true;
    await expect(run()).rejects.toMatchObject({
      reason: field === 'lookupFails' ? 'admission_failed' : 'recovery_failed',
    });
    expect(h.complete).not.toHaveBeenCalled();
  });
  it('recovers a staged usage write without buying another provider call', async () => {
    h.writeFails = true;
    await expect(run()).rejects.toMatchObject({ reason: 'settlement_failed' });
    h.writeFails = false;
    expect(await run()).toEqual(fallback);
    expect(h.complete).toHaveBeenCalledTimes(1);
    expect(h.facts.size).toBe(1);
    expect([...h.attempts.values()][0].state).toBe('recorded');
  });
  it.each(['refusal', 'timeout'])(
    'settles known typed %s usage without a callback or a replacement call',
    async kind => {
      const usage = { inputTokens: 12, outputTokens: 3, cacheReadInputTokens: 2, cacheCreationInputTokens: 0 };
      const error =
        kind === 'refusal'
          ? new SafetyRefusalError('resolver-model', usage)
          : new LlmTimeoutError('request', 5000, 'provider deadline', { usage });
      h.complete.mockRejectedValue(error);
      expect(await run()).toEqual(fallback);
      expect(h.complete).toHaveBeenCalledTimes(1);
      expect([...h.facts.values()]).toEqual([
        expect.objectContaining({ providerInputTokens: 12, providerOutputTokens: 3, status: 'error' }),
      ]);
    }
  );
  it('replaces partial callback usage with a later authoritative typed-error snapshot', async () => {
    h.complete.mockImplementation(async (_m, _s, _o, callback) => {
      await callback([], { inputTokens: 5, outputTokens: 0, turnUsage: [{ inputTokens: 5, outputTokens: 0 }] });
      throw new SafetyRefusalError('resolver-model', {
        inputTokens: 10,
        outputTokens: 3,
        cacheReadInputTokens: 2,
        cacheCreationInputTokens: 0,
      });
    });
    expect(await run()).toEqual(fallback);
    expect([...h.facts.values()][0]).toMatchObject({ providerInputTokens: 10, providerOutputTokens: 3 });
    expect(h.complete).toHaveBeenCalledTimes(1);
  });
  it('uses the latest cumulative callback snapshot without double counting frames', async () => {
    h.complete.mockImplementation(async (_m, _s, _o, callback) => {
      await callback([], { inputTokens: 5, outputTokens: 0, turnUsage: [{ inputTokens: 5, outputTokens: 0 }] });
      await callback([JSON.stringify(answer)], {
        inputTokens: 10,
        outputTokens: 3,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      });
    });
    expect(await run()).toEqual(answer);
    expect([...h.facts.values()][0]).toMatchObject({ providerInputTokens: 10, providerOutputTokens: 3 });
    expect(h.facts.size).toBe(1);
  });
  it('does not discard evidence of multiple provider attempts after a terminal aggregate', async () => {
    h.complete.mockImplementation(async (_m, _s, _o, callback) => {
      await callback([], {
        inputTokens: 5,
        outputTokens: 0,
        turnUsage: [
          { inputTokens: 3, outputTokens: 0 },
          { inputTokens: 2, outputTokens: 0 },
        ],
      });
      throw new SafetyRefusalError('resolver-model', {
        inputTokens: 10,
        outputTokens: 3,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      });
    });
    await expect(run()).rejects.toMatchObject({ reason: 'invalid_provider_usage' });
    expect(h.facts.size).toBe(0);
    expect([...h.attempts.values()][0].state).toBe('unresolved');
  });

  it('uses a later flat cache update instead of a stale per-turn cache snapshot', async () => {
    h.complete.mockImplementation(async (_m, _s, _o, callback) => {
      await callback([], {
        inputTokens: 10,
        outputTokens: 3,
        cacheReadInputTokens: 0,
        turnUsage: [{ inputTokens: 10, outputTokens: 3, cacheReadInputTokens: 0 }],
      });
      await callback([JSON.stringify(answer)], { inputTokens: 10, outputTokens: 3, cacheReadInputTokens: 2 });
    });
    expect(await run()).toEqual(answer);
    expect([...h.facts.values()][0]).toMatchObject({ cachedInputTokens: 2 });
  });
  it('does not substitute an earlier output zero for unknown terminal timeout output', async () => {
    h.complete.mockImplementation(async (_m, _s, _o, callback) => {
      await callback([], { inputTokens: 5, outputTokens: 0 });
      throw new LlmTimeoutError('request', 5000, 'timed out', {
        usage: { inputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
      });
    });
    expect(await run()).toEqual(fallback);
    expect(h.facts.size).toBe(0);
    expect([...h.attempts.values()][0].state).toBe('unresolved');
  });

  it.each([undefined, 0])(
    'does not retain prior cache counts when terminal cache fields are %s',
    async terminalCache => {
      h.complete.mockImplementation(async (_m, _s, _o, callback) => {
        await callback([], {
          inputTokens: 1000,
          outputTokens: 0,
          cacheReadInputTokens: 800,
          cacheCreationInputTokens: 100,
          cacheWrite1hInputTokens: 100,
        });
        const error = new LlmTimeoutError('request', 5000, 'provider timeout');
        Object.defineProperty(error, 'usage', {
          value: {
            inputTokens: 1000,
            outputTokens: 3,
            ...(terminalCache === undefined
              ? {}
              : {
                  cacheReadInputTokens: terminalCache,
                  cacheCreationInputTokens: terminalCache,
                  cacheWrite1hInputTokens: terminalCache,
                }),
          },
        });
        throw error;
      });
      expect(await run()).toEqual(fallback);
      expect([...h.facts.values()][0]).toMatchObject({
        providerInputTokens: 1000,
        providerOutputTokens: 3,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
      });
      expect(h.complete).toHaveBeenCalledTimes(1);
    }
  );

  it('ignores callback data arriving after the provider promise completes', async () => {
    let late: ((texts: string[], usage: object) => Promise<void>) | undefined;
    h.complete.mockImplementation(async (_m, _s, _o, callback) => {
      late = callback;
      await callback([JSON.stringify(answer)], {
        inputTokens: 10,
        outputTokens: 3,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      });
    });
    expect(await run()).toEqual(answer);
    await late!(['garbage'], { inputTokens: 999, outputTokens: 999 });
    expect([...h.facts.values()][0]).toMatchObject({ providerInputTokens: 10, providerOutputTokens: 3 });
  });

  it('persists an unresolved refusal with no known usage', async () => {
    h.complete.mockRejectedValue(new SafetyRefusalError('resolver-model'));
    expect(await run()).toEqual(fallback);
    expect(h.facts.size).toBe(0);
    expect([...h.attempts.values()][0].state).toBe('unresolved');
  });
  it('snapshots readonly per-attempt usage on a typed error', async () => {
    const turn = { inputTokens: 8, outputTokens: 2, cacheReadInputTokens: 1 };
    h.complete.mockRejectedValue(
      new SafetyRefusalError('resolver-model', {
        inputTokens: 8,
        outputTokens: 2,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        turnUsage: Object.freeze([Object.freeze(turn)]),
      })
    );
    expect(await run()).toEqual(fallback);
    expect([...h.facts.values()][0]).toMatchObject({ providerInputTokens: 8, providerOutputTokens: 2 });
  });

  it('settles malformed output before using continuation fallback', async () => {
    h.complete.mockImplementation(async (_m, _s, _o, cb) => cb(['not JSON'], { inputTokens: 10, outputTokens: 2 }));
    expect(await run()).toEqual(fallback);
    expect(h.facts.size).toBe(1);
  });
  it('settles reported usage before provider-error fallback', async () => {
    h.complete.mockImplementation(async (_m, _s, _o, cb) => {
      await cb([], { inputTokens: 10, outputTokens: 2 });
      throw new Error('provider failed');
    });
    expect(await run()).toEqual(fallback);
    expect([...h.facts.values()][0].status).toBe('error');
  });
  it('joins cancellation and persists unresolved usage at the five-second provider deadline', async () => {
    vi.useFakeTimers();
    let cleaned = false;
    h.complete.mockImplementation(
      (_m, _s, opts) =>
        new Promise((_, reject) =>
          opts.abortSignal.addEventListener('abort', async () => {
            await new Promise(r => setTimeout(r, 20));
            cleaned = true;
            reject(opts.abortSignal.reason);
          })
        )
    );
    let finished = false;
    const result = run().then(x => {
      finished = true;
      return x;
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(20);
    expect(await result).toEqual(fallback);
    expect(cleaned).toBe(true);
    const [attempt] = [...h.attempts.values()];
    expect(attempt.state).toBe('unresolved');
    expect(loggerCalls.warn).toHaveBeenCalledWith(expect.stringContaining('without settled usage'), {
      reason: 'provider_usage_unresolved',
      providerCallId: attempt.providerCallId,
    });
    expect(loggerCalls.error).not.toHaveBeenCalled();
  });
  it('does not include slow successful settlement in the provider timeout', async () => {
    vi.useFakeTimers();
    h.settleDelay = 6000;
    const result = run();
    await vi.advanceTimersByTimeAsync(6000);
    expect(await result).toEqual(answer);
    expect(h.complete).toHaveBeenCalledTimes(1);
    expect(h.facts.size).toBe(1);
  });
  it.each(['gemini', 'bedrock'])('does not send an unsupported %s transport', async backend => {
    h.backend = backend;
    expect(await run()).toEqual(fallback);
    expect(loggerCalls.warn).toHaveBeenCalledWith(
      expect.stringContaining('does not support durable single-attempt'),
      expect.objectContaining({ backend })
    );
    expect(h.factory).not.toHaveBeenCalled();
    expect(h.attempts.size).toBe(0);
  });
  it('preserves shared-key federation provenance and refuses before registration', async () => {
    vi.stubEnv('B4M_PROVIDER_AUTH', 'federated');
    h.modes = { openaiCredentialMode: 'federated' };
    h.federated = { openai: true, anthropic: false };
    expect(await run()).toEqual(fallback);
    expect(h.factory).not.toHaveBeenCalled();
    expect(h.attempts.size).toBe(0);
  });
  it('rejects unsupported adapter families before dispatch', async () => {
    h.family = 'openai-compatible';
    expect(await run()).toEqual(fallback);
    expect(h.complete).not.toHaveBeenCalled();
  });
  it('keeps first-turn skips free of provider and journal work', async () => {
    h.lookupFails = true;
    h.recoveryFails = true;
    expect(
      await resolveImagePrompt({
        originalPrompt: 'boat',
        recentMessages: [],
        logger,
        execution: { id: 'first', stage: 'test' },
      })
    ).toEqual({ intent: 'fresh', rewrittenPrompt: 'boat' });
    expect(h.complete).not.toHaveBeenCalled();
    expect(h.attempts.size).toBe(0);
  });
  it('keeps a static shared admin key metered instead of treating provenance as federation', async () => {
    vi.stubEnv('B4M_PROVIDER_AUTH', 'static');
    h.federated = { openai: true, anthropic: false };
    expect(await run()).toEqual(answer);
    expect(h.complete).toHaveBeenCalledTimes(1);
    expect(h.facts.size).toBe(1);
  });
  it.each(['dev', 'staging', 'production', 'test', 'personal-stage'])('maps actual deployment stage %s', stage => {
    const expected =
      stage === 'dev' || stage === 'staging'
        ? 'staging'
        : stage === 'production'
          ? 'production'
          : stage === 'test'
            ? 'test'
            : 'development';
    expect(createImagePromptAccounting({ id: 'stage-check', stage }).attribution.environment).toBe(expected);
  });

  it('keeps a static credential mode active even when federation capability is deployed', async () => {
    vi.stubEnv('B4M_PROVIDER_AUTH', 'federated');
    h.modes = { openaiCredentialMode: 'static' };
    h.federated = { openai: true, anthropic: false };
    expect(await run()).toEqual(answer);
    expect(h.complete).toHaveBeenCalledTimes(1);
    expect(h.facts.size).toBe(1);
  });
  it('uses the planned static fallback when federation is requested without deployment capability', async () => {
    vi.stubEnv('B4M_PROVIDER_AUTH', undefined);
    h.modes = { openaiCredentialMode: 'federated' };
    h.federated = { openai: true, anthropic: false };
    expect(await run()).toEqual(answer);
    expect(h.complete).toHaveBeenCalledTimes(1);
    expect(h.facts.size).toBe(1);
  });
  it('preserves user-key provenance without federating that credential', async () => {
    vi.stubEnv('B4M_PROVIDER_AUTH', 'federated');
    h.modes = { openaiCredentialMode: 'federated' };
    h.federated = { openai: true, anthropic: false };
    h.userKeys = new Set(['openai']);
    expect(await run()).toEqual(answer);
    expect(h.complete).toHaveBeenCalledTimes(1);
    expect(h.facts.size).toBe(1);
  });

  it('requires a server-owned execution identity before using a provider', async () => {
    await expect(
      resolveImagePrompt({
        originalPrompt: 'boat',
        recentMessages: history,
        logger,
        execution: { id: '', stage: 'test' },
      })
    ).rejects.toMatchObject({ reason: 'missing_execution_identity' });
  });
  it('separates intent and deployment identities', () => {
    const x = createImagePromptAccounting({ id: 'request', stage: 'test' });
    expect(x.attribution.operation).toBe('image_prompt_resolution');
    expect(createImagePromptAccounting({ id: 'request', stage: 'test' }).attribution).toEqual(x.attribution);
    expect(createImagePromptAccounting({ id: 'request', stage: 'staging' }).attribution.executionId).not.toBe(
      x.attribution.executionId
    );
    expect(
      createHash('sha256')
        .update(x.attribution.executionId + ':image_prompt_resolution:' + IMAGE_PROMPT_CALL_KEY)
        .digest('hex')
    ).toHaveLength(64);
  });
});
