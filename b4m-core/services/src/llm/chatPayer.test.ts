import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CreditHolderType,
  getMemberCreditPeriodStart,
  type ICreditHolder,
  type ICreditHolderMethods,
  type ICreditTransactionRepository,
  type IOrganizationDocument,
  type IOrganizationRepository,
  type IUserDocument,
} from '@bike4mind/common';
import type { ILogger } from '@bike4mind/observability';
import type { NewAccountSpendCapAdapters } from '../creditService';
import { resolveChatPayer, type ChatPayerDeps } from './chatPayer';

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
  const logger = {} as ILogger;
  const value: ChatPayerDeps = {
    user: user(),
    organization: org,
    db: { users, organizations, creditTransactions, newAccountSpendCap },
    logger,
  };
  return { value, users, organizations, creditTransactions, newAccountSpendCap, logger };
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
    await expect(resolveChatPayer(value).incrementCredits(-40)).resolves.toBe(holder);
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
    expect(refusal).toBe('Spend cap reached');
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
    await resolveChatPayer(value).incrementCredits(25);
    expect(organizations.incrementCredits).toHaveBeenCalledWith('org1', 25);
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
    expect(refusal).toContain('Test Org');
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

describe('ledger rows without a credit store', () => {
  it('fail loudly rather than drop the row', async () => {
    const { value } = deps(null);
    const payer = resolveChatPayer({ ...value, db: { ...value.db, creditTransactions: undefined } });
    await expect(payer.recordTextUsage(textEntry, null)).rejects.toThrow(/Credit transactions are not available/);
    await expect(payer.recordToolUsage(toolEntry, null)).rejects.toThrow(/Credit transactions are not available/);
  });
});
