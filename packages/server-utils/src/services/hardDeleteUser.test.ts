import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  findUser: vi.fn(),
  deleteUser: vi.fn(),
  readGrants: vi.fn(),
  readCustomers: vi.fn(),
  cancelSubscriptions: vi.fn(),
  purge: vi.fn(),
  recordErasure: vi.fn(),
  order: [] as string[],
}));
vi.mock('@bike4mind/database', () => ({
  activityCounterFence: { retire: vi.fn() },
  deleteFeedbackAiForUser: vi.fn().mockResolvedValue(undefined),
  deleteOrgAlertsForUser: vi.fn().mockResolvedValue(undefined),
  eraseOrganizationRetentionForUser: vi.fn().mockResolvedValue(undefined),
  FeedbackNoteModel: { deleteMany: vi.fn().mockResolvedValue({ deletedCount: 0 }) },
  userRepository: { findById: h.findUser, delete: h.deleteUser },
  erasureRecordRepository: { record: h.recordErasure },
  withTransaction: async (callback: () => Promise<unknown>) => callback(),
}));
vi.mock('../billing/cancelAccountSubscriptions', () => ({
  cancelAccountSubscriptions: h.cancelSubscriptions,
  readAccountSubscriptionCustomerIds: h.readCustomers,
  NO_SUBSCRIPTIONS_CANCELED: { canceled: [], failed: [] },
  SINGLE_USER_CANCEL_BUDGET_MS: 30_000,
}));
vi.mock('./purgeDeletedUserData', () => ({
  readUserIntegrationGrants: h.readGrants,
  purgeDeletedUserData: h.purge,
}));
vi.mock('../dataSubject/subjectErasureExecutor', () => ({
  SubjectErasureExecutor: class {
    async run() {}
  },
}));
vi.mock('../analytics/signupEvents', () => ({ emitBillingEvent: vi.fn() }));
vi.mock('../analytics/billingEventDetails', () => ({ wholeDaysBetween: vi.fn() }));
vi.mock('../analytics/resolveUserType', () => ({ resolveUserType: vi.fn() }));
vi.mock('../privacy/erasureHash', () => ({
  erasureIdHash: (id: string) => `hash:${id}`,
  erasureKeyId: () => 'key-1',
  erasurePseudonym: () => null,
}));
vi.mock('../analytics/pseudonymize', () => ({ pseudonymizeUserId: vi.fn() }));

import { PLATFORM_LAKES_SYSTEM_USER_ID } from '@bike4mind/common';
import { hardDeleteUser, type HardDeleteContext } from './hardDeleteUser';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const context: HardDeleteContext = {
  deletedBy: 'user-1',
  initiatedBy: 'self',
  logger,
};
const runDelete = (overrides: Partial<HardDeleteContext> = {}) =>
  hardDeleteUser('user-1', { ...context, ...overrides }, users => users.delete('user-1'));

beforeEach(() => {
  vi.resetAllMocks();
  h.order.length = 0;
  h.findUser.mockResolvedValue(null);
  h.readGrants.mockResolvedValue(null);
  h.readCustomers.mockResolvedValue(['cus_captured']);
  h.deleteUser.mockImplementation(async () => {
    h.order.push('delete');
  });
  h.cancelSubscriptions.mockImplementation(async () => {
    h.order.push('cancel');
    return { canceled: ['sub_1'], failed: [] };
  });
  h.purge.mockImplementation(async () => {
    h.order.push('purge');
  });
});

describe('hardDeleteUser erasure record', () => {
  it('records the hash-only erasure after the row goes, with the initiator', async () => {
    h.recordErasure.mockImplementation(async () => {
      h.order.push('record');
    });
    await runDelete({ initiatedBy: 'admin' });
    expect(h.order.slice(0, 3)).toEqual(['cancel', 'delete', 'record']);
    const input = h.recordErasure.mock.calls[0][0];
    expect(input).toMatchObject({ idHash: 'hash:user-1', keyId: 'key-1', pseudonym: null, initiatedBy: 'admin' });
    expect(JSON.stringify(input).replace('hash:user-1', '')).not.toContain('user-1');
  });

  it('aborts the delete without purging when the record cannot be written', async () => {
    h.recordErasure.mockRejectedValue(new Error('record failed'));
    await expect(runDelete()).rejects.toThrow('record failed');
    expect(h.purge).not.toHaveBeenCalled();
  });
});

describe('hardDeleteUser guarded self-serve purge', () => {
  it('does not cancel restored subscriptions when the due-date assertion aborts deletion', async () => {
    await expect(
      runDelete({
        assertInTransaction: async () => {
          throw new Error('deletion cancelled');
        },
      })
    ).rejects.toThrow('deletion cancelled');

    expect(h.readCustomers).toHaveBeenCalledWith('user-1');
    expect(h.deleteUser).not.toHaveBeenCalled();
    expect(h.cancelSubscriptions).not.toHaveBeenCalled();
    expect(h.purge).not.toHaveBeenCalled();
  });

  it('cancels using captured customers only after the guarded delete commits', async () => {
    await expect(runDelete()).resolves.toMatchObject({ subscriptionCancellation: { canceled: ['sub_1'], failed: [] } });

    expect(h.order).toEqual(['delete', 'cancel', 'purge']);
    expect(h.cancelSubscriptions).toHaveBeenCalledWith(
      { userId: 'user-1', reason: 'account_deleted', customerIds: ['cus_captured'], deadline: expect.any(Number) },
      logger
    );
  });

  it('does not cancel when the database delete fails', async () => {
    h.deleteUser.mockRejectedValue(new Error('delete failed'));

    await expect(runDelete()).rejects.toThrow('delete failed');
    expect(h.cancelSubscriptions).not.toHaveBeenCalled();
    expect(h.purge).not.toHaveBeenCalled();
  });

  it('still purges a committed delete if cancellation unexpectedly throws', async () => {
    h.cancelSubscriptions.mockRejectedValue(new Error('unexpected cancellation error'));

    await expect(runDelete()).rejects.toThrow('unexpected cancellation error');
    expect(h.purge).toHaveBeenCalledWith('user-1', { deletedBy: 'user-1', logger, integrationGrants: null });
  });

  it('runs the admin assertion before the subscription cancel, and cancels nothing when it throws', async () => {
    await expect(
      runDelete({
        initiatedBy: 'admin',
        assertInTransaction: async () => {
          throw new Error('no longer an admin');
        },
      })
    ).rejects.toThrow('no longer an admin');

    expect(h.cancelSubscriptions).not.toHaveBeenCalled();
    expect(h.deleteUser).not.toHaveBeenCalled();
  });

  it('re-runs the admin assertion inside the transaction after the cancel', async () => {
    const assertInTransaction = vi.fn(async () => {
      h.order.push('assert');
    });
    await runDelete({ initiatedBy: 'admin', assertInTransaction });

    expect(h.order).toEqual(['assert', 'cancel', 'assert', 'delete', 'purge']);
  });

  it('keeps admin cancellation before deletion by default', async () => {
    await runDelete({ initiatedBy: 'admin' });

    expect(h.order).toEqual(['cancel', 'delete', 'purge']);
    expect(h.readCustomers).not.toHaveBeenCalled();
    expect(h.cancelSubscriptions).toHaveBeenCalledWith(
      { userId: 'user-1', reason: 'account_deleted', deadline: expect.any(Number) },
      logger
    );
  });
});

describe('hardDeleteUser platform principal guard', () => {
  it('refuses to delete the platform lakes system user', async () => {
    const commit = vi.fn();
    await expect(hardDeleteUser(PLATFORM_LAKES_SYSTEM_USER_ID, context, commit)).rejects.toThrow('cannot be deleted');
    expect(commit).not.toHaveBeenCalled();
    expect(h.cancelSubscriptions).not.toHaveBeenCalled();
  });
});
