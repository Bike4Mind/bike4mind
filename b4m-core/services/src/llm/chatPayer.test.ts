import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ADMIN_ASSISTANT_SURFACE,
  CREDITS_PER_USD_COST,
  CreditHolderType,
  getMemberCreditPeriodStart,
  type ICreditHolder,
  type ICreditHolderMethods,
  type ICreditTransactionRepository,
  type IOrganizationDocument,
  type IOrganizationRepository,
  type IUserDocument,
  attachSpaceReach,
} from '@bike4mind/common';
import type { ILogger } from '@bike4mind/observability';
import type { NewAccountSpendCapAdapters } from '../creditService';
import {
  PLATFORM_HOLD_ROUNDS,
  buildAdminAiBudgetRefusalMessage,
  openAdminAssistantBudget,
  resolveChatPayer,
  type AdminAssistantBudget,
  type AdminAssistantBudgetPlan,
  type ChatPayerDeps,
} from './chatPayer';
import { fakeChatCreditHolds } from './__tests__/fakeChatCreditHolds';

const creditServiceMocks = vi.hoisted(() => ({
  deductCreditsWithOrgSupport: vi.fn(),
  subtractCredits: vi.fn(),
  checkNewAccountSpendCap: vi.fn(),
}));
vi.mock('../creditService', async importOriginal => ({
  ...(await importOriginal<typeof import('../creditService')>()),
  ...creditServiceMocks,
}));

const notifyOrgEvent = vi.hoisted(() => vi.fn());
vi.mock('../organizationService/orgEventObserver', () => ({ notifyOrgEvent }));

const user = (): IUserDocument => ({ id: 'user1', name: 'Test User', currentCredits: 500 }) as unknown as IUserDocument;

const organization = (overrides: Partial<IOrganizationDocument> = {}): IOrganizationDocument =>
  ({
    id: 'org1',
    name: 'Test Org',
    currentCredits: 9000,
    maxCreditsPerMember: null,
    userDetails: [{ id: 'user1', usedCredits: 40, lastCreditUsedAt: null, periodStart: getMemberCreditPeriodStart() }],
    ...overrides,
  }) as unknown as IOrganizationDocument;

const holder = { id: 'holder', currentCredits: 123 } as ICreditHolder;

function deps(org: IOrganizationDocument | null) {
  const users = { incrementCredits: vi.fn().mockResolvedValue(holder) } satisfies ICreditHolderMethods;
  const organizations = {
    incrementCredits: vi.fn().mockResolvedValue(holder),
  } as unknown as IOrganizationRepository & { incrementCredits: ReturnType<typeof vi.fn> };
  const creditTransactions = {} as ICreditTransactionRepository;
  const newAccountSpendCap = {} as NewAccountSpendCapAdapters;
  const logger = { warn: vi.fn(), error: vi.fn() } as unknown as ILogger;
  const chatCreditHolds = fakeChatCreditHolds();
  const value: ChatPayerDeps = {
    user: user(),
    organization: org,
    db: { users, organizations, chatCreditHolds, creditTransactions, newAccountSpendCap },
    logger,
  };
  return { value, users, organizations, chatCreditHolds, creditTransactions, newAccountSpendCap, logger };
}

const textEntry = {
  credits: 12,
  sessionId: 'session1',
  questId: 'quest1',
  model: 'model-a',
  inputTokens: 100,
  outputTokens: 50,
  apiKeyId: 'key1',
  cacheReadTokens: 3,
  cacheWriteTokens: undefined,
};

const toolEntry = {
  model: 'model-b',
  sessionId: 'session1',
  questId: 'quest1',
  credits: 7,
  description: 'Tool usage: image_generation',
  apiKeyId: 'key1',
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('resolveChatPayer', () => {
  it('bills the requester when no organization is named', () => {
    const payer = resolveChatPayer(deps(null).value);
    expect(payer.kind).toBe('user');
    expect(payer.ownerId).toBe('user1');
    expect(payer.ownerType).toBe(CreditHolderType.User);
    expect(payer.organization).toBeNull();
  });

  it('bills a caller who reaches an agent through a Space, never the agent or its owner', () => {
    const { value } = deps(null);
    const reached = attachSpaceReach(value.user, { spaceIds: ['space1'], organizationIds: [] });
    const payer = resolveChatPayer({ ...value, user: reached });
    expect(payer.kind).toBe('user');
    expect(payer.ownerId).toBe('user1');
    expect(payer.ownerType).toBe(CreditHolderType.User);
  });

  it('treats an undefined organization like none', () => {
    const { value } = deps(null);
    expect(resolveChatPayer({ ...value, organization: undefined }).kind).toBe('user');
  });

  it('bills the organization the request names', () => {
    const org = organization();
    const payer = resolveChatPayer(deps(org).value);
    expect(payer.kind).toBe('organization');
    expect(payer.ownerId).toBe('org1');
    expect(payer.ownerType).toBe(CreditHolderType.Organization);
    expect(payer.organization).toBe(org);
  });
});

describe('user payer', () => {
  it('reads and syncs the user balance, defaulting a missing one to zero', () => {
    const { value } = deps(null);
    const payer = resolveChatPayer(value);
    expect(payer.balance()).toBe(500);
    payer.syncBalance(320);
    expect(value.user.currentCredits).toBe(320);
    value.user.currentCredits = undefined as unknown as number;
    expect(payer.balance()).toBe(0);
  });

  it('moves the balance on the users store', async () => {
    const { value, users, organizations } = deps(null);
    await expect(resolveChatPayer(value).holdCredits(40)).resolves.toBe(holder);
    expect(users.incrementCredits).toHaveBeenCalledWith('user1', -40);
    expect(organizations.incrementCredits).not.toHaveBeenCalled();
  });

  it('checks the new-account spend cap on the hold, never the member cap', async () => {
    creditServiceMocks.checkNewAccountSpendCap.mockResolvedValueOnce('Spend cap reached');
    const { value, newAccountSpendCap, logger } = deps(null);
    const onLimitRefusal = vi.fn();
    const refusal = await resolveChatPayer(value).checkCanAfford(
      { requiredCredits: 30, capCheckCredits: 999 },
      onLimitRefusal
    );
    expect(refusal).toEqual({ message: 'Spend cap reached', code: 'insufficient_credits' });
    expect(creditServiceMocks.checkNewAccountSpendCap).toHaveBeenCalledWith(
      { user: value.user, requestedCredits: 30, billedToOrganization: false, logger },
      newAccountSpendCap
    );
    expect(onLimitRefusal).not.toHaveBeenCalled();
    expect(notifyOrgEvent).not.toHaveBeenCalled();
  });

  it('writes the text row with no organization, on the already-moved balance', async () => {
    const { value, users, organizations, creditTransactions } = deps(null);
    await resolveChatPayer(value).recordTextUsage(textEntry, holder);
    expect(creditServiceMocks.deductCreditsWithOrgSupport).toHaveBeenCalledWith(
      { ...textEntry, type: 'text_generation_usage', user: value.user, organization: null },
      { db: { creditTransactions, users, organizations } },
      { skipBalanceUpdate: true, currentCreditHolder: holder }
    );
  });

  it('writes the tool row against the user', async () => {
    const { value, users, creditTransactions } = deps(null);
    await resolveChatPayer(value).recordToolUsage(toolEntry, null);
    expect(creditServiceMocks.subtractCredits).toHaveBeenCalledWith(
      {
        type: 'tool_usage',
        model: 'model-b',
        sessionId: 'session1',
        questId: 'quest1',
        ownerId: 'user1',
        ownerType: CreditHolderType.User,
        credits: 7,
        description: 'Tool usage: image_generation',
        source: 'web',
        apiKeyId: 'key1',
      },
      {
        db: { creditTransactions },
        creditHolderMethods: users,
        skipBalanceUpdate: true,
        currentCreditHolder: undefined,
      }
    );
  });
});

describe('organization payer', () => {
  it('reads and syncs the organization balance, leaving the user balance alone', () => {
    const org = organization();
    const { value } = deps(org);
    const payer = resolveChatPayer(value);
    expect(payer.balance()).toBe(9000);
    payer.syncBalance(8000);
    expect(org.currentCredits).toBe(8000);
    expect(value.user.currentCredits).toBe(500);
  });

  it('moves the balance on the organizations store', async () => {
    const { value, users, organizations } = deps(organization());
    await resolveChatPayer(value).holdCredits(25);
    expect(organizations.incrementCredits).toHaveBeenCalledWith('org1', -25);
    expect(users.incrementCredits).not.toHaveBeenCalled();
  });

  it('lets a member under the cap through without the new-account cap', async () => {
    const { value } = deps(organization({ maxCreditsPerMember: 100 }));
    const onLimitRefusal = vi.fn();
    await expect(
      resolveChatPayer(value).checkCanAfford({ requiredCredits: 10, capCheckCredits: 60 }, onLimitRefusal)
    ).resolves.toBeNull();
    expect(creditServiceMocks.checkNewAccountSpendCap).not.toHaveBeenCalled();
    expect(onLimitRefusal).not.toHaveBeenCalled();
  });

  it('refuses a member over the cap on the ceiling, recording then notifying in that order', async () => {
    const { value } = deps(organization({ maxCreditsPerMember: 100 }));
    const calls: string[] = [];
    const onLimitRefusal = vi.fn(async () => {
      calls.push('limit');
    });
    notifyOrgEvent.mockImplementationOnce(async () => {
      calls.push('notify');
    });
    const refusal = await resolveChatPayer(value).checkCanAfford(
      { requiredCredits: 10, capCheckCredits: 61 },
      onLimitRefusal
    );
    expect(refusal?.code).toBe('insufficient_credits');
    expect(refusal?.message).toContain('Test Org');
    expect(onLimitRefusal).toHaveBeenCalledWith({ reason: 'member_cap', requiredCredits: 61 });
    expect(notifyOrgEvent).toHaveBeenCalledWith({
      type: 'member_cap_check',
      organizationId: 'org1',
      userId: 'user1',
      refused: true,
    });
    expect(calls).toEqual(['limit', 'notify']);
  });

  it('writes the text row naming the organization, so member usage is tracked', async () => {
    const org = organization();
    const { value, users, organizations, creditTransactions } = deps(org);
    await resolveChatPayer(value).recordTextUsage(textEntry, holder);
    expect(creditServiceMocks.deductCreditsWithOrgSupport).toHaveBeenCalledWith(
      { ...textEntry, type: 'text_generation_usage', user: value.user, organization: org },
      { db: { creditTransactions, users, organizations } },
      { skipBalanceUpdate: true, currentCreditHolder: holder }
    );
  });

  it('writes the tool row against the organization', async () => {
    const { value, organizations, creditTransactions } = deps(organization());
    await resolveChatPayer(value).recordToolUsage(toolEntry, holder);
    expect(creditServiceMocks.subtractCredits).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: 'org1', ownerType: CreditHolderType.Organization }),
      {
        db: { creditTransactions },
        creditHolderMethods: organizations,
        skipBalanceUpdate: true,
        currentCreditHolder: holder,
      }
    );
  });
});

describe('per-key spend metering', () => {
  const keySpendDb = () => ({
    userApiKeys: {
      findSpendState: vi.fn().mockResolvedValue(null),
      incrementSpend: vi.fn().mockResolvedValue(undefined),
    },
    oauthGrants: {
      findSpendState: vi.fn().mockResolvedValue(null),
      findSpendStateById: vi.fn().mockResolvedValue(null),
      incrementMonthlySpend: vi.fn().mockResolvedValue(undefined),
      incrementMonthlySpendById: vi.fn().mockResolvedValue(undefined),
    },
  });
  const withKeySpend = (org: IOrganizationDocument | null) => {
    const base = deps(org);
    const keySpend = keySpendDb();
    base.value.db = { ...base.value.db, keySpend };
    base.value.logger = { warn: vi.fn() } as unknown as ILogger;
    return { value: base.value, keySpend };
  };
  const payers = [
    ['user payer', () => null],
    ['organization payer', () => organization()],
  ] as const;

  describe.each(payers)('%s', (_name, orgFor) => {
    it('meters a text turn against its key for the credits on the ledger row', async () => {
      const { value, keySpend } = withKeySpend(orgFor());
      await resolveChatPayer(value).recordTextUsage(textEntry, holder);
      expect(keySpend.userApiKeys.incrementSpend).toHaveBeenCalledTimes(1);
      expect(keySpend.userApiKeys.incrementSpend).toHaveBeenCalledWith(
        'key1',
        12,
        expect.stringMatching(/^\d{4}-\d{2}$/)
      );
    });

    it('meters a tool charge against its key', async () => {
      const { value, keySpend } = withKeySpend(orgFor());
      await resolveChatPayer(value).recordToolUsage(toolEntry, holder);
      expect(keySpend.userApiKeys.incrementSpend).toHaveBeenCalledWith('key1', 7, expect.any(String));
    });

    it('meters nothing for a turn with no API key', async () => {
      const { value, keySpend } = withKeySpend(orgFor());
      const payer = resolveChatPayer(value);
      await payer.recordTextUsage({ ...textEntry, apiKeyId: undefined }, holder);
      await payer.recordToolUsage({ ...toolEntry, apiKeyId: undefined }, holder);
      expect(keySpend.userApiKeys.incrementSpend).not.toHaveBeenCalled();
    });

    it('records the ledger row without metering when no meter is wired', async () => {
      const { value } = deps(orgFor());
      const payer = resolveChatPayer(value);
      await expect(payer.recordTextUsage(textEntry, holder)).resolves.toBeUndefined();
      await expect(payer.recordToolUsage(toolEntry, holder)).resolves.toBeUndefined();
    });

    it('does not fail a settled turn when the meter write fails', async () => {
      const { value, keySpend } = withKeySpend(orgFor());
      keySpend.userApiKeys.incrementSpend.mockRejectedValue(new Error('db down'));
      await expect(resolveChatPayer(value).recordTextUsage(textEntry, holder)).resolves.toBeUndefined();
    });
  });
});

describe('ledger rows without a credit store', () => {
  it('fail loudly rather than drop the row', async () => {
    const { value } = deps(null);
    const payer = resolveChatPayer({ ...value, db: { ...value.db, creditTransactions: undefined } });
    await expect(payer.recordTextUsage(textEntry, null)).rejects.toThrow(/Credit transactions are not available/);
    await expect(payer.recordToolUsage(toolEntry, null)).rejects.toThrow(/Credit transactions are not available/);
  });
});

describe('cheap-lane platform payer', () => {
  const refusal = { message: 'budget spent', code: 'insufficient_credits' as const };
  const cheapLaneBudget = { reserve: vi.fn().mockResolvedValue({ refused: true, refusal }) };

  it('pays for the user, passing the budget refusal on, but never for an organization', async () => {
    const { value } = deps(null);
    const payer = resolveChatPayer({ ...value, cheapLaneBudget });
    expect(payer.kind).toBe('platform');
    await expect(payer.checkCanAfford({ requiredCredits: 20, capCheckCredits: 40 }, vi.fn())).resolves.toEqual(refusal);
    expect(resolveChatPayer({ ...value, organization: { id: 'org1' } as never, cheapLaneBudget }).kind).toBe(
      'organization'
    );
  });
});

describe('admin assistant platform payer', () => {
  const ownSession = { surface: ADMIN_ASSISTANT_SURFACE, userId: 'user1' };
  const admin = { id: 'user1', isAdmin: true };
  const budget = (plan: AdminAssistantBudgetPlan | null = null) =>
    ({ open: vi.fn().mockResolvedValue(plan) }) satisfies AdminAssistantBudget;
  const hold = () => ({
    refused: false as const,
    holdUsd: 0.06,
    settle: vi.fn().mockResolvedValue(undefined),
    release: vi.fn().mockResolvedValue(undefined),
    abandon: vi.fn().mockResolvedValue(undefined),
  });
  const plan = (reserved: Awaited<ReturnType<AdminAssistantBudgetPlan['reserve']>>) =>
    ({ model: 'cheap-model', reserve: vi.fn().mockResolvedValue(reserved) }) satisfies AdminAssistantBudgetPlan;
  const credits = (usd: number) => usd * CREDITS_PER_USD_COST;

  it('opens the budget only for an admin on their own admin assistant session', async () => {
    const open = plan(hold());
    const host = budget(open);
    await expect(openAdminAssistantBudget({ session: ownSession, user: admin, budget: host })).resolves.toBe(open);
    expect(host.open).toHaveBeenCalledWith({ userId: 'user1' });
  });

  it.each([
    ['a non-admin forging the surface', ownSession, { id: 'user1', isAdmin: false }],
    ['an admin on another surface', { surface: 'chat', userId: 'user1' }, admin],
    ["an admin on someone else's assistant session", { surface: ADMIN_ASSISTANT_SURFACE, userId: 'user2' }, admin],
  ])('bills %s normally and never asks the budget', async (_case, session, requester) => {
    const host = budget(plan(hold()));
    const opened = await openAdminAssistantBudget({ session, user: requester, budget: host });
    expect(opened).toBeNull();
    expect(host.open).not.toHaveBeenCalled();
    // No plan means the ordinary payer: personal credits, refused at 0 like any other user.
    const { value } = deps(null);
    value.user.currentCredits = 0;
    const payer = resolveChatPayer({ ...value, adminAssistantBudget: opened });
    expect(payer.kind).toBe('user');
    expect(payer.balance()).toBe(0);
  });

  it('bills the admin as usual when the host has no budget or the platform does not pay', async () => {
    await expect(openAdminAssistantBudget({ session: ownSession, user: admin, budget: undefined })).resolves.toBeNull();
    await expect(
      openAdminAssistantBudget({ session: ownSession, user: admin, budget: budget(null) })
    ).resolves.toBeNull();
  });

  it("holds the budget, never the admin's credits, and refuses on a refused budget", async () => {
    const { value, users } = deps(null);
    const refused = plan({ refused: true, limit: 'actor_daily', resetsAt: new Date('2026-12-02T10:30:00Z') });
    const payer = resolveChatPayer({ ...value, adminAssistantBudget: refused });
    expect(payer.kind).toBe('platform');
    const refusal = await payer.checkCanAfford({ requiredCredits: 20, capCheckCredits: 40 }, vi.fn());
    expect(refusal).toEqual({
      code: 'admin_ai_budget_exhausted',
      message: 'Your daily admin assistant budget is used up. It resets at 2026-12-02 10:30 UTC.',
    });
    expect(refused.reserve).toHaveBeenCalledWith({
      minimumUsd: 20 / CREDITS_PER_USD_COST,
      preferredUsd: (40 / CREDITS_PER_USD_COST) * PLATFORM_HOLD_ROUNDS,
    });
    expect(users.incrementCredits).not.toHaveBeenCalled();
  });

  it('runs the turn on a virtual balance of the hold and settles the actual cost once', async () => {
    const { value, users } = deps(null);
    const held = hold();
    const payer = resolveChatPayer({ ...value, adminAssistantBudget: plan(held) });
    await expect(payer.checkCanAfford({ requiredCredits: 20, capCheckCredits: 40 }, vi.fn())).resolves.toBeNull();
    expect(payer.balance()).toBe(credits(0.06));
    await expect(payer.holdCredits(20)).resolves.toEqual({ currentCredits: credits(0.06) - 20 });
    await payer.recordTextUsage({ ...textEntry, credits: 30 }, null);
    await payer.releaseHold('abandoned');
    expect(held.settle).toHaveBeenCalledTimes(1);
    expect(held.settle).toHaveBeenCalledWith({
      costUsd: 30 / CREDITS_PER_USD_COST,
      model: 'model-a',
      inputTokens: 100,
      outputTokens: 50,
      sessionId: 'session1',
      questId: 'quest1',
    });
    expect(held.release).not.toHaveBeenCalled();
    expect(users.incrementCredits).not.toHaveBeenCalled();
    expect(creditServiceMocks.deductCreditsWithOrgSupport).not.toHaveBeenCalled();
    expect(creditServiceMocks.subtractCredits).not.toHaveBeenCalled();
  });

  it('releases the hold on a refund and then has nothing to settle', async () => {
    const { value } = deps(null);
    const held = hold();
    const payer = resolveChatPayer({ ...value, adminAssistantBudget: plan(held) });
    await payer.checkCanAfford({ requiredCredits: 20, capCheckCredits: 40 }, vi.fn());
    await payer.holdCredits(20);
    await payer.returnHeldCredits();
    await Promise.all([payer.releaseHold('unspent'), payer.releaseHold('unspent')]);
    expect(held.release).toHaveBeenCalledTimes(1);
    expect(held.abandon).not.toHaveBeenCalled();
    const warn = vi.fn();
    const late = resolveChatPayer({
      ...value,
      logger: { warn } as unknown as ILogger,
      adminAssistantBudget: plan(held),
    });
    await late.recordTextUsage(textEntry, null);
    expect(warn).toHaveBeenCalled();
    expect(held.settle).not.toHaveBeenCalled();
  });

  it('keeps the whole hold when a provider call may have run and the turn never settles', async () => {
    const { value } = deps(null);
    const held = hold();
    const warn = vi.fn();
    const payer = resolveChatPayer({
      ...value,
      logger: { warn } as unknown as ILogger,
      adminAssistantBudget: plan(held),
    });
    await payer.checkCanAfford({ requiredCredits: 20, capCheckCredits: 40 }, vi.fn());
    await Promise.all([payer.releaseHold('abandoned'), payer.releaseHold('unspent')]);
    expect(held.abandon).toHaveBeenCalledTimes(1);
    expect(held.release).not.toHaveBeenCalled();
    // A run that reaches settlement after the caller gave up finds no hold: its cost is the kept hold.
    await payer.recordTextUsage(textEntry, null);
    expect(warn).toHaveBeenCalled();
    expect(held.settle).not.toHaveBeenCalled();
  });

  it('settles the tool credits handed over before the text row', async () => {
    const { value } = deps(null);
    const held = hold();
    const payer = resolveChatPayer({ ...value, adminAssistantBudget: plan(held) });
    await payer.checkCanAfford({ requiredCredits: 20, capCheckCredits: 40 }, vi.fn());
    await payer.recordToolUsage({ ...toolEntry, credits: 12 }, null);
    await payer.recordTextUsage({ ...textEntry, credits: 0 }, null);
    expect(held.settle).toHaveBeenCalledWith(expect.objectContaining({ costUsd: 12 / CREDITS_PER_USD_COST }));
  });

  it('says a limit is below one turn rather than used up', () => {
    expect(
      buildAdminAiBudgetRefusalMessage({
        limit: 'actor_daily',
        resetsAt: new Date('2026-12-05T05:05:00Z'),
        belowOneTurn: { limitUsd: 0.1, turnUsd: 0.3412 },
      })
    ).toBe(
      'Your daily admin assistant budget ($0.10) is below what one turn can cost (up to $0.34). Raise it in the admin AI settings (adminAiConfig) to use the assistant.'
    );
  });

  it('names a limit configured to 0 instead of a reset time', () => {
    expect(buildAdminAiBudgetRefusalMessage({ limit: 'monthly', resetsAt: null })).toBe(
      'The monthly admin AI budget is used up: it is set to 0 in the admin AI settings (adminAiConfig). Raise it there to use the assistant.'
    );
  });
});

describe.each([
  { kind: 'user' as const, ownerId: 'user1' },
  { kind: 'organization' as const, ownerId: 'org1' },
])('a $kind credit hold', ({ kind, ownerId }) => {
  const arrange = () => {
    const base = deps(kind === 'organization' ? organization() : null);
    const incrementCredits =
      kind === 'organization' ? base.organizations.incrementCredits : base.users.incrementCredits;
    return { ...base, payer: resolveChatPayer(base.value), incrementCredits };
  };

  it('is returned at once, and only once, when it applied but its reply was lost', async () => {
    const { payer, incrementCredits, chatCreditHolds } = arrange();
    chatCreditHolds.loseNextReply();

    await expect(payer.holdCredits(40)).rejects.toThrow('connection timed out');
    await payer.returnHeldCredits();

    expect(incrementCredits.mock.calls).toEqual([
      [ownerId, -40],
      [ownerId, 40],
    ]);
    expect(chatCreditHolds.openCount()).toBe(0);
  });

  it('is not refunded when it never applied', async () => {
    const { payer, incrementCredits } = arrange();
    incrementCredits.mockRejectedValueOnce(new Error('connection timed out'));

    await expect(payer.holdCredits(40)).rejects.toThrow('connection timed out');
    await payer.returnHeldCredits();

    expect(incrementCredits.mock.calls).toEqual([[ownerId, -40]]);
  });

  it('stays open for the sweep, and rethrows the first error, when returning it fails too', async () => {
    const { payer, incrementCredits, chatCreditHolds } = arrange();
    chatCreditHolds.loseNextReply();
    incrementCredits.mockResolvedValueOnce(holder).mockRejectedValueOnce(new Error('still down'));

    await expect(payer.holdCredits(40)).rejects.toThrow('connection timed out');

    expect(chatCreditHolds.openCount()).toBe(1);
  });

  it('is closed by a settlement that moves nothing, so the sweep cannot return it', async () => {
    const { payer, incrementCredits, chatCreditHolds } = arrange();
    await payer.holdCredits(40);

    await expect(payer.settleHeldCredits(40, 0)).resolves.toBeNull();

    expect(incrementCredits).toHaveBeenCalledTimes(1);
    expect(chatCreditHolds.openCount()).toBe(0);
  });

  it('charges the turn in full when the sweep returned the hold first', async () => {
    const { payer, incrementCredits, chatCreditHolds } = arrange();
    await payer.holdCredits(40);
    chatCreditHolds.sweep();

    await payer.settleHeldCredits(30, 10);

    expect(incrementCredits).toHaveBeenLastCalledWith(ownerId, -30);
  });

  it('can still be returned after a failed settlement', async () => {
    const { payer, incrementCredits } = arrange();
    await payer.holdCredits(40);
    incrementCredits.mockRejectedValueOnce(new Error('settle failed'));

    await expect(payer.settleHeldCredits(30, 10)).rejects.toThrow('settle failed');
    await payer.returnHeldCredits();

    expect(incrementCredits).toHaveBeenLastCalledWith(ownerId, 40);
  });

  it('can be kept as the charge after a failed settlement, so nothing returns it', async () => {
    const { payer, incrementCredits, chatCreditHolds } = arrange();
    await payer.holdCredits(40);
    incrementCredits.mockRejectedValueOnce(new Error('settle failed'));
    await expect(payer.settleHeldCredits(30, 10)).rejects.toThrow('settle failed');

    await payer.keepHeldCredits();
    await payer.returnHeldCredits();

    // The hold and the failed settlement only.
    expect(incrementCredits).toHaveBeenCalledTimes(2);
    expect(chatCreditHolds.openCount()).toBe(0);
  });

  it('charges in full a turn that settles after its hold was returned', async () => {
    const { payer, incrementCredits } = arrange();
    await payer.holdCredits(40);
    await payer.returnHeldCredits();

    await payer.settleHeldCredits(30, -30);

    expect(incrementCredits).toHaveBeenLastCalledWith(ownerId, -30);
  });
});
