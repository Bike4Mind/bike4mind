import { randomUUID } from 'node:crypto';
import { ConflictError, CreditHolderType, NotFoundError } from '@bike4mind/common';
import { withTransaction } from '@bike4mind/db-core';
import { Logger } from '@bike4mind/observability';
import { User, userRepository } from '@bike4mind/database/models/auth/UserModel';
import { creditTransactionRepository } from '@bike4mind/database/models/billing/CreditTransactionModel';
import { heldCreditRewardRepository } from '@bike4mind/database/models/billing/HeldCreditRewardModel';
import { gearPromotionRepository } from '@bike4mind/database/models/content/GearPromotionModel';
import { gearPromotionEarningRepository } from '@bike4mind/database/models/content/GearPromotionEarningModel';
import { signupProtection } from '@bike4mind/server-utils/auth/signupProtection';
import { refundSignupGrantDraw } from '@bike4mind/services/userService/signupGrantBudget';
import type { GearKey } from '@client/lib/gears/keys';
import { gearTxId } from './catalog';
import { gearPromoTxId } from './promotions';

/**
 * An admin's reset of one user's claim of one gear reward or campaign bonus, so the claim can be made
 * again. The reverse of pages/api/gears/claim.ts and promotionClaim.ts.
 */

export type GearClaimItem = { kind: 'gear'; key: GearKey } | { kind: 'promotion'; key: string };

/** What the reset did, as the audit entry records it. */
export interface GearClaimResetRecord {
  was: 'paid' | 'queued';
  creditsTakenBack: number;
  resetId: string;
  /** The ledger row that took the credits back; absent when nothing was debited. */
  creditTransactionId?: string;
}

export type GearClaimResetResult =
  | { outcome: 'reset'; was: 'paid' | 'queued'; creditsTakenBack: number; balance: number }
  | { outcome: 'nothing_to_reset' };

const claimTxId = (userId: string, item: GearClaimItem) =>
  item.kind === 'gear' ? gearTxId(userId, item.key) : gearPromoTxId(item.key, userId);

// Must not start with a claim's own prefix: the grant audit script and the queued-bonus count select by those.
const resetTxPrefix = (userId: string) => `gear-claim-reset:${userId}:`;

const formatCredits = (credits: number) => credits.toLocaleString('en-US');

const balanceTooLow = (balance: number, credits: number) =>
  `Balance is ${formatCredits(balance)}, below the ${formatCredits(credits)} credits this claim paid. Adjust credits first, then reset.`;

/** Un-counts the claim from the promotion's totals and the person's campaign earnings. */
async function releaseReservations(promotionKey: string, userId: string, credits: number) {
  const promotion = await gearPromotionRepository.findByKey(promotionKey);
  if (!promotion) {
    Logger.globalInstance.warn('[gear-claim-reset] Promotion no longer exists; its totals were not lowered', {
      promotionKey,
      userId,
    });
    return;
  }
  await gearPromotionRepository.release(String(promotion._id), credits);
  await gearPromotionEarningRepository.release(promotion.campaignRef, userId, credits);
}

/**
 * Takes back what the claim credited and frees its transactionId, in one transaction with `audit`: if any
 * part fails, `audit` included, nothing changes. A claim never made, or already reset, is
 * `nothing_to_reset` and is not audited. Throws ConflictError when the balance does not cover the debit.
 */
export async function resetGearClaim({
  userId,
  item,
  actorId,
  reason,
  audit,
}: {
  userId: string;
  item: GearClaimItem;
  actorId: string;
  reason: string;
  /** Runs inside the transaction, which can retry, so it must only write to the database. */
  audit: (record: GearClaimResetRecord) => Promise<void>;
}): Promise<GearClaimResetResult> {
  const transactionId = claimTxId(userId, item);
  const resetId = randomUUID();
  const resetTransactionId = `${resetTxPrefix(userId)}${item.kind}:${item.key}:${resetId}`;

  const done = await withTransaction(async () => {
    // First write, as in payGearAndBonus: a claim or payout that moves this user's row conflicts here.
    const user = await User.findOneAndUpdate(
      { _id: userId },
      { $set: { updatedAt: new Date() } },
      { runValidators: true, returnDocument: 'after', projection: { currentCredits: 1 } }
    ).lean();
    if (!user) throw new NotFoundError('User not found');
    const balance = user.currentCredits ?? 0;

    const [paid] = await creditTransactionRepository.findByTransactionIds([transactionId]);
    const [held] = await heldCreditRewardRepository.findByTransactionIds([transactionId]);
    if (!paid && held?.status !== 'held' && held?.status !== 'paused') return null;

    const debit = paid?.credits ?? 0;
    let creditTransactionId: string | undefined;
    if (paid) {
      if (debit > 0) {
        if (!(await userRepository.decrementCreditsIfCovered(userId, debit)))
          throw new ConflictError(balanceTooLow(balance, debit));
        const reversal = await creditTransactionRepository.createTransaction('generic_deduct', {
          ownerId: userId,
          ownerType: CreditHolderType.User,
          credits: -debit,
          reason: 'gear_claim_reset',
          description: `Reset ${item.kind === 'gear' ? 'gear reward' : 'campaign bonus'} claim: ${item.key}`,
          metadata: { originalTransactionId: String(paid.id), resetId, actorId, note: reason },
        });
        if (!reversal) throw new Error('The gear claim reversal was not written to the ledger');
        creditTransactionId = String(reversal.id);
      }
      await creditTransactionRepository.rekeyTransaction(transactionId, resetTransactionId);
    }
    // Also after a payout: a row left at the claim's id makes payCreditReward refuse the next claim.
    if (held) await heldCreditRewardRepository.rekeyForReset(transactionId, resetTransactionId);

    if (item.kind === 'promotion') {
      // A queued bonus was counted in full when claimed, even if the credit cap later let less of it land.
      const counted = held && (!paid || held.status === 'paid') ? held.credits : debit;
      await releaseReservations(item.key, userId, counted);
    }

    const was: 'paid' | 'queued' = paid ? 'paid' : 'queued';
    await audit({ was, creditsTakenBack: debit, resetId, ...(creditTransactionId && { creditTransactionId }) });
    return { was, creditsTakenBack: debit, balance: balance - debit, paid };
  });
  if (!done) return { outcome: 'nothing_to_reset' };

  const { paid, ...result } = done;
  if (paid) {
    // The payout drew the full reward from the day's pool, before any clamp. Kept, the draw would queue a
    // same-day claim instead of paying it.
    const requested = (paid as { metadata?: { requestedCredits?: unknown } }).metadata?.requestedCredits;
    await refundSignupGrantDraw(
      { signupProtection },
      {
        pool: 'trickle',
        transactionId,
        amount: typeof requested === 'number' ? requested : paid.credits,
        drawnAt: new Date(paid.createdAt),
      }
    );
  }
  return { outcome: 'reset', ...result };
}
