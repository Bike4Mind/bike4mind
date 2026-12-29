import type { CreditHoldRecord, ICreditHolder } from '@bike4mind/common';

/**
 * One chat turn's stored credit hold. The host implements it (packages/server-utils/src/billing/
 * chatCreditHolds.ts) with a PendingCreditHold row that commits together with each balance move, under
 * an id fixed before the first write. The row, not the reply to the write, says whether the hold applied,
 * and exactly one of release, settle, keep and the expired-hold sweep closes it.
 */
export type ChatCreditHold = {
  id: string;
  /**
   * Runs `debit` and records the hold as one unit. A throw leaves the outcome unknown: the caller releases
   * the hold, which is a no-op when it never applied.
   */
  take(debit: () => Promise<ICreditHolder | null>): Promise<ICreditHolder | null>;
  /** Closes the hold and runs `refund` as one unit; false when there was no open hold to return. */
  release(refund: () => Promise<unknown>): Promise<boolean>;
  /**
   * Closes the hold and runs `move` as one unit. `stillHeld` is false when the sweep already returned the
   * hold, so `move` has to charge the whole amount. Resolves to what `move` returned.
   */
  settle(
    settledCredits: number,
    move: (stillHeld: boolean) => Promise<ICreditHolder | null>
  ): Promise<ICreditHolder | null>;
  /** Closes the hold without moving the balance, so the held credits stand as the charge. A no-op once closed. */
  keep(): Promise<void>;
};

export type ChatCreditHolds = {
  /** Names a new hold; nothing is written until `take`. */
  open(hold: Omit<CreditHoldRecord, 'balanceAfterHold'>): ChatCreditHold;
};
