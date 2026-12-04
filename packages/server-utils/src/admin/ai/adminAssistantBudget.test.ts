import { describe, expect, it, vi } from 'vitest';
import { AdminAiConfigSchema, ChatModels, type AdminAiAttempt, type AdminAiConfig } from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';
import type { AdminAssistantBudgetHold } from '@bike4mind/services/llm';
import { AdminAiSkip } from './adminAiSkip';
import {
  ADMIN_ASSISTANT_POLICY_VERSION,
  createAdminAssistantBudget,
  type AdminAssistantBudgetDeps,
} from './adminAssistantBudget';
import type { AdminAiReservation } from './budget';

vi.mock('sst', () => ({ Resource: new Proxy({}, { get: () => ({ value: 'test', name: 'test' }) }) }));

const NOW = new Date('2026-12-01T12:00:00Z');
const RESETS = new Date('2026-12-02T09:00:00Z');

const enabledConfig = (assistant: Partial<AdminAiConfig['features']['adminAssistant']> = {}) =>
  AdminAiConfigSchema.parse({
    enabled: true,
    monthlyCapUsd: 50,
    features: {
      adminAssistant: {
        enabled: true,
        model: ChatModels.CLAUDE_4_5_HAIKU,
        dailyBudgetUsd: 5,
        maxCallsPerDay: 300,
        perAdminDailyBudgetUsd: 1,
        ...assistant,
      },
    },
  });

function setup(config: AdminAiConfig, reserve: AdminAssistantBudgetDeps['reserve']) {
  const attempts: AdminAiAttempt[] = [];
  const deps: AdminAssistantBudgetDeps = {
    loadConfig: async () => config,
    reserve,
    recordAttempt: async attempt => {
      attempts.push(attempt);
    },
    now: () => NOW,
  };
  const logger = { warn: vi.fn() } as unknown as Logger;
  return { budget: createAdminAssistantBudget(logger, deps), attempts };
}

const reservation = (): AdminAiReservation & Record<'settle' | 'refund' | 'fail', ReturnType<typeof vi.fn>> => ({
  settle: vi.fn().mockResolvedValue(undefined),
  refund: vi.fn().mockResolvedValue(undefined),
  fail: vi.fn().mockResolvedValue(undefined),
});

describe('createAdminAssistantBudget', () => {
  it.each([
    ['admin AI is off', { ...enabledConfig(), enabled: false }],
    ['the platform does not pay for the assistant', enabledConfig({ enabled: false })],
  ])('returns no plan when %s, so the turn bills as usual', async (_case, config) => {
    const reserve = vi.fn();
    const { budget } = setup(config, reserve);
    await expect(budget.open({ userId: 'admin-1' })).resolves.toBeNull();
    expect(reserve).not.toHaveBeenCalled();
  });

  it('reserves per admin against the assistant limits and the shared monthly cap', async () => {
    const held = reservation();
    const reserve = vi.fn().mockResolvedValue(held);
    const { budget } = setup(enabledConfig(), reserve);
    const plan = await budget.open({ userId: 'admin-1' });
    expect(plan?.model).toBe(ChatModels.CLAUDE_4_5_HAIKU);
    const result = await plan!.reserve({ preferredUsd: 0.3, minimumUsd: 0.05 });
    expect(result).toMatchObject({ refused: false, holdUsd: 0.3 });
    expect(reserve).toHaveBeenCalledWith({
      feature: 'adminAssistant',
      maxCostUsd: 0.3,
      limits: { monthlyCapUsd: 50, dailyBudgetUsd: 5, maxCallsPerDay: 300, perActorDailyUsd: 1 },
      actorId: 'admin-1',
      now: NOW,
    });
  });

  it('falls back to the minimum hold when only the preferred one does not fit', async () => {
    const reserve = vi
      .fn()
      .mockRejectedValueOnce(new AdminAiSkip('budget', { limit: 'actor_daily', resetsAt: RESETS }))
      .mockResolvedValueOnce(reservation());
    const { budget } = setup(enabledConfig(), reserve);
    const plan = await budget.open({ userId: 'admin-1' });
    await expect(plan!.reserve({ preferredUsd: 0.3, minimumUsd: 0.05 })).resolves.toMatchObject({
      refused: false,
      holdUsd: 0.05,
    });
    expect(reserve).toHaveBeenLastCalledWith(expect.objectContaining({ maxCostUsd: 0.05 }));
  });

  it('refuses with the limit and its reset, and records the refusal for the admin', async () => {
    const reserve = vi
      .fn()
      .mockRejectedValue(new AdminAiSkip('call_cap', { limit: 'feature_calls', resetsAt: RESETS }));
    const { budget, attempts } = setup(enabledConfig(), reserve);
    const plan = await budget.open({ userId: 'admin-1' });
    await expect(plan!.reserve({ preferredUsd: 0.3, minimumUsd: 0.05 })).resolves.toEqual({
      refused: true,
      limit: 'feature_calls',
      resetsAt: RESETS,
    });
    // A call cap refuses any amount, so it is not retried with the smaller hold.
    expect(reserve).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(attempts).toHaveLength(1));
    expect(attempts[0]).toMatchObject({
      feature: 'adminAssistant',
      policyVersion: ADMIN_ASSISTANT_POLICY_VERSION,
      outcome: 'skip',
      skipReason: 'call_cap',
      actorUserId: 'admin-1',
      calls: 0,
      knownCostUsd: 0,
    });
  });

  it('rethrows anything that is not a budget refusal', async () => {
    const { budget } = setup(enabledConfig(), vi.fn().mockRejectedValue(new Error('db down')));
    const plan = await budget.open({ userId: 'admin-1' });
    await expect(plan!.reserve({ preferredUsd: 0.3, minimumUsd: 0.05 })).rejects.toThrow('db down');
  });

  it('settles the actual cost and records the admin, tokens, cost, model and session', async () => {
    const held = reservation();
    const { budget, attempts } = setup(enabledConfig(), vi.fn().mockResolvedValue(held));
    const plan = await budget.open({ userId: 'admin-1' });
    const hold = (await plan!.reserve({ preferredUsd: 0.3, minimumUsd: 0.05 })) as AdminAssistantBudgetHold;
    await hold.settle({
      costUsd: 0.012,
      model: ChatModels.CLAUDE_4_5_HAIKU,
      inputTokens: 9000,
      outputTokens: 400,
      sessionId: 'session-1',
      questId: 'quest-1',
    });
    expect(held.settle).toHaveBeenCalledWith(0.012);
    expect(attempts).toEqual([
      expect.objectContaining({
        feature: 'adminAssistant',
        outcome: 'turn',
        actorUserId: 'admin-1',
        calls: 1,
        knownCostUsd: 0.012,
        costUnknown: false,
        model: ChatModels.CLAUDE_4_5_HAIKU,
        inputTokens: 9000,
        outputTokens: 400,
        sessionId: 'session-1',
        questId: 'quest-1',
        startedAt: NOW,
      }),
    ]);
  });

  it('releases a hold that spent nothing without recording a turn', async () => {
    const held = reservation();
    const { budget, attempts } = setup(enabledConfig(), vi.fn().mockResolvedValue(held));
    const plan = await budget.open({ userId: 'admin-1' });
    const hold = (await plan!.reserve({ preferredUsd: 0.3, minimumUsd: 0.05 })) as AdminAssistantBudgetHold;
    await hold.release();
    expect(held.refund).toHaveBeenCalledTimes(1);
    expect(attempts).toEqual([]);
  });

  it('flags a limit smaller than the least one turn must hold', async () => {
    const reserve = vi.fn().mockRejectedValue(new AdminAiSkip('budget', { limit: 'actor_daily', resetsAt: RESETS }));
    const { budget } = setup(enabledConfig({ perAdminDailyBudgetUsd: 0.1 }), reserve);
    const plan = await budget.open({ userId: 'admin-1' });
    await expect(plan!.reserve({ preferredUsd: 0.9, minimumUsd: 0.3 })).resolves.toEqual({
      refused: true,
      limit: 'actor_daily',
      resetsAt: RESETS,
      belowOneTurn: { limitUsd: 0.1, turnUsd: 0.3 },
    });
  });

  it('does not flag a limit that one turn fits once the window resets', async () => {
    const reserve = vi.fn().mockRejectedValue(new AdminAiSkip('budget', { limit: 'actor_daily', resetsAt: RESETS }));
    const { budget } = setup(enabledConfig({ perAdminDailyBudgetUsd: 1 }), reserve);
    const plan = await budget.open({ userId: 'admin-1' });
    const refusal = await plan!.reserve({ preferredUsd: 0.9, minimumUsd: 0.3 });
    expect(refusal).toEqual({ refused: true, limit: 'actor_daily', resetsAt: RESETS });
  });

  it('keeps the whole hold of an abandoned turn and records it with its cost unknown', async () => {
    const held = reservation();
    const { budget, attempts } = setup(enabledConfig(), vi.fn().mockResolvedValue(held));
    const plan = await budget.open({ userId: 'admin-1' });
    const hold = (await plan!.reserve({ preferredUsd: 0.3, minimumUsd: 0.05 })) as AdminAssistantBudgetHold;
    await hold.abandon();
    expect(held.fail).toHaveBeenCalledTimes(1);
    expect(held.refund).not.toHaveBeenCalled();
    expect(attempts).toEqual([
      expect.objectContaining({
        feature: 'adminAssistant',
        outcome: 'turn',
        actorUserId: 'admin-1',
        calls: 1,
        knownCostUsd: 0,
        costUnknown: true,
        startedAt: NOW,
      }),
    ]);
  });
});
