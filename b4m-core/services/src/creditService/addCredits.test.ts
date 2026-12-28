import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  addCredits,
  addCreditsWithLedgerRow,
  AddCreditsAdapters,
  AddCreditsParameters,
  DuplicateCreditTransactionError,
} from './addCredits';
import {
  CreditBalanceCapExceededError,
  ICreditHolder,
  ICreditHolderCappedIncrement,
  ICreditHolderMethods,
  IUserOwnedAgentCredits,
  CreditHolderType,
  CreditPurchaseStatus,
  USER_CREDIT_BALANCE_CAP,
  ORG_CREDIT_BALANCE_CAP,
} from '@bike4mind/common';
import { BadRequestError } from '@bike4mind/utils';
import { createMockCreditTransactionRepository } from '../__tests__/utils/testUtils';
import { MockedObject } from 'vitest';

vi.mock('@bike4mind/db-core', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/db-core')>()),
  withTransaction: <T>(fn: () => Promise<T>) => fn(),
}));

describe('creditService - addCredits', () => {
  // Mock credit holder responses
  const mockUser: ICreditHolder = {
    id: 'user1',
    currentCredits: 200,
  } as ICreditHolder;

  const mockOrganization: ICreditHolder = {
    id: 'org1',
    currentCredits: 600,
  } as ICreditHolder;

  // Mock adapters
  let mockAdapters: AddCreditsAdapters;
  let mockCreditHolderMethods: MockedObject<ICreditHolderMethods>;
  let mockCreditTransactionRepo: ReturnType<typeof createMockCreditTransactionRepository>;

  beforeEach(() => {
    vi.resetAllMocks();

    mockCreditHolderMethods = vi.mocked({
      incrementCredits: vi.fn(),
    });
    mockCreditTransactionRepo = createMockCreditTransactionRepository();
    // The repo returns the created row (null only for an idempotent duplicate).
    mockCreditTransactionRepo.createTransaction.mockResolvedValue({ id: 'tx-default' } as never);

    mockAdapters = {
      db: {
        creditTransactions: mockCreditTransactionRepo,
      },
      creditHolderMethods: mockCreditHolderMethods,
      balanceCap: 'exempt',
    };
  });

  describe('purchase transactions', () => {
    it('should add credits to user for purchase transaction', async () => {
      mockCreditHolderMethods.incrementCredits.mockResolvedValue(mockUser);

      const parameters: AddCreditsParameters = {
        type: 'purchase',
        ownerId: 'user1',
        ownerType: CreditHolderType.User,
        credits: 100,
        description: 'Credit purchase',
        status: CreditPurchaseStatus.Completed,
        stripePaymentIntentId: 'pi_123',
        packageId: 'pkg_123',
        amount: 1000,
        userId: 'user1',
      };

      const result = await addCredits(parameters, mockAdapters);

      expect(result).toEqual(mockUser);
      expect(mockCreditHolderMethods.incrementCredits).toHaveBeenCalledWith('user1', 100, {
        updateLastCreditsPurchasedAt: true,
      });
      expect(mockCreditTransactionRepo.createTransaction).toHaveBeenCalledWith('purchase', {
        ownerId: 'user1',
        ownerType: CreditHolderType.User,
        credits: 100,
        description: 'Credit purchase',
        metadata: undefined,
        status: CreditPurchaseStatus.Completed,
        stripePaymentIntentId: 'pi_123',
        packageId: 'pkg_123',
        amount: 1000,
        userId: 'user1',
      });
    });

    it('should add credits to organization for purchase transaction', async () => {
      mockCreditHolderMethods.incrementCredits.mockResolvedValue(mockOrganization);

      const parameters: AddCreditsParameters = {
        type: 'purchase',
        ownerId: 'org1',
        ownerType: CreditHolderType.Organization,
        credits: 100,
        status: CreditPurchaseStatus.Completed,
        stripePaymentIntentId: 'pi_456',
        packageId: 'pkg_456',
        amount: 1000,
      };

      const result = await addCredits(parameters, mockAdapters);

      expect(result).toEqual(mockOrganization);
      expect(mockCreditHolderMethods.incrementCredits).toHaveBeenCalledWith('org1', 100, {
        updateLastCreditsPurchasedAt: true,
      });
      expect(mockCreditTransactionRepo.createTransaction).toHaveBeenCalledWith('purchase', {
        ownerId: 'org1',
        ownerType: CreditHolderType.Organization,
        credits: 100,
        description: 'Credit purchase',
        metadata: undefined,
        status: CreditPurchaseStatus.Completed,
        stripePaymentIntentId: 'pi_456',
        packageId: 'pkg_456',
        amount: 1000,
        userId: undefined,
      });
    });

    it('should throw BadRequestError when credit update fails', async () => {
      mockCreditHolderMethods.incrementCredits.mockResolvedValue(null);

      const parameters: AddCreditsParameters = {
        type: 'purchase',
        ownerId: 'nonexistent',
        ownerType: CreditHolderType.User,
        credits: 100,
        status: CreditPurchaseStatus.Completed,
        stripePaymentIntentId: 'pi_123',
        packageId: 'pkg_123',
        amount: 1000,
      };

      await expect(addCredits(parameters, mockAdapters)).rejects.toThrow(
        new BadRequestError('Failed to update credits')
      );
    });
  });

  describe('subscription transactions', () => {
    it('should add credits to user for subscription transaction', async () => {
      mockCreditHolderMethods.incrementCredits.mockResolvedValue(mockUser);

      const parameters: AddCreditsParameters = {
        type: 'subscription',
        ownerId: 'user1',
        ownerType: CreditHolderType.User,
        credits: 150,
        description: 'Monthly subscription credits',
        metadata: { subscriptionId: 'sub_123' },
      };

      const result = await addCredits(parameters, mockAdapters);

      expect(result).toEqual(mockUser);
      expect(mockCreditHolderMethods.incrementCredits).toHaveBeenCalledWith('user1', 150, {
        updateLastCreditsPurchasedAt: false,
      });
      expect(mockCreditTransactionRepo.createTransaction).toHaveBeenCalledWith('subscription', {
        ownerId: 'user1',
        ownerType: CreditHolderType.User,
        credits: 150,
        description: 'Monthly subscription credits',
        metadata: { subscriptionId: 'sub_123' },
      });
    });

    it('should use default description for subscription when not provided', async () => {
      mockCreditHolderMethods.incrementCredits.mockResolvedValue(mockUser);

      const parameters: AddCreditsParameters = {
        type: 'subscription',
        ownerId: 'user1',
        ownerType: CreditHolderType.User,
        credits: 100,
      };

      await addCredits(parameters, mockAdapters);

      expect(mockCreditTransactionRepo.createTransaction).toHaveBeenCalledWith('subscription', {
        ownerId: 'user1',
        ownerType: CreditHolderType.User,
        credits: 100,
        description: 'Subscription credit allocation',
        metadata: undefined,
      });
    });
  });

  describe('generic_add transactions', () => {
    it('should add credits to user for generic_add transaction', async () => {
      mockCreditHolderMethods.incrementCredits.mockResolvedValue(mockUser);

      const parameters: AddCreditsParameters = {
        type: 'generic_add',
        ownerId: 'user1',
        ownerType: CreditHolderType.User,
        credits: 50,
        description: 'Admin credit bonus',
        reason: 'customer_support',
        metadata: { adminId: 'admin123' },
        userId: 'user1',
      };

      const result = await addCredits(parameters, mockAdapters);

      expect(result).toEqual(mockUser);
      expect(mockCreditHolderMethods.incrementCredits).toHaveBeenCalledWith('user1', 50, {
        updateLastCreditsPurchasedAt: false,
      });
      expect(mockCreditTransactionRepo.createTransaction).toHaveBeenCalledWith('generic_add', {
        ownerId: 'user1',
        ownerType: CreditHolderType.User,
        credits: 50,
        description: 'Admin credit bonus',
        metadata: { adminId: 'admin123' },
        reason: 'customer_support',
        userId: 'user1',
      });
    });

    it.each([
      ['missing', undefined],
      ['blank', '   '],
    ])('rejects a generic_add with a %s description instead of writing an unlabelled grant', async (_, description) => {
      const parameters = {
        type: 'generic_add',
        ownerId: 'user1',
        ownerType: CreditHolderType.User,
        credits: 25,
        reason: 'promotion',
        description,
      } as unknown as AddCreditsParameters;

      await expect(addCredits(parameters, mockAdapters)).rejects.toThrow();
      expect(mockCreditTransactionRepo.createTransaction).not.toHaveBeenCalled();
      expect(mockCreditHolderMethods.incrementCredits).not.toHaveBeenCalled();
    });

    it('should pass transactionId to createTransaction for Zod passthrough verification', async () => {
      mockCreditHolderMethods.incrementCredits.mockResolvedValue(mockUser);

      const parameters: AddCreditsParameters = {
        type: 'generic_add',
        description: 'Test grant',
        ownerId: 'user1',
        ownerType: CreditHolderType.User,
        credits: 100,
        transactionId: 'completion-refund:run-abc-123',
      };

      await addCredits(parameters, mockAdapters);

      expect(mockCreditTransactionRepo.createTransaction).toHaveBeenCalledWith(
        'generic_add',
        expect.objectContaining({ transactionId: 'completion-refund:run-abc-123' })
      );
    });
  });

  describe('received_credit transactions', () => {
    it('should add credits to user for received_credit transaction', async () => {
      mockCreditHolderMethods.incrementCredits.mockResolvedValue(mockUser);

      const parameters: AddCreditsParameters = {
        type: 'received_credit',
        ownerId: 'user1',
        ownerType: CreditHolderType.User,
        credits: 75,
        description: 'Credits from friend',
        senderId: 'user2',
        senderType: CreditHolderType.User,
        metadata: { transferId: 'transfer123' },
      };

      const result = await addCredits(parameters, mockAdapters);

      expect(result).toEqual(mockUser);
      expect(mockCreditHolderMethods.incrementCredits).toHaveBeenCalledWith('user1', 75, {
        updateLastCreditsPurchasedAt: false,
      });
      expect(mockCreditTransactionRepo.createTransaction).toHaveBeenCalledWith('received_credit', {
        ownerId: 'user1',
        ownerType: CreditHolderType.User,
        credits: 75,
        description: 'Credits from friend',
        metadata: { transferId: 'transfer123' },
        senderId: 'user2',
        senderType: CreditHolderType.User,
      });
    });

    it('should use default description for received_credit when not provided', async () => {
      mockCreditHolderMethods.incrementCredits.mockResolvedValue(mockUser);

      const parameters: AddCreditsParameters = {
        type: 'received_credit',
        ownerId: 'user1',
        ownerType: CreditHolderType.User,
        credits: 50,
        senderId: 'org1',
        senderType: CreditHolderType.Organization,
      };

      await addCredits(parameters, mockAdapters);

      expect(mockCreditTransactionRepo.createTransaction).toHaveBeenCalledWith('received_credit', {
        ownerId: 'user1',
        ownerType: CreditHolderType.User,
        credits: 50,
        description: 'Received credit',
        metadata: undefined,
        senderId: 'org1',
        senderType: CreditHolderType.Organization,
      });
    });
  });

  describe('parameter validation', () => {
    it('should validate and secure parameters using Zod schema', async () => {
      mockCreditHolderMethods.incrementCredits.mockResolvedValue(mockUser);

      const parameters = {
        type: 'subscription',
        ownerId: 'user1',
        ownerType: CreditHolderType.User,
        credits: 50,
        // @ts-ignore - Adding extra parameter to test validation
        extraField: 'should be ignored',
      } as AddCreditsParameters;

      await addCredits(parameters, mockAdapters);

      expect(mockCreditTransactionRepo.createTransaction).toHaveBeenCalledWith(
        'subscription',
        expect.not.objectContaining({
          extraField: 'should be ignored',
        })
      );
    });

    it('should handle metadata correctly', async () => {
      mockCreditHolderMethods.incrementCredits.mockResolvedValue(mockOrganization);

      const metadata = {
        source: 'api',
        campaignId: 'camp123',
        notes: 'Promotional credits',
      };

      const parameters: AddCreditsParameters = {
        type: 'generic_add',
        description: 'Test grant',
        ownerId: 'org1',
        ownerType: CreditHolderType.Organization,
        credits: 100,
        reason: 'promotion',
        metadata,
      };

      await addCredits(parameters, mockAdapters);

      expect(mockCreditTransactionRepo.createTransaction).toHaveBeenCalledWith('generic_add', {
        ownerId: 'org1',
        ownerType: CreditHolderType.Organization,
        credits: 100,
        description: 'Test grant',
        metadata,
        reason: 'promotion',
        userId: undefined,
      });
    });
  });

  describe('idempotency (transaction written before balance increment)', () => {
    it('writes the transaction record BEFORE incrementing the balance', async () => {
      mockCreditHolderMethods.incrementCredits.mockResolvedValue(mockUser);

      const parameters: AddCreditsParameters = {
        type: 'generic_add',
        description: 'Test grant',
        ownerId: 'user1',
        ownerType: CreditHolderType.User,
        credits: 100,
        transactionId: 'reservation-refund:run-1',
      };

      await addCredits(parameters, mockAdapters);

      const createOrder = mockCreditTransactionRepo.createTransaction.mock.invocationCallOrder[0];
      const incrementOrder = mockCreditHolderMethods.incrementCredits.mock.invocationCallOrder[0];
      expect(createOrder).toBeLessThan(incrementOrder);
    });

    it('does not credit the balance on a duplicate transactionId (createTransaction returns null)', async () => {
      // Repo swallows the E11000 on transactionId and returns null for the dup.
      // The dup path fetches the holder via a net-zero increment - never the real amount.
      mockCreditTransactionRepo.createTransaction.mockResolvedValue(null);
      mockCreditHolderMethods.incrementCredits.mockResolvedValue(mockUser);

      const parameters: AddCreditsParameters = {
        type: 'generic_add',
        description: 'Test grant',
        ownerId: 'user1',
        ownerType: CreditHolderType.User,
        credits: 100,
        transactionId: 'reservation-refund:run-1',
      };

      const result = await addCredits(parameters, mockAdapters);

      expect(result).toEqual(mockUser);
      // Balance untouched: increment called with 0, never with the credit amount.
      expect(mockCreditHolderMethods.incrementCredits).toHaveBeenCalledTimes(1);
      expect(mockCreditHolderMethods.incrementCredits).toHaveBeenCalledWith('user1', 0);
      expect(mockCreditHolderMethods.incrementCredits).not.toHaveBeenCalledWith('user1', 100, expect.anything());
    });

    it('raises instead of re-reading the holder when the caller asked duplicates to fail', async () => {
      // An in-transaction caller cannot absorb the net-zero increment: the duplicate write already
      // aborted the session, so any further operation there is a transient retry loop.
      mockCreditTransactionRepo.createTransaction.mockResolvedValue(null);

      const parameters: AddCreditsParameters = {
        type: 'generic_add',
        description: 'Test grant',
        ownerId: 'user1',
        ownerType: CreditHolderType.User,
        credits: 100,
        transactionId: 'reservation-refund:run-1',
      };

      await expect(addCredits(parameters, { ...mockAdapters, duplicateTransactionId: 'throw' })).rejects.toBeInstanceOf(
        DuplicateCreditTransactionError
      );
      expect(mockCreditHolderMethods.incrementCredits).not.toHaveBeenCalled();
    });

    it('does NOT increment when a non-transactionId E11000 is rethrown (e.g. stripePaymentIntentId)', async () => {
      mockCreditTransactionRepo.createTransaction.mockRejectedValue(
        Object.assign(new Error('E11000 duplicate key'), {
          code: 11000,
          keyPattern: { stripePaymentIntentId: 1 },
        })
      );

      const parameters: AddCreditsParameters = {
        type: 'purchase',
        ownerId: 'user1',
        ownerType: CreditHolderType.User,
        credits: 100,
        status: CreditPurchaseStatus.Completed,
        stripePaymentIntentId: 'pi_dup',
        packageId: 'pkg_1',
        amount: 1000,
      };

      await expect(addCredits(parameters, mockAdapters)).rejects.toMatchObject({ code: 11000 });
      expect(mockCreditHolderMethods.incrementCredits).not.toHaveBeenCalled();
    });

    it('throws if the holder cannot be loaded on the idempotent dup path', async () => {
      mockCreditTransactionRepo.createTransaction.mockResolvedValue(null);
      mockCreditHolderMethods.incrementCredits.mockResolvedValue(null);

      const parameters: AddCreditsParameters = {
        type: 'generic_add',
        description: 'Test grant',
        ownerId: 'ghost',
        ownerType: CreditHolderType.User,
        credits: 100,
        transactionId: 'reservation-refund:run-2',
      };

      await expect(addCredits(parameters, mockAdapters)).rejects.toThrow(BadRequestError);
      // Only the net-zero fetch was attempted; the real credit amount was never applied.
      expect(mockCreditHolderMethods.incrementCredits).not.toHaveBeenCalledWith('ghost', 100, expect.anything());
    });
  });

  describe('addCreditsWithLedgerRow', () => {
    const parameters: AddCreditsParameters = {
      type: 'generic_add',
      ownerId: 'user1',
      ownerType: CreditHolderType.User,
      credits: 100,
      description: 'Admin grant',
    };

    it('returns the holder and the id of the ledger row it wrote', async () => {
      mockCreditTransactionRepo.createTransaction.mockResolvedValue({ id: 'tx-abc' } as never);
      mockCreditHolderMethods.incrementCredits.mockResolvedValue(mockUser);

      const result = await addCreditsWithLedgerRow(parameters, mockAdapters);

      expect(result).toEqual({ creditHolder: mockUser, creditTransactionId: 'tx-abc', creditsAdded: 100 });
    });

    it('returns an undefined row id on the idempotent duplicate path', async () => {
      mockCreditTransactionRepo.createTransaction.mockResolvedValue(null);
      mockCreditHolderMethods.incrementCredits.mockResolvedValue(mockUser);

      const result = await addCreditsWithLedgerRow({ ...parameters, transactionId: 'dup-1' }, mockAdapters);

      expect(result).toEqual({ creditHolder: mockUser, creditTransactionId: undefined, creditsAdded: 0 });
    });

    it('addCredits still returns just the holder', async () => {
      mockCreditTransactionRepo.createTransaction.mockResolvedValue({ id: 'tx-abc' } as never);
      mockCreditHolderMethods.incrementCredits.mockResolvedValue(mockUser);

      await expect(addCredits(parameters, mockAdapters)).resolves.toBe(mockUser);
    });
  });

  describe('credit lot stamping', () => {
    it('stamps a lot when a creditLots adapter is provided', async () => {
      mockCreditHolderMethods.incrementCredits.mockResolvedValue(mockUser);
      const mockCreditLotCreate = vi.fn().mockResolvedValue({ id: 'lot1' });

      const parameters: AddCreditsParameters = {
        type: 'purchase',
        ownerId: 'user1',
        ownerType: CreditHolderType.User,
        credits: 100,
        status: CreditPurchaseStatus.Completed,
        stripePaymentIntentId: 'pi_123',
        packageId: 'pkg_123',
        amount: 1000,
      };

      await addCredits(parameters, {
        ...mockAdapters,
        db: { ...mockAdapters.db, creditLots: { create: mockCreditLotCreate } as any }, // eslint-disable-line @typescript-eslint/no-explicit-any
      });

      expect(mockCreditLotCreate).toHaveBeenCalledWith(
        expect.objectContaining({ ownerId: 'user1', source: 'pack', amount: 100, stripeRef: 'pi_123' })
      );
    });

    it('stamps the lot funding override for an admin-comped subscription', async () => {
      mockCreditHolderMethods.incrementCredits.mockResolvedValue(mockUser);
      const mockCreditLotCreate = vi.fn().mockResolvedValue({ id: 'lot1' });

      const parameters: AddCreditsParameters = {
        type: 'subscription',
        ownerId: 'user1',
        ownerType: CreditHolderType.User,
        credits: 150,
        description: 'Admin-granted subscription credits',
        metadata: { subscriptionId: 'sub_123' },
      };

      await addCredits(parameters, {
        ...mockAdapters,
        db: { ...mockAdapters.db, creditLots: { create: mockCreditLotCreate } as any }, // eslint-disable-line @typescript-eslint/no-explicit-any
        lotFundingSource: 'granted',
      });

      expect(mockCreditLotCreate).toHaveBeenCalledWith(
        expect.objectContaining({ source: 'subscription', fundingSource: 'granted', amount: 150 })
      );
    });

    it('stamps the lotRef adapter option when the grant has no payment intent', async () => {
      mockCreditHolderMethods.incrementCredits.mockResolvedValue(mockUser);
      const mockCreditLotCreate = vi.fn().mockResolvedValue({ id: 'lot1' });

      await addCredits(
        {
          type: 'generic_add',
          ownerId: 'user1',
          ownerType: CreditHolderType.User,
          credits: 100,
          transactionId: 'promo:1',
          reason: 'promo',
          description: 'Promo grant',
        } as AddCreditsParameters,
        {
          ...mockAdapters,
          db: { ...mockAdapters.db, creditLots: { create: mockCreditLotCreate } as any }, // eslint-disable-line @typescript-eslint/no-explicit-any
          lotRef: 'promo:1',
        }
      );

      expect(mockCreditLotCreate).toHaveBeenCalledWith(
        expect.objectContaining({ source: 'promo', amount: 100, stripeRef: 'promo:1' })
      );
    });

    it('does not stamp a lot when no creditLots adapter is provided (leaves the grant unstamped)', async () => {
      mockCreditHolderMethods.incrementCredits.mockResolvedValue(mockUser);

      const parameters: AddCreditsParameters = {
        type: 'generic_add',
        description: 'Test grant',
        ownerId: 'user1',
        ownerType: CreditHolderType.User,
        credits: 50,
      };

      // mockAdapters.db has no creditLots key - should not throw, should not attempt to stamp.
      await expect(addCredits(parameters, mockAdapters)).resolves.toEqual(mockUser);
    });

    it('does not stamp a lot on the idempotent duplicate-transactionId path', async () => {
      mockCreditTransactionRepo.createTransaction.mockResolvedValue(null);
      mockCreditHolderMethods.incrementCredits.mockResolvedValue(mockUser);
      const mockCreditLotCreate = vi.fn().mockResolvedValue({ id: 'lot1' });

      const parameters: AddCreditsParameters = {
        type: 'generic_add',
        description: 'Test grant',
        ownerId: 'user1',
        ownerType: CreditHolderType.User,
        credits: 100,
        transactionId: 'reservation-refund:run-1',
      };

      await addCredits(parameters, {
        ...mockAdapters,
        db: { ...mockAdapters.db, creditLots: { create: mockCreditLotCreate } as any }, // eslint-disable-line @typescript-eslint/no-explicit-any
      });

      expect(mockCreditLotCreate).not.toHaveBeenCalled();
    });
  });

  describe('error handling', () => {
    it('should handle database errors gracefully', async () => {
      mockCreditHolderMethods.incrementCredits.mockResolvedValue(mockUser);
      mockCreditTransactionRepo.createTransaction.mockRejectedValue(new Error('Database connection failed'));

      const parameters: AddCreditsParameters = {
        type: 'subscription',
        ownerId: 'user1',
        ownerType: CreditHolderType.User,
        credits: 50,
      };

      await expect(addCredits(parameters, mockAdapters)).rejects.toThrow('Database connection failed');
    });

    it('should handle transaction creation errors', async () => {
      mockCreditHolderMethods.incrementCredits.mockResolvedValue(mockUser);
      mockCreditTransactionRepo.createTransaction.mockRejectedValue(new Error('Transaction creation failed'));

      const parameters: AddCreditsParameters = {
        type: 'subscription',
        ownerId: 'user1',
        ownerType: CreditHolderType.User,
        credits: 50,
      };

      await expect(addCredits(parameters, mockAdapters)).rejects.toThrow('Transaction creation failed');
    });
  });

  describe('balance cap', () => {
    const grant: AddCreditsParameters = {
      type: 'generic_add',
      ownerId: 'user1',
      ownerType: CreditHolderType.User,
      credits: 100,
      reason: 'referral_reward',
      description: 'Referral reward',
      transactionId: 'referral:1',
    };
    let capped: MockedObject<ICreditHolderMethods & ICreditHolderCappedIncrement & IUserOwnedAgentCredits>;

    beforeEach(() => {
      capped = vi.mocked({ incrementCredits: vi.fn(), incrementCreditsCapped: vi.fn(), ownedAgentCredits: vi.fn() });
      capped.ownedAgentCredits.mockResolvedValue(0);
    });

    const enforced = (onBalanceCapExceeded?: 'clamp' | 'refuse'): AddCreditsAdapters => ({
      ...mockAdapters,
      creditHolderMethods: capped,
      balanceCap: 'enforce',
      ...(onBalanceCapExceeded ? { onBalanceCapExceeded } : {}),
    });

    it('adds through the capped writer at the holder cap and leaves an unclamped row alone', async () => {
      capped.incrementCreditsCapped.mockResolvedValue({ holder: mockUser, creditsAdded: 100, balanceBefore: 100 });

      const result = await addCreditsWithLedgerRow(grant, enforced());

      expect(capped.incrementCreditsCapped).toHaveBeenCalledWith('user1', 100, USER_CREDIT_BALANCE_CAP, {
        mode: 'clamp',
        updateLastCreditsPurchasedAt: false,
      });
      expect(capped.incrementCredits).not.toHaveBeenCalled();
      expect(mockCreditTransactionRepo.update).not.toHaveBeenCalled();
      expect(result).toEqual({ creditHolder: mockUser, creditTransactionId: 'tx-default', creditsAdded: 100 });
    });

    it('uses the organization cap for an organization', async () => {
      capped.incrementCreditsCapped.mockResolvedValue({
        holder: mockOrganization,
        creditsAdded: 100,
        balanceBefore: 0,
      });

      await addCreditsWithLedgerRow(
        { ...grant, ownerId: 'org1', ownerType: CreditHolderType.Organization },
        enforced()
      );

      expect(capped.incrementCreditsCapped).toHaveBeenCalledWith(
        'org1',
        100,
        ORG_CREDIT_BALANCE_CAP,
        expect.objectContaining({ mode: 'clamp' })
      );
    });

    it('records the amount actually added, the requested amount and capped on a clamped row', async () => {
      capped.incrementCreditsCapped.mockResolvedValue({
        holder: { ...mockUser, currentCredits: USER_CREDIT_BALANCE_CAP } as ICreditHolder,
        creditsAdded: 40,
        balanceBefore: USER_CREDIT_BALANCE_CAP - 40,
      });

      const result = await addCreditsWithLedgerRow(grant, enforced());

      expect(mockCreditTransactionRepo.update).toHaveBeenCalledWith({
        id: 'tx-default',
        credits: 40,
        'metadata.requestedCredits': 100,
        'metadata.capped': true,
      });
      expect(result.creditsAdded).toBe(40);
    });

    it('stamps the lot with its ledger row, for the amount actually added, and none when nothing was added', async () => {
      const mockCreditLotCreate = vi.fn().mockResolvedValue({ id: 'lot1' });
      mockCreditTransactionRepo.createTransaction.mockResolvedValue({ id: 'tx-abc' } as never);
      const withLots = {
        ...enforced(),
        db: { ...mockAdapters.db, creditLots: { create: mockCreditLotCreate } as any }, // eslint-disable-line @typescript-eslint/no-explicit-any
      };
      capped.incrementCreditsCapped.mockResolvedValueOnce({ holder: mockUser, creditsAdded: 40, balanceBefore: 0 });
      await addCreditsWithLedgerRow(grant, withLots);
      expect(mockCreditLotCreate).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 40, creditTransactionId: 'tx-abc' })
      );

      mockCreditLotCreate.mockClear();
      capped.incrementCreditsCapped.mockResolvedValueOnce({
        holder: mockUser,
        creditsAdded: 0,
        balanceBefore: USER_CREDIT_BALANCE_CAP + 5,
      });
      await addCreditsWithLedgerRow(grant, withLots);
      expect(mockCreditLotCreate).not.toHaveBeenCalled();
    });

    it('refuses with the room left and writes no clamp when refusing', async () => {
      capped.incrementCreditsCapped.mockResolvedValue({
        holder: mockUser,
        creditsAdded: 0,
        balanceBefore: 1_600_000,
      });

      const refusal = addCreditsWithLedgerRow({ ...grant, credits: 100_000 }, enforced('refuse'));

      await expect(refusal).rejects.toBeInstanceOf(CreditBalanceCapExceededError);
      await expect(refusal).rejects.toThrow(
        "This user's balance is 1,600,000. The maximum is 1,666,667, so you can grant up to 66,667."
      );
      expect(capped.incrementCreditsCapped).toHaveBeenCalledWith(
        'user1',
        100_000,
        USER_CREDIT_BALANCE_CAP,
        expect.objectContaining({ mode: 'refuse' })
      );
      expect(mockCreditTransactionRepo.update).not.toHaveBeenCalled();
    });

    it('lowers a user cap by the credits their agents hold', async () => {
      capped.ownedAgentCredits.mockResolvedValue(1_000_000);
      capped.incrementCreditsCapped.mockResolvedValue({ holder: mockUser, creditsAdded: 100, balanceBefore: 100 });

      await addCreditsWithLedgerRow(grant, enforced());

      expect(capped.ownedAgentCredits).toHaveBeenCalledWith('user1');
      expect(capped.incrementCreditsCapped).toHaveBeenCalledWith(
        'user1',
        100,
        USER_CREDIT_BALANCE_CAP - 1_000_000,
        expect.objectContaining({ mode: 'clamp' })
      );
    });

    it('floors the cap at zero when agents hold more than the cap, so a clamped grant adds nothing', async () => {
      capped.ownedAgentCredits.mockResolvedValue(USER_CREDIT_BALANCE_CAP + 5_000);
      capped.incrementCreditsCapped.mockResolvedValue({ holder: mockUser, creditsAdded: 0, balanceBefore: 0 });

      const result = await addCreditsWithLedgerRow(grant, enforced());

      expect(capped.incrementCreditsCapped).toHaveBeenCalledWith('user1', 100, 0, expect.anything());
      expect(result.creditsAdded).toBe(0);
      expect(mockCreditTransactionRepo.update).toHaveBeenCalledWith(
        expect.objectContaining({ credits: 0, 'metadata.capped': true })
      );
    });

    it('refuses against balance plus agent credits and says what the agents hold', async () => {
      capped.ownedAgentCredits.mockResolvedValue(1_000_000);
      capped.incrementCreditsCapped.mockResolvedValue({ holder: mockUser, creditsAdded: 0, balanceBefore: 600_000 });

      const refusal = addCreditsWithLedgerRow({ ...grant, credits: 100_000 }, enforced('refuse'));

      await expect(refusal).rejects.toMatchObject({ balance: 600_000, heldCredits: 1_000_000 });
      await expect(refusal).rejects.toThrow(
        "This user's balance is 600,000, plus 1,000,000 held by their agents. The maximum is 1,666,667, so you can grant up to 66,667."
      );
    });

    it('behaves as before for a user with no agents', async () => {
      capped.incrementCreditsCapped.mockResolvedValue({ holder: mockUser, creditsAdded: 100, balanceBefore: 100 });

      await addCreditsWithLedgerRow(grant, enforced());

      expect(capped.incrementCreditsCapped).toHaveBeenCalledWith('user1', 100, USER_CREDIT_BALANCE_CAP, {
        mode: 'clamp',
        updateLastCreditsPurchasedAt: false,
      });
    });

    it('does not look up agent credits for an organization', async () => {
      capped.incrementCreditsCapped.mockResolvedValue({ holder: mockUser, creditsAdded: 100, balanceBefore: 100 });

      await addCreditsWithLedgerRow(
        { ...grant, ownerId: 'org1', ownerType: CreditHolderType.Organization },
        enforced()
      );

      expect(capped.ownedAgentCredits).not.toHaveBeenCalled();
      expect(capped.incrementCreditsCapped).toHaveBeenCalledWith(
        'org1',
        100,
        ORG_CREDIT_BALANCE_CAP,
        expect.anything()
      );
    });

    it('never caps an exempt addition', async () => {
      capped.incrementCredits.mockResolvedValue(mockUser);

      const result = await addCreditsWithLedgerRow(grant, { ...enforced(), balanceCap: 'exempt' });

      expect(capped.incrementCreditsCapped).not.toHaveBeenCalled();
      expect(capped.ownedAgentCredits).not.toHaveBeenCalled();
      expect(capped.incrementCredits).toHaveBeenCalledWith('user1', 100, { updateLastCreditsPurchasedAt: false });
      expect(result.creditsAdded).toBe(100);
    });

    it('rejects an enforced addition for an agent, which has no cap', async () => {
      await expect(
        addCreditsWithLedgerRow({ ...grant, ownerId: 'agent1', ownerType: CreditHolderType.Agent }, enforced())
      ).rejects.toThrow('Agent balances have no cap');
    });

    it('rejects an enforced addition when the holder cannot cap atomically', async () => {
      await expect(addCreditsWithLedgerRow(grant, { ...mockAdapters, balanceCap: 'enforce' })).rejects.toThrow(
        'An enforced addition needs incrementCreditsCapped'
      );
    });
  });
});
