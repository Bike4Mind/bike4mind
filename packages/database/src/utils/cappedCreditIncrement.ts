import type { Model } from 'mongoose';
import { cappedCreditAddition, creditBalanceCapRoom, type ICreditHolderCappedIncrement } from '@bike4mind/common';

type CappedIncrementOptions = Parameters<ICreditHolderCappedIncrement['incrementCreditsCapped']>[3];

/**
 * Shared body of the User and Organization incrementCreditsCapped. The pipeline reads the balance and
 * writes the capped sum in one update; the pre-image it returns is the balance that pipeline read, so
 * the credits added are recomputed from it exactly (cappedCreditAddition must stay in step with `added`).
 */
export async function incrementCreditsCapped<T extends { currentCredits?: number | null }>(
  model: Model<T>,
  ownerId: string,
  credits: number,
  cap: number,
  { mode, updateLastCreditsPurchasedAt }: CappedIncrementOptions
) {
  const balance = { $ifNull: ['$currentCredits', 0] };
  const room = { $max: [{ $subtract: [cap, balance] }, 0] };
  const added = mode === 'refuse' ? { $cond: [{ $lte: [credits, room] }, credits, 0] } : { $min: [credits, room] };
  const stamp = updateLastCreditsPurchasedAt ? new Date() : undefined;
  // update-validators-off: aggregation-pipeline update, which Mongoose cannot validate
  const before = await model.findOneAndUpdate(
    { _id: ownerId },
    [
      {
        $set: {
          currentCredits: { $add: [balance, added] },
          // A refused or fully capped addition is not a purchase landing, so it leaves the stamp alone.
          ...(stamp
            ? { lastCreditsPurchasedAt: { $cond: [{ $gt: [added, 0] }, stamp, '$lastCreditsPurchasedAt'] } }
            : {}),
        },
      },
    ],
    { returnDocument: 'before', updatePipeline: true }
  );
  if (!before) return null;

  const balanceBefore = before.currentCredits ?? 0;
  const creditsAdded =
    mode === 'refuse'
      ? credits <= creditBalanceCapRoom(balanceBefore, cap)
        ? credits
        : 0
      : cappedCreditAddition(balanceBefore, credits, cap);
  // Patched to the post-update state in memory: the update touched only these fields.
  before.set('currentCredits', balanceBefore + creditsAdded);
  if (stamp && creditsAdded > 0) before.set('lastCreditsPurchasedAt', stamp);
  return { holder: before, creditsAdded, balanceBefore };
}
