import { randomUUID } from 'node:crypto';
import {
  ConflictError,
  CreditHolderType,
  NotFoundError,
  type AdminGearClaim,
  type AdminGearClaims,
  type ICreditTransaction,
} from '@bike4mind/common';
import { withTransaction } from '@bike4mind/db-core';
import { Logger } from '@bike4mind/observability';
import { User, userRepository } from '@bike4mind/database/models/auth/UserModel';
import { creditTransactionRepository } from '@bike4mind/database/models/billing/CreditTransactionModel';
import {
  heldCreditRewardRepository,
  type HeldCreditReward,
} from '@bike4mind/database/models/billing/HeldCreditRewardModel';
import { gearPromotionRepository } from '@bike4mind/database/models/content/GearPromotionModel';
import { gearPromotionEarningRepository } from '@bike4mind/database/models/content/GearPromotionEarningModel';
import { signupProtection } from '@bike4mind/server-utils/auth/signupProtection';
import { refundSignupGrantDraw } from '@bike4mind/services/userService/signupGrantBudget';
import { GEAR_KEYS, type GearKey } from '@client/lib/gears/keys';
import { GEAR_PRESENTATION } from '@client/lib/gears/presentation';
import { gearTxId } from './catalog';
import { gearPromoTxId } from './promotions';

/**
 * An admin's reset of one user's claim of one gear reward or campaign bonus, so the claim can be made
 * again, and the list of claims it works from. The reverse of pages/api/gears/claim.ts and promotionClaim.ts.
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

/** Owed and not yet paid; a paused row is a blocked account's. */
const isQueued = (held: HeldCreditReward) => held.status === 'held' || held.status === 'paused';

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
    if (!paid && !(held && isQueued(held))) return null;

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

const parseResetTxId = (userId: string, transactionId: string) => {
  const [kind, key] = transactionId.slice(resetTxPrefix(userId).length).split(':');
  return { kind: kind as GearClaimItem['kind'], key };
};

const byTransactionId = <T extends { transactionId?: string }>(rows: T[]) =>
  new Map(rows.flatMap(row => (row.transactionId ? [[row.transactionId, row] as const] : [])));

/**
 * The user's claims, newest first, one row per item: its live claim, else its latest reset one. `actorBlock` is
 * why this admin may not reset this user's claims at all, shown ahead of any reason of the claim's own.
 */
export async function listGearClaims(
  userId: string,
  { balance, actorBlock }: { balance: number; actorBlock: string | null }
): Promise<AdminGearClaims> {
  const promotions = await gearPromotionRepository.find({ status: { $ne: 'draft' } });
  const promotionTitles = new Map(promotions.map(({ key, title }) => [key, title]));
  const items: GearClaimItem[] = [
    ...GEAR_KEYS.map(key => ({ kind: 'gear' as const, key })),
    ...promotions.map(({ key }) => ({ kind: 'promotion' as const, key })),
  ];
  const transactionIds = items.map(item => claimTxId(userId, item));
  const [paidRows, heldRows, resetPaidRows, resetHeldRows] = await Promise.all([
    creditTransactionRepository.findByTransactionIds(transactionIds),
    heldCreditRewardRepository.findByTransactionIds(transactionIds),
    creditTransactionRepository.findByTransactionIdPrefix(resetTxPrefix(userId)),
    heldCreditRewardRepository.findByTransactionIdPrefix(resetTxPrefix(userId)),
  ]);
  const paidById = byTransactionId([...paidRows, ...resetPaidRows] as (ICreditTransaction & {
    transactionId?: string;
    createdAt: Date;
  })[]);
  const heldById = byTransactionId([...heldRows, ...resetHeldRows]);

  const titleOf = (kind: GearClaimItem['kind'], key: string) =>
    kind === 'gear' ? `Gear: ${GEAR_PRESENTATION[key as GearKey]?.title ?? key}` : promotionTitles.get(key) || key;
  const toClaim = (transactionId: string, kind: GearClaimItem['kind'], key: string, isReset: boolean) => {
    const paid = paidById.get(transactionId);
    const held = heldById.get(transactionId);
    if (!paid && !(held && (isReset || isQueued(held)))) return null;
    const credits = paid?.credits ?? held?.credits ?? 0;
    // A queued claim was made when it was held, not when the release paid it.
    const claimedAt = new Date(held?.heldAt ?? paid!.createdAt).toISOString();
    const status = isReset ? ('reset' as const) : paid ? ('paid' as const) : ('queued' as const);
    const ownBlock = status === 'paid' && balance < credits ? balanceTooLow(balance, credits) : null;
    const blockedReason = status === 'reset' ? null : (actorBlock ?? ownBlock);
    return {
      kind,
      key,
      title: titleOf(kind, key),
      credits,
      status,
      claimedAt,
      resettable: status !== 'reset' && blockedReason === null,
      blockedReason,
    };
  };

  const newestFirst = (a: AdminGearClaim, b: AdminGearClaim) => b.claimedAt.localeCompare(a.claimedAt);
  const live = items.flatMap((item, i) => toClaim(transactionIds[i], item.kind, item.key, false) ?? []);
  const reset = [
    ...new Set([...resetPaidRows, ...resetHeldRows].map(row => (row as { transactionId: string }).transactionId)),
  ]
    .flatMap(id => {
      const { kind, key } = parseResetTxId(userId, id);
      return toClaim(id, kind, key, true) ?? [];
    })
    .sort(newestFirst);
  const byItem = new Map<string, AdminGearClaim>();
  for (const claim of [...live, ...reset]) {
    const id = `${claim.kind}:${claim.key}`;
    if (!byItem.has(id)) byItem.set(id, claim);
  }
  return { claims: [...byItem.values()].sort(newestFirst) };
}
