import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AgentStep } from '@bike4mind/agents';
import type { ModelInfo } from '@bike4mind/common';
import { nextIterationCredits } from './agentExecutor.billing';
import {
  ACCOUNT_CHECK_FAILED_MESSAGE,
  createSharedCapReader,
  createSubagentAccountCheck,
  RUN_CREDIT_CAP_MESSAGE,
  latchedAccountDenial,
  aggregationWakeStartIteration,
  aggregationGraceReasonOf,
  refusesUnrunnableModel,
  shouldGateIteration,
  stopBlockedAccountIteration,
  stopCappedIteration,
  stopSpendFrozenIteration,
  stopUnfundedIteration,
} from './agentExecutor.iterationCreditGate';

const model = {
  id: 'claude-sonnet-4-6',
  backend: 'bedrock',
  max_tokens: 4096,
  pricing: { 1_000_000: { input: 0.000003, output: 0.000015 } },
} as unknown as ModelInfo;
/** What one iteration at a fixed input size reserves. */
const required = (inputTokens = 0) => nextIterationCredits(model, inputTokens);

const steps = [{ role: 'assistant', content: 'partial step' }] as unknown as AgentStep[];

function makeDeps() {
  return {
    markFailed: vi.fn().mockResolvedValue(undefined),
    sendWs: vi.fn().mockResolvedValue(undefined),
    persistRunAsQuest: vi.fn().mockResolvedValue(undefined),
    logger: { warn: vi.fn() },
  };
}

function args(overrides: Record<string, unknown> = {}) {
  return {
    executionId: 'exec-1',
    iterationIndex: 2,
    modelInfo: model,
    lastInputTokens: 0,
    readBalance: vi.fn().mockResolvedValue(required()),
    checkSpendCap: vi.fn().mockResolvedValue(null),
    snapshot: vi.fn().mockReturnValue({ steps, partialAnswer: 'partial answer' as string | undefined }),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('stopUnfundedIteration', () => {
  it('fails a run one credit short of the next iteration, keeping its partial answer', async () => {
    const deps = makeDeps();

    await expect(
      stopUnfundedIteration(args({ readBalance: vi.fn().mockResolvedValue(required() - 1) }), deps)
    ).resolves.toBe(true);

    expect(deps.markFailed).toHaveBeenCalledWith('exec-1', {
      message: 'Insufficient credits to continue agent execution',
      failureReason: 'insufficient_credits',
    });
    expect(deps.sendWs).toHaveBeenCalledWith('failed', {
      executionId: 'exec-1',
      reason: 'insufficient_credits',
      partialResult: steps,
    });
    expect(deps.persistRunAsQuest).toHaveBeenCalledWith(
      'exec-1',
      'Stopped: out of credits. Partial response:\n\npartial answer'
    );
  });

  it('treats a missing holder as a zero balance', async () => {
    const deps = makeDeps();

    await expect(stopUnfundedIteration(args({ readBalance: vi.fn().mockResolvedValue(0) }), deps)).resolves.toBe(true);
  });

  it('lets the iteration run when the payer covers it, without snapshotting the agent', async () => {
    const deps = makeDeps();
    const gateArgs = args();
    Object.assign(gateArgs, { snapshot: vi.fn().mockReturnValue({ steps, partialAnswer: 'partial answer' }) });

    await expect(stopUnfundedIteration(gateArgs, deps)).resolves.toBe(false);

    expect(gateArgs.snapshot).not.toHaveBeenCalled();
    expect(deps.markFailed).not.toHaveBeenCalled();
    expect(deps.sendWs).not.toHaveBeenCalled();
    expect(deps.persistRunAsQuest).not.toHaveBeenCalled();
  });

  it('prices the next iteration at the size the last one sent, so a grown context stops it', async () => {
    const balance = required(0);
    const deps = makeDeps();
    const readBalance = vi.fn().mockResolvedValue(balance);

    await expect(stopUnfundedIteration(args({ lastInputTokens: 0, readBalance }), deps)).resolves.toBe(false);
    await expect(stopUnfundedIteration(args({ lastInputTokens: 100_000, readBalance }), deps)).resolves.toBe(true);
  });

  it('stops a funded iteration that would take a new account over its spend cap, before the model call', async () => {
    const deps = makeDeps();
    const capMessage = 'New accounts can spend up to 10,000 credits per hour; this resets at 12:11 UTC.';
    const checkSpendCap = vi.fn().mockResolvedValue(capMessage);

    await expect(
      stopUnfundedIteration(
        args({ lastInputTokens: 5_000, readBalance: vi.fn().mockResolvedValue(required(5_000)), checkSpendCap }),
        deps
      )
    ).resolves.toBe(true);

    expect(checkSpendCap).toHaveBeenCalledWith(required(5_000));
    expect(deps.markFailed).toHaveBeenCalledWith('exec-1', { message: capMessage, failureReason: 'spend_cap' });
    expect(deps.sendWs).toHaveBeenCalledWith('failed', {
      executionId: 'exec-1',
      reason: 'spend_cap',
      message: capMessage,
      partialResult: steps,
    });
    expect(deps.persistRunAsQuest).toHaveBeenCalledWith(
      'exec-1',
      `Stopped: ${capMessage} Partial response:\n\npartial answer`
    );
  });

  it('does not read the spend cap when the balance already stops the run', async () => {
    const deps = makeDeps();
    const checkSpendCap = vi.fn();

    await expect(
      stopUnfundedIteration(args({ readBalance: vi.fn().mockResolvedValue(0), checkSpendCap }), deps)
    ).resolves.toBe(true);
    expect(checkSpendCap).not.toHaveBeenCalled();
  });

  it('stops with the plain message when the run produced no partial answer', async () => {
    const deps = makeDeps();
    const gateArgs = args({ readBalance: vi.fn().mockResolvedValue(0) });
    Object.assign(gateArgs, { snapshot: vi.fn().mockReturnValue({ steps: [], partialAnswer: undefined }) });

    await expect(stopUnfundedIteration(gateArgs, deps)).resolves.toBe(true);

    expect(deps.persistRunAsQuest).toHaveBeenCalledWith('exec-1', 'Stopped: out of credits.');
  });
});

describe('stopCappedIteration', () => {
  const capArgs = (spent: number, creditCap: number) => {
    const { readBalance: _unused, ...rest } = args();
    return { ...rest, creditCap, readSpent: vi.fn().mockResolvedValue(spent) };
  };

  it('lets an iteration run when it fits under the cap exactly', async () => {
    const deps = makeDeps();
    await expect(stopCappedIteration(capArgs(10, 10 + required()), deps)).resolves.toBe(false);
    expect(deps.markFailed).not.toHaveBeenCalled();
  });

  it('with no model price, runs until spend reaches the cap', async () => {
    const deps = makeDeps();
    await expect(stopCappedIteration({ ...capArgs(4, 5), modelInfo: undefined }, deps)).resolves.toBe(false);
    await expect(stopCappedIteration({ ...capArgs(5, 5), modelInfo: undefined }, deps)).resolves.toBe(true);
  });

  it('stops before an iteration that would cross the cap, as credit_cap', async () => {
    const deps = makeDeps();
    await expect(stopCappedIteration(capArgs(10, 10 + required() - 0.01), deps)).resolves.toBe(true);

    expect(deps.markFailed).toHaveBeenCalledWith('exec-1', {
      message: "Stopped at this run's credit cap",
      failureReason: 'credit_cap',
    });
    expect(deps.sendWs).toHaveBeenCalledWith('failed', {
      executionId: 'exec-1',
      reason: 'credit_cap',
      partialResult: steps,
    });
    expect(deps.persistRunAsQuest).toHaveBeenCalledWith(
      'exec-1',
      "Stopped: reached this run's credit cap. Partial response:\n\npartial answer"
    );
  });
});

describe('stopBlockedAccountIteration', () => {
  const denial = 'Your account is on hold pending a payment review. Please contact support.';
  const gateArgs = (readAccessDenial: () => Promise<string | null>) => ({
    executionId: 'exec-1',
    readAccessDenial,
    snapshot: vi.fn().mockReturnValue({ steps, partialAnswer: 'partial answer' }),
  });

  it('stops a run whose account was blocked since it was admitted, before the next iteration', async () => {
    const deps = makeDeps();

    await expect(
      stopBlockedAccountIteration(
        gateArgs(async () => denial),
        deps
      )
    ).resolves.toBe(true);

    expect(deps.markFailed).toHaveBeenCalledWith('exec-1', { message: denial });
    expect(deps.sendWs).toHaveBeenCalledWith('failed', {
      executionId: 'exec-1',
      reason: 'account_blocked',
      partialResult: steps,
    });
    expect(deps.persistRunAsQuest).toHaveBeenCalledWith('exec-1', `Stopped: ${denial}`);
  });

  it('lets an active account run, without snapshotting the agent', async () => {
    const deps = makeDeps();
    const args = gateArgs(async () => null);

    await expect(stopBlockedAccountIteration(args, deps)).resolves.toBe(false);

    expect(args.snapshot).not.toHaveBeenCalled();
    expect(deps.markFailed).not.toHaveBeenCalled();
  });
});

describe('stopSpendFrozenIteration', () => {
  const denial = 'Spending is paused for this account. Contact support.';
  const gateArgs = (readFreezeDenial: () => Promise<string | null>) => ({
    executionId: 'exec-1',
    readFreezeDenial,
    snapshot: vi.fn().mockReturnValue({ steps, partialAnswer: 'partial answer' }),
  });

  it('stops a run frozen since it was admitted, terminally and with the spend_frozen reason', async () => {
    const deps = makeDeps();

    await expect(
      stopSpendFrozenIteration(
        gateArgs(async () => denial),
        deps
      )
    ).resolves.toBe(true);

    expect(deps.markFailed).toHaveBeenCalledWith('exec-1', { message: denial });
    expect(deps.sendWs).toHaveBeenCalledWith('failed', {
      executionId: 'exec-1',
      reason: 'spend_frozen',
      partialResult: steps,
    });
    expect(deps.persistRunAsQuest).toHaveBeenCalledWith('exec-1', `Stopped: ${denial}`);
  });

  it('lets an unfrozen run continue, without snapshotting the agent', async () => {
    const deps = makeDeps();
    const args = gateArgs(async () => null);

    await expect(stopSpendFrozenIteration(args, deps)).resolves.toBe(false);

    expect(args.snapshot).not.toHaveBeenCalled();
    expect(deps.markFailed).not.toHaveBeenCalled();
  });

  it('propagates a failed freeze read to the caller instead of stopping the run itself', async () => {
    const deps = makeDeps();

    await expect(
      stopSpendFrozenIteration(
        gateArgs(async () => {
          throw new Error('connection reset');
        }),
        deps
      )
    ).rejects.toThrow('connection reset');
    expect(deps.markFailed).not.toHaveBeenCalled();
  });
});

describe('aggregationWakeStartIteration', () => {
  it('exempts the resuming iteration of an aggregation wake and nothing else', () => {
    expect(aggregationWakeStartIteration(true, 4)).toBe(4);
    expect(aggregationWakeStartIteration(false, 4)).toBe(-1);
  });
});

describe('shouldGateIteration', () => {
  const policy = { enforceCredits: true, hasModel: true, iterationIndex: 0, wakeStartIteration: -1 };

  it('gates the first iteration of a normal run', () => {
    expect(shouldGateIteration(policy)).toBe(true);
  });

  it("leaves a wake's wrap-up iteration ungated and gates the one after it", () => {
    const wake = { ...policy, iterationIndex: 3, wakeStartIteration: 3 };

    expect(shouldGateIteration(wake)).toBe(false);
    expect(shouldGateIteration({ ...wake, iterationIndex: 4 })).toBe(true);
  });

  it('does not gate with enforcement off or no resolved model', () => {
    expect(shouldGateIteration({ ...policy, enforceCredits: false })).toBe(false);
    expect(shouldGateIteration({ ...policy, hasModel: false })).toBe(false);
  });
});

describe('refusesUnrunnableModel', () => {
  it('refuses a disabled or unentitled model on a normal run', () => {
    expect(refusesUnrunnableModel({ hasModel: true, isRunnable: false, isAggregationOnlyWake: false })).toBe(true);
  });

  it('does not refuse an aggregation wake, whose children already ran', () => {
    expect(refusesUnrunnableModel({ hasModel: true, isRunnable: false, isAggregationOnlyWake: true })).toBe(false);
  });

  it('does not refuse a runnable or unresolved model', () => {
    expect(refusesUnrunnableModel({ hasModel: true, isRunnable: true, isAggregationOnlyWake: false })).toBe(false);
    expect(refusesUnrunnableModel({ hasModel: false, isRunnable: false, isAggregationOnlyWake: false })).toBe(false);
  });
});

/**
 * The helpers above decide correctly in isolation; these pin the loop's wiring to them, which a
 * deleted or re-pointed call site would otherwise leave green.
 */
describe('processExecution iteration-gate wiring', () => {
  const source = readFileSync(resolve(__dirname, 'agentExecutor.ts'), 'utf8');
  /**
   * The body between the loop marker and the post-iteration permission check, which follows the
   * checkpoint write and the next-iteration size refresh.
   */
  const loopSource = (() => {
    const start = source.indexOf('// --- Iteration loop ---');
    const end = source.indexOf('// Permission check.');
    if (start < 0 || end <= start) throw new Error('iteration loop markers not found');
    return source.slice(start, end);
  })();

  it('consults the gate before every iteration the policy allows', () => {
    expect(loopSource).toContain('const gateThisIteration = shouldGateIteration({');
    expect(loopSource).toContain('wakeStartIteration: aggregationWakeStartIteration,');
    expect(loopSource).toMatch(/readBalance: \(\) =>\s+readPayerBalance\(\{/);
    expect(loopSource).toMatch(/if \(gateThisIteration && modelInfo\) \{/);
    expect(loopSource).toMatch(/const stopped = await stopUnfundedIteration\(/);
    expect(loopSource).toMatch(/if \(stopped\) return;/);
  });

  it('checks the run credit cap before every iteration but the wake start, regardless of enforceCredits', () => {
    expect(loopSource).toContain(
      'if (execution.creditCap != null && iterationIndex !== aggregationWakeStartIteration) {'
    );
    expect(loopSource).toMatch(/const stopped = await stopCappedIteration\(/);
    expect(loopSource).toContain('creditCap: execution.creditCap,');
  });

  it('re-reads the account state before every iteration, ahead of the credit gate', () => {
    const accountGate = loopSource.indexOf('const blocked = await stopBlockedAccountIteration(');
    expect(accountGate).toBeGreaterThanOrEqual(0);
    expect(accountGate).toBeLessThan(loopSource.indexOf('const gateThisIteration = shouldGateIteration({'));
    expect(loopSource).toMatch(
      /readAccessDenial: latchedAccountDenial\(\s*\(\) => inProcessAccountDenial,\s*\(\) => readUserAccessDenial\(\(user as IUserDocument\)\.id\)\s*\),/
    );
    expect(loopSource).toMatch(/if \(blocked\) return;/);
  });

  it('refuses a frozen run at start, ahead of the credit pre-flight, with the spend_frozen reason', () => {
    const start = source.indexOf('const spendFreezeDenial = await readSpendFreezeDenial();');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(start).toBeLessThan(source.indexOf('// Pre-flight credit check.'));
    expect(source.slice(start, start + 450)).toMatch(
      /failExecution\(logger, executionId, \{ message: spendFreezeDenial \}, context\);\s+await sendWs\('failed', \{ executionId, reason: SPEND_FROZEN_STOP_REASON \}\);\s+return;/
    );
  });

  it('re-reads the spend freeze before every iteration, ahead of the account and credit gates', () => {
    const freezeGate = loopSource.indexOf('const frozen = await stopSpendFrozenIteration(');
    expect(freezeGate).toBeGreaterThanOrEqual(0);
    expect(freezeGate).toBeLessThan(loopSource.indexOf('const blocked = await stopBlockedAccountIteration('));
    expect(loopSource).toMatch(/if \(frozen\) return;/);
  });

  it('grows the next estimate from the iteration that just ran', () => {
    expect(loopSource).toContain(
      'lastInputTokens = lastRequestInputTokens(iterationResult.checkpoint.turnUsage) || lastInputTokens;'
    );
  });

  it('builds the wake, model and clamp decisions from the extracted helpers', () => {
    expect(source).toContain(
      'const aggregationWakeStartIteration = wakeStartIterationOf(isAggregationOnlyWake, iterationIndex);'
    );
    expect(source).toContain(
      'if (refusesUnrunnableModel({ hasModel: Boolean(modelInfo), isRunnable: modelRunnable, isAggregationOnlyWake })) {'
    );
    const clampCall = source.match(
      /maxIterations = clampMaxIterationsForUnrunnableAggregationWake\(\{([\s\S]*?)\n {4}\}\);/
    );
    expect(clampCall).not.toBeNull();
    expect(clampCall![1]).toContain('isRunnable: !modelInfo || (modelAccess.ok && modelRunnable),');
    const reasonCall = source.match(/aggregationGraceReason: aggregationGraceReasonOf\(\{([^{}]*?)\}\)/);
    expect(reasonCall).not.toBeNull();
    expect(reasonCall![1]).toContain('modelAccessOk: modelAccess.ok,');
    expect(reasonCall![1]).toContain('hasModel: Boolean(modelInfo),');
    expect(reasonCall![1]).toContain('isRunnable: modelRunnable,');
  });
});

describe('processExecution billing wiring', () => {
  const source = readFileSync(resolve(__dirname, 'agentExecutor.ts'), 'utf8');

  it('charges iterations at the requested model only on a substituted run', () => {
    const call = source.match(/await billIteration\(\{([\s\S]*?)\n {6}\}\);/);
    expect(call).not.toBeNull();
    expect(call![1]).toContain('modelInfo: resolvedModelInfo,');
    expect(call![1]).toContain('chargedModelInfo: shadowModelInfo ? modelInfo : undefined,');
  });
});

describe('processExecution thinking wiring', () => {
  const source = readFileSync(resolve(__dirname, 'agentExecutor.ts'), 'utf8');

  it('gates thinking on the model the run actually uses, not the requested one', () => {
    expect(source).toContain('runReasoningShortfall(execution, runModelInfo, isNewExecution)');
    expect(source).toContain('...buildReActAgentRuntimeConfig(execution, runModelInfo),');
  });
});

describe('aggregationGraceReasonOf', () => {
  it.each([
    [false, true, false, true, undefined],
    [true, true, false, false, 'model-unavailable'],
    [true, true, false, true, 'model-unavailable'],
    [true, true, true, true, 'credit-cap'],
    [true, true, true, false, undefined],
    [true, false, false, false, undefined],
  ] as const)(
    'selects the actual clamp reason (%s, %s, %s, %s)',
    (isAggregationOnlyWake, hasModel, isRunnable, isOverCap, expected) => {
      expect(
        aggregationGraceReasonOf({ isAggregationOnlyWake, hasModel, isRunnable, isOverCap, modelAccessOk: true })
      ).toBe(expected);
    }
  );
});

describe('aggregation model configuration failures', () => {
  it('distinguishes a transient lookup failure from a disabled model', () => {
    expect(
      aggregationGraceReasonOf({
        isAggregationOnlyWake: true,
        hasModel: true,
        isRunnable: false,
        isOverCap: false,
        modelAccessOk: false,
      })
    ).toBe('model-configuration-unavailable');
    expect(
      aggregationGraceReasonOf({
        isAggregationOnlyWake: false,
        hasModel: true,
        isRunnable: false,
        isOverCap: false,
        modelAccessOk: false,
      })
    ).toBeUndefined();
  });
});

describe('createSubagentAccountCheck', () => {
  const makeCheck = (readAccessDenial: () => Promise<string | null>) => {
    const onDenied = vi.fn();
    const logger = { warn: vi.fn(), error: vi.fn() };
    const read = vi.fn(readAccessDenial);
    return { check: createSubagentAccountCheck({ readAccessDenial: read, onDenied, logger }), read, onDenied, logger };
  };

  it('reads once per child and iteration and never denies an active account', async () => {
    const { check, read, onDenied } = makeCheck(async () => null);
    await check('child-a', 0);
    await check('child-a', 0);
    await check('child-b', 0);
    await check('child-a', 1);
    expect(read).toHaveBeenCalledTimes(3);
    expect(onDenied).not.toHaveBeenCalled();
  });

  it('reports the refusal once, then stops reading', async () => {
    const { check, read, onDenied } = makeCheck(async () => 'Your account is suspended.');
    await check('child-a', 0);
    await check('child-a', 1);
    expect(onDenied).toHaveBeenCalledTimes(1);
    expect(onDenied).toHaveBeenCalledWith('Your account is suspended.');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('fails closed with a stated reason when the account read throws', async () => {
    const { check, onDenied, logger } = makeCheck(async () => {
      throw new Error('connection reset');
    });
    await check('child-a', 0);
    expect(onDenied).toHaveBeenCalledWith(ACCOUNT_CHECK_FAILED_MESSAGE);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('account check failed'),
      expect.objectContaining({ error: 'connection reset' })
    );
  });
});

describe('latchedAccountDenial', () => {
  const gateDeps = () => ({
    markFailed: vi.fn(async () => undefined),
    sendWs: vi.fn(async () => undefined),
    persistRunAsQuest: vi.fn(async () => undefined),
    logger: { warn: vi.fn() },
  });
  const accountGateArgs = (readAccessDenial: () => Promise<string | null>) => ({
    executionId: 'exec-1',
    readAccessDenial,
    snapshot: () => ({ steps: [], partialAnswer: '' }),
  });

  it('fails the parent run with a latched in-process refusal even when a fresh read is clear', async () => {
    const read = vi.fn(async () => null);
    let latched: string | null = null;
    const check = createSubagentAccountCheck({
      readAccessDenial: async () => {
        throw new Error('connection reset');
      },
      onDenied: reason => {
        latched = reason;
      },
      logger: { warn: vi.fn(), error: vi.fn() },
    });
    await check('child-a', 0);
    const deps = gateDeps();

    const stopped = await stopBlockedAccountIteration(
      accountGateArgs(latchedAccountDenial(() => latched, read)),
      deps as never
    );

    expect(stopped).toBe(true);
    expect(read).not.toHaveBeenCalled();
    expect(deps.markFailed).toHaveBeenCalledWith('exec-1', { message: ACCOUNT_CHECK_FAILED_MESSAGE });
  });

  it('falls back to a fresh read while nothing is latched', async () => {
    const read = vi.fn(async () => null);
    const deps = gateDeps();

    const stopped = await stopBlockedAccountIteration(
      accountGateArgs(latchedAccountDenial(() => null, read)),
      deps as never
    );

    expect(stopped).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
    expect(deps.markFailed).not.toHaveBeenCalled();
  });
});

describe('createSharedCapReader', () => {
  const read = (spent: number, creditCap: number) =>
    createSharedCapReader({
      creditCap,
      modelInfo: undefined,
      readPoolSpent: async () => spent,
      logger: { warn: vi.fn() },
    })(0);

  it('refuses once the shared spend reaches the cap', async () => {
    await expect(read(9, 10)).resolves.toBeNull();
    await expect(read(10, 10)).resolves.toBe(RUN_CREDIT_CAP_MESSAGE);
  });
});
