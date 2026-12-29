import type { IUserDocument } from './types/entities/UserTypes';

const DAY_MS = 24 * 60 * 60 * 1000;

export type NewAccountSpendCapUser = Pick<IUserDocument, 'id' | 'createdAt' | 'isAdmin' | 'newAccountSpendCapLifted'>;

/**
 * True when the user is young enough for the new-account spend cap (newAccountSpendCapDays) and nothing exempts
 * them. Does not read spend. Enforced by b4m-core/services/src/creditService/newAccountSpendCap.ts; the cheap-lane
 * limits (packages/server-utils/src/billing/cheapLane.ts) use it to find a young account too.
 */
export function isNewAccountSpendCapped(user: NewAccountSpendCapUser, accountAgeDays: number, now: Date): boolean {
  if (accountAgeDays <= 0 || user.isAdmin || user.newAccountSpendCapLifted) return false;
  // A legacy account without createdAt predates the cap.
  if (!user.createdAt) return false;
  return now.getTime() - new Date(user.createdAt).getTime() < accountAgeDays * DAY_MS;
}
