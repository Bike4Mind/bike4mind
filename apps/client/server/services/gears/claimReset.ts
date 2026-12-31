import { randomUUID } from 'node:crypto';
import {
  ConflictError,
  CreditHolderType,
  NotFoundError,
  type AdminGearClaim,
  type AdminGearClaimResetResult,
  type AdminGearClaims,
  type ICreditLotDocument,
  type ICreditTransaction,
} from '@bike4mind/common';
import { withTransaction } from '@bike4mind/db-core';
import { Logger } from '@bike4mind/observability';
import { User, userRepository } from '@bike4mind/database/models/auth/UserModel';
import { creditLotRepository } from '@bike4mind/database/models/billing/CreditLotModel';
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
  /** The part of a paid claim the expiry sweep had already removed; absent when none. */
  creditsExpired?: number;
  /** What a queued claim would have paid. */
  creditsCancelled?: number;
  /** No credit lot was found for a paid claim, so any part that had expired could not be left out. */
  creditLotMissing?: true;
  resetId: string;
  /** The ledger row that took the credits back; absent when nothing was debited. */
  creditTransactionId?: string;
}

const claimTxId = (userId: string, item: GearClaimItem) =>
  item.kind === 'gear' ? gearTxId(userId, item.key) : gearPromoTxId(item.key, userId);

// Must not start with a claim's own prefix: the grant audit script and the queued-bonus count select by those.
const resetTxPrefix = (userId: string) => `gear-claim-reset:${userId}:`;

const formatCredits = (credits: number) => credits.toLocaleString('en-US');

const balanceTooLow = (balance: number, debit: number, expired: number) => {
  const due = expired
    ? `${formatCredits(debit)} credits of this claim that did not expire`
    : `${formatCredits(debit)} credits this claim paid`;
  return `Balance is ${formatCredits(balance)}, below the ${due}. Adjust credits first, then reset.`;
};

type PaidClaim = ICreditTransaction & { id: string; transactionId?: string; createdAt: Date };
interface ClaimLot {
  lot: ICreditLotDocument;
  /** Credits of the lot the expiry sweep already took off the balance. */
  expired: number;
}

/** For lots that do not name their ledger row: addCredits stamps the lot right after the payout commits. */
const LOT_STAMP_WINDOW_MS = 60_000;

/**
 * The credit lot behind each paid claim, by ledger row id. An older lot does not name its ledger row, so it is
 * matched by amount and time, one lot per claim: a gear and its bonus often pay the same amount together. Pass
 * every live paid claim of the user, so the list and a reset pair them alike. A claim whose lot was never stamped
 * is absent.
 */
async function findClaimLots(userId: string, paidClaims: PaidClaim[]): Promise<Map<string, ClaimLot>> {
  const found = new Map<string, ClaimLot>();
  if (paidClaims.length === 0) return found;
  const byAge = (a: { createdAt: Date }, b: { createdAt: Date }) => a.createdAt.getTime() - b.createdAt.getTime();
  const lots = await creditLotRepository.findByOwner(userId, CreditHolderType.User);
  const named = new Map(
    lots.flatMap(lot => (lot.creditTransactionId ? [[lot.creditTransactionId, lot] as const] : []))
  );
  // A lot that names another row, or has a stripeRef, belongs to another grant or to a claim already reset.
  const free = lots.filter(lot => lot.source === 'promo' && !lot.stripeRef && !lot.creditTransactionId).sort(byAge);
  for (const paid of [...paidClaims].sort(byAge)) {
    const own = named.get(String(paid.id));
    if (own) {
      found.set(paid.id, { lot: own, expired: 0 });
      continue;
    }
    const index = free.findIndex(lot => {
      const delay = lot.createdAt.getTime() - paid.createdAt.getTime();
      return lot.amount === paid.credits && delay >= 0 && delay <= LOT_STAMP_WINDOW_MS;
    });
    if (index >= 0) found.set(paid.id, { lot: free.splice(index, 1)[0], expired: 0 });
  }
  const settled = [...found.values()].filter(({ lot }) => lot.settledAt);
  const expired = await creditTransactionRepository.expiredCreditsByLot(
    userId,
    CreditHolderType.User,
    settled.map(({ lot }) => lot.id)
  );
  for (const claimLot of settled) claimLot.expired = Math.min(claimLot.lot.amount, expired.get(claimLot.lot.id) ?? 0);
  return found;
}

/** Every item a user can have claimed, disabled gears and ended promotions included. */
async function loadClaimItems() {
  const promotions = await gearPromotionRepository.find({ status: { $ne: 'draft' } });
  const items: GearClaimItem[] = [
    ...GEAR_KEYS.map(key => ({ kind: 'gear' as const, key })),
    ...promotions.map(({ key }) => ({ kind: 'promotion' as const, key })),
  ];
  return { items, promotionTitles: new Map(promotions.map(({ key, title }) => [key, title])) };
}

/** Owed and not yet paid; a paused row is a blocked account's. */
const isQueued = (held: HeldCreditReward) => held.status === 'held' || held.status === 'paused';

/** Un-counts the claim from the promotion's totals and the person's campaign earnings. */
async function releaseReservations(promotionKey: string, userId: string, credits: number, isStaff: boolean) {
  const promotion = await gearPromotionRepository.findByKey(promotionKey);
  if (!promotion) {
    Logger.globalInstance.warn('[gear-claim-reset] Promotion no longer exists; its totals were not lowered', {
      promotionKey,
      userId,
    });
    return;
  }
  await gearPromotionRepository.release(String(promotion._id), credits, isStaff);
  await gearPromotionEarningRepository.release(promotion.campaignRef, userId, credits);
}

/**
 * Takes back what the claim credited, less what already expired, and frees its transactionId, in one
 * transaction with `audit`: if any part fails, `audit` included, nothing changes. A claim never made, or
 * already reset, is `nothing_to_reset` and is not audited. Throws ConflictError when the balance does not
 * cover the debit.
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
}): Promise<AdminGearClaimResetResult> {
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

    const { items } = await loadClaimItems();
    const paidClaims = (await creditTransactionRepository.findByTransactionIds([
      ...new Set([transactionId, ...items.map(other => claimTxId(userId, other))]),
    ])) as PaidClaim[];
    const paid = paidClaims.find(claim => claim.transactionId === transactionId);
    const [held] = await heldCreditRewardRepository.findByTransactionIds([transactionId]);
    if (!paid && !(held && isQueued(held))) return null;

    const claimLot = paid && (await findClaimLots(userId, paidClaims)).get(paid.id);
    const creditLotMissing = !!paid && paid.credits > 0 && !claimLot;
    if (creditLotMissing)
      Logger.globalInstance.warn('[gear-claim-reset] No credit lot found for the claim; taking it back in full', {
        userId,
        transactionId,
      });
    const expired = claimLot?.expired ?? 0;
    const debit = (paid?.credits ?? 0) - expired;
    let creditTransactionId: string | undefined;
    if (paid) {
      if (debit > 0) {
        if (!(await userRepository.decrementCreditsIfCovered(userId, debit)))
          throw new ConflictError(balanceTooLow(balance, debit, expired));
        const reversal = await creditTransactionRepository.createTransaction('generic_deduct', {
          ownerId: userId,
          ownerType: CreditHolderType.User,
          credits: -debit,
          reason: 'gear_claim_reset',
          description: `Reset ${item.kind === 'gear' ? 'gear reward' : 'campaign bonus'} claim: ${item.key}`,
          metadata: {
            originalTransactionId: String(paid.id),
            resetId,
            actorId,
            note: reason,
            ...(expired && { expiredCredits: expired }),
          },
        });
        if (!reversal) throw new Error('The gear claim reversal was not written to the ledger');
        creditTransactionId = String(reversal.id);
      }
      if (claimLot) {
        // What is left is what expired. Left whole, the lot's own expiry would later take credits of another lot.
        // Naming the row keeps an older lot from being paired with another claim of the same amount.
        const updated = await creditLotRepository.update({
          id: claimLot.lot.id,
          amount: expired,
          consumedAssigned: Math.min(claimLot.lot.consumedAssigned, expired),
          creditTransactionId: String(paid.id),
        });
        if (!updated) throw new Error('The gear claim credit lot was not reduced');
      }
      await creditTransactionRepository.rekeyTransaction(transactionId, resetTransactionId);
    }
    // Also after a payout: a row left at the claim's id makes payCreditReward refuse the next claim.
    if (held) await heldCreditRewardRepository.rekeyForReset(transactionId, resetTransactionId);

    if (item.kind === 'promotion') {
      // A queued bonus was counted in full when claimed, even if the credit cap later let less of it land.
      // Expired credits count too: the promotion paid them.
      const counted = held?.credits ?? paid?.credits ?? 0;
      const metadata = held?.metadata ?? (paid as { metadata?: Record<string, unknown> } | undefined)?.metadata;
      await releaseReservations(item.key, userId, counted, metadata?.staffAtClaim === true);
    }

    const was: 'paid' | 'queued' = paid ? 'paid' : 'queued';
    const outcome = { was, creditsTakenBack: debit, ...(expired && { creditsExpired: expired }) };
    await audit({
      ...outcome,
      ...(!paid && held && { creditsCancelled: held.credits }),
      resetId,
      ...(creditLotMissing && { creditLotMissing: true as const }),
      ...(creditTransactionId && { creditTransactionId }),
    });
    return { ...outcome, balance: balance - debit, paid };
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
  const { items, promotionTitles } = await loadClaimItems();
  const transactionIds = items.map(item => claimTxId(userId, item));
  const [paidRows, heldRows, resetPaidRows, resetHeldRows] = await Promise.all([
    creditTransactionRepository.findByTransactionIds(transactionIds),
    heldCreditRewardRepository.findByTransactionIds(transactionIds),
    creditTransactionRepository.findByTransactionIdPrefix(resetTxPrefix(userId)),
    heldCreditRewardRepository.findByTransactionIdPrefix(resetTxPrefix(userId)),
  ]);
  const paidById = byTransactionId([...paidRows, ...resetPaidRows] as PaidClaim[]);
  const lots = await findClaimLots(userId, paidRows as PaidClaim[]);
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
    const expired = (status === 'paid' && paid && lots.get(paid.id)?.expired) || 0;
    const debit = credits - expired;
    const ownBlock = status === 'paid' && balance < debit ? balanceTooLow(balance, debit, expired) : null;
    const blockedReason = status === 'reset' ? null : (actorBlock ?? ownBlock);
    return {
      kind,
      key,
      title: titleOf(kind, key),
      credits,
      ...(expired && { expiredCredits: expired }),
      status,
      claimedAt,
      resettable: status !== 'reset' && blockedReason === null,
      blockedReason,
    };
  };

  const newestFirst = (a: AdminGearClaim, b: AdminGearClaim) => b.claimedAt.localeCompare(a.claimedAt);
  const live = items.flatMap((item, i) => toClaim(transactionIds[i], item.kind, item.key, false) ?? []);
  const reset = [...new Set([...paidById.keys(), ...heldById.keys()])]
    .filter(id => id.startsWith(resetTxPrefix(userId)))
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
