import {
  CreditBalanceCapExceededError,
  type CreditBalanceCapMode,
  creditBalanceCapFor,
  creditBalanceCapNetOfHeld,
  CreditHolderType,
  GenericCreditAddTransaction,
  ICreditHolder,
  type ICreditHolderCappedIncrement,
  ICreditHolderMethods,
  type IUserOwnedAgentCredits,
  ICreditLotRepository,
  ICreditTransactionRepository,
  PurchaseTransaction,
  ReceivedCreditTransaction,
  SubscriptionCreditTransaction,
  UsageFundingSource,
  BadRequestError,
  secureParameters,
} from '@bike4mind/common';
import { markTransactionForRollback, runAfterCommit, withTransaction } from '@bike4mind/db-core';
import { Logger } from '@bike4mind/observability';
import { z } from 'zod';
import { callerTransactionSession } from '../userService/callerTransaction';
import { stampCreditLot } from './stampCreditLot';
import type { CreditLedgerWrite } from './ledgerWrite';

/** Raised when a replayed `transactionId` must fail rather than answer idempotently. */
export class DuplicateCreditTransactionError extends Error {
  constructor() {
    super('A credit transaction already exists for this transactionId');
    this.name = 'DuplicateCreditTransactionError';
  }
}

export interface AddCreditsAdapters {
  db: {
    creditTransactions: ICreditTransactionRepository;
    /**
     * Optional: when provided, addCredits stamps a dated-expiry CreditLot
     * for the grant (best-effort - see stampCreditLot). Omit to leave the
     * grant unstamped; the daily sweep's drift-tolerant clamp absorbs it.
     */
    creditLots?: ICreditLotRepository;
  };
  /**
   * incrementCreditsCapped is required for an enforced addition; the User and Organization repositories
   * have it. An enforced addition to a User also counts ownedAgentCredits (the User repository has it).
   */
  creditHolderMethods: ICreditHolderMethods & Partial<ICreditHolderCappedIncrement> & Partial<IUserOwnedAgentCredits>;
  /**
   * Required so every caller declares whether the account paid for these credits; see
   * CreditBalanceCapMode. An enforced addition never takes the balance past USER_CREDIT_BALANCE_CAP
   * or ORG_CREDIT_BALANCE_CAP; a user's cap also covers the credits their agents hold. Agents have no
   * cap, so an Agent owner must be 'exempt'.
   */
  balanceCap: CreditBalanceCapMode;
  /**
   * An enforced addition that does not fit: 'clamp' (default) adds what fits, records the requested
   * amount on the ledger row and logs; 'refuse' adds nothing and throws CreditBalanceCapExceededError,
   * rolling back the ledger row. Admin grants refuse, so the admin re-enters an amount that fits.
   */
  onBalanceCapExceeded?: 'clamp' | 'refuse';
  /**
   * Reference stamped on the grant's lot when the grant has no stripePaymentIntentId, so a later
   * clawback can find the lot (clawbackCreditLotsByStripeRef). Ignored when a payment intent is set.
   */
  lotRef?: string;
  /**
   * What a replayed `transactionId` does. 'return' (default) re-reads the holder with a net-zero
   * increment. 'throw' raises DuplicateCreditTransactionError. If the insert itself collides
   * inside a caller's transaction, either mode throws because that session can no longer commit.
   */
  duplicateTransactionId?: 'return' | 'throw';
  /**
   * Stamped on the grant's CreditLot when its type would misstate the funding, e.g. 'granted'
   * for an admin-comped subscription. See ICreditLot.fundingSource.
   */
  lotFundingSource?: UsageFundingSource;
}

/**
 * A `generic_add` row is otherwise indistinguishable from any other grant, so the writer must say
 * what it is: `reason` is the machine label (e.g. `signup_tranche`, `referral_reward`) and
 * `description` the human one shown in credit histories. `reason` stays optional only because an
 * overlay refund caller does not pass one yet; every in-repo producer does.
 */
const GenericCreditAddParameters = GenericCreditAddTransaction.omit({ createdAt: true, updatedAt: true }).extend({
  description: z.string().trim().min(1),
});

/**
 * Discriminated union for adding credits
 */
export const AddCreditsSchema = z.discriminatedUnion('type', [
  PurchaseTransaction.omit({ createdAt: true, updatedAt: true }),
  SubscriptionCreditTransaction.omit({ createdAt: true, updatedAt: true }),
  GenericCreditAddParameters,
  ReceivedCreditTransaction.omit({ createdAt: true, updatedAt: true }),
]);

export type AddCreditsParameters = z.infer<typeof AddCreditsSchema>;

/** `creditsAdded` is what reached the balance: less than requested when the balance cap clamped it, 0 on a replay. */
export type CreditGrantWrite = CreditLedgerWrite & { creditsAdded: number };

/**
 * The cap, the agent credits counted against it and the atomic writer for an enforced addition, or null
 * when the addition is uncapped. `holderCap` is what the holder's own balance may reach: the cap less
 * what a user's agents hold. The sum is read here, before the write, in the grant's transaction, so a
 * concurrent agent funding conflicts with the write and retries.
 */
async function enforcedCap(
  ownerId: string,
  ownerType: CreditHolderType,
  { balanceCap, creditHolderMethods }: Pick<AddCreditsAdapters, 'balanceCap' | 'creditHolderMethods'>
) {
  if (balanceCap === 'exempt') return null;
  const cap = creditBalanceCapFor(ownerType);
  if (cap === null) throw new Error(`${ownerType} balances have no cap; declare the addition exempt`);
  if (!creditHolderMethods.incrementCreditsCapped) throw new Error('An enforced addition needs incrementCreditsCapped');
  const heldCredits =
    ownerType === CreditHolderType.User ? ((await creditHolderMethods.ownedAgentCredits?.(ownerId)) ?? 0) : 0;
  return {
    cap,
    heldCredits,
    holderCap: creditBalanceCapNetOfHeld(cap, heldCredits),
    incrementCreditsCapped: creditHolderMethods.incrementCreditsCapped.bind(creditHolderMethods),
  };
}

async function writeCreditGrant(
  params: AddCreditsParameters,
  { db, creditHolderMethods, balanceCap, onBalanceCapExceeded = 'clamp' }: AddCreditsAdapters
): Promise<CreditGrantWrite> {
  const { ownerId, ownerType, credits, type, description, metadata } = params;

  // The ledger's unique keys gate the balance increment.
  let tx;
  if (type === 'purchase') {
    tx = await db.creditTransactions.createTransaction('purchase', {
      ownerId,
      ownerType,
      credits: Math.abs(credits),
      description: description || 'Credit purchase',
      metadata,
      status: params.status,
      stripePaymentIntentId: params.stripePaymentIntentId,
      packageId: params.packageId,
      amount: params.amount,
      // Backward compatibility
      userId: params.userId,
    });
  } else if (type === 'subscription') {
    tx = await db.creditTransactions.createTransaction('subscription', {
      ownerId,
      ownerType,
      credits: Math.abs(credits),
      description: description || 'Subscription credit allocation',
      metadata,
      stripePaymentIntentId: params.stripePaymentIntentId,
    });
  } else if (type === 'received_credit') {
    tx = await db.creditTransactions.createTransaction('received_credit', {
      ownerId,
      ownerType,
      credits: Math.abs(credits),
      senderId: params.senderId,
      senderType: params.senderType,
      description: description || 'Received credit',
      metadata,
    });
  } else {
    tx = await db.creditTransactions.createTransaction('generic_add', {
      ownerId,
      ownerType,
      credits: Math.abs(credits),
      description,
      metadata,
      reason: params.reason,
      transactionId: params.transactionId,
      // Backward compatibility
      userId: params.userId,
    });
  }

  if (tx === null) throw new DuplicateCreditTransactionError();

  const updateLastCreditsPurchasedAt = type === 'purchase';
  const capped = credits > 0 ? await enforcedCap(ownerId, ownerType, { balanceCap, creditHolderMethods }) : null;
  if (!capped) {
    const updatedEntity = await creditHolderMethods.incrementCredits(ownerId, credits, {
      updateLastCreditsPurchasedAt,
    });
    if (!updatedEntity) {
      throw new BadRequestError('Failed to update credits');
    }
    return { creditHolder: updatedEntity, creditTransactionId: tx.id, creditsAdded: credits };
  }

  const { cap, heldCredits, holderCap } = capped;
  const result = await capped.incrementCreditsCapped(ownerId, credits, holderCap, {
    mode: onBalanceCapExceeded,
    updateLastCreditsPurchasedAt,
  });
  if (!result) throw new BadRequestError('Failed to update credits');
  const { holder, creditsAdded, balanceBefore } = result;
  if (creditsAdded < credits) {
    // Thrown inside the grant's transaction, so the ledger row above rolls back with it.
    if (onBalanceCapExceeded === 'refuse') {
      throw new CreditBalanceCapExceededError({
        ownerType,
        ownerId,
        balance: balanceBefore,
        heldCredits,
        cap,
        requestedCredits: credits,
      });
    }
    await db.creditTransactions.update({
      id: tx.id,
      credits: creditsAdded,
      'metadata.requestedCredits': credits,
      'metadata.capped': true,
    });
    Logger.info('[CREDIT_BALANCE_CAP] Clamped an unpaid credit addition at the balance cap', {
      ownerId,
      ownerType,
      type,
      requestedCredits: credits,
      creditsAdded,
      balanceBefore,
      heldCredits,
      cap,
    });
  }
  return { creditHolder: holder, creditTransactionId: tx.id, creditsAdded };
}

async function loadIdempotentGrant(
  ownerId: string,
  creditHolderMethods: ICreditHolderMethods
): Promise<CreditGrantWrite> {
  const creditHolder = await creditHolderMethods.incrementCredits(ownerId, 0);
  if (!creditHolder) throw new BadRequestError('Failed to load credit holder for idempotent add');
  return { creditHolder, creditTransactionId: undefined, creditsAdded: 0 };
}

/**
 * Add credits to a User, Organization or Agent and write the matching CreditTransaction row in one
 * transaction: the caller's when one is open, else its own. Returns the holder, the id of the row
 * it wrote (undefined on an idempotent replay) and the credits that reached the balance.
 */
export async function addCreditsWithLedgerRow(
  parameters: AddCreditsParameters,
  adapters: AddCreditsAdapters
): Promise<CreditGrantWrite> {
  const params = secureParameters(parameters, AddCreditsSchema);
  const { ownerId, ownerType, type } = params;
  const { db, creditHolderMethods, duplicateTransactionId = 'return', lotRef, lotFundingSource } = adapters;
  const session = callerTransactionSession();

  // A duplicate-key insert would abort the caller's transaction even on an ordinary replay.
  if (
    session &&
    type === 'generic_add' &&
    params.transactionId !== undefined &&
    (await db.creditTransactions.findOne({ transactionId: params.transactionId }))
  ) {
    if (duplicateTransactionId === 'throw') throw new DuplicateCreditTransactionError();
    return loadIdempotentGrant(ownerId, creditHolderMethods);
  }

  let grant: CreditGrantWrite;
  try {
    const write = () => writeCreditGrant(params, adapters);
    grant = session ? await write() : await withTransaction(write);
  } catch (error) {
    if (session) {
      markTransactionForRollback(session, error);
    } else if (duplicateTransactionId === 'return' && error instanceof DuplicateCreditTransactionError) {
      return loadIdempotentGrant(ownerId, creditHolderMethods);
    }
    throw error;
  }

  const { creditLots } = db;
  if (creditLots && grant.creditsAdded !== 0) {
    const stamp = () =>
      stampCreditLot(
        {
          ownerId,
          ownerType,
          amount: Math.abs(grant.creditsAdded),
          grantType: type,
          stripeRef: ('stripePaymentIntentId' in params ? params.stripePaymentIntentId : undefined) ?? lotRef,
          creditTransactionId: grant.creditTransactionId && String(grant.creditTransactionId),
          fundingSource: lotFundingSource,
        },
        { db: { creditLots } }
      );
    if (!session || !runAfterCommit(session, `creditLot|${grant.creditTransactionId}`, stamp)) await stamp();
  }

  return grant;
}

/** addCredits for callers that need the ledger row id; see addCreditsWithLedgerRow. */
export async function addCredits(
  parameters: AddCreditsParameters,
  adapters: AddCreditsAdapters
): Promise<ICreditHolder> {
  const { creditHolder } = await addCreditsWithLedgerRow(parameters, adapters);
  return creditHolder;
}
