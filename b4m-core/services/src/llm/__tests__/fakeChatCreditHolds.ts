import type { ChatCreditHolds } from '../chatCreditHold';

/**
 * In-memory ChatCreditHolds. The store-backed one, and its transactions, are covered against a replica set in
 * packages/server-utils/src/billing/chatCreditHolds.e2e.test.ts.
 */
export function fakeChatCreditHolds() {
  const rows = new Map<string, 'open' | 'settled'>();
  let nextId = 0;
  let loseReply = false;

  const holds: ChatCreditHolds = {
    open() {
      const id = `hold-${++nextId}`;
      return {
        id,
        async take(debit) {
          const holder = await debit();
          if (holder) rows.set(id, 'open');
          if (loseReply) {
            loseReply = false;
            throw new Error('connection timed out');
          }
          return holder;
        },
        async release(refund) {
          if (rows.get(id) !== 'open') return false;
          rows.delete(id);
          try {
            await refund();
          } catch (error) {
            rows.set(id, 'open');
            throw error;
          }
          return true;
        },
        async keep() {
          if (rows.get(id) === 'open') rows.set(id, 'settled');
        },
        async settle(_settledCredits, move) {
          const stillHeld = rows.get(id) === 'open';
          const holder = await move(stillHeld);
          if (stillHeld) rows.set(id, 'settled');
          return holder;
        },
      };
    },
  };

  return {
    ...holds,
    /** The next hold applies, then its reply is lost. */
    loseNextReply: () => {
      loseReply = true;
    },
    /** What the expired-hold sweep does to every open hold's row; the caller moves the balance. */
    sweep: () => {
      for (const [id, state] of rows) if (state === 'open') rows.delete(id);
    },
    openCount: () => [...rows.values()].filter(state => state === 'open').length,
  };
}
