import type { ICreditHolder } from '@bike4mind/common';
import {
  CHAT_CREDIT_HOLD_LABEL,
  pendingCreditHoldRepository,
} from '@bike4mind/database/models/billing/PendingCreditHoldModel';
import { mongoose } from '@bike4mind/database/mongoose';
import { withTransaction } from '@bike4mind/db-core';
import { Logger } from '@bike4mind/observability';
import type { ChatCreditHolds } from '@bike4mind/services/llm';
import { recordSettlementAfterSweep } from './creditHoldTelemetry';

/** Past this a hold is swept. A turn still running then is charged in full when it settles. */
export const CHAT_CREDIT_HOLD_TTL_MS = 60 * 60_000;
const SETTLEMENT_ATTEMPTS = 3;

/**
 * Chat turns' credit holds, each a PendingCreditHold row written in the balance move's transaction. A hold
 * whose process died, or whose refund failed, is returned by apps/workers/src/cron/creditHoldSweep.ts.
 */
export const chatCreditHolds: ChatCreditHolds = {
  open(hold) {
    const id = new mongoose.Types.ObjectId().toHexString();
    return {
      id,

      take: debit =>
        withTransaction(async () => {
          const holder = await debit();
          // No holder means nothing was debited, so there is nothing to return later.
          if (!holder) return null;
          await pendingCreditHoldRepository.record(
            { ...hold, balanceAfterHold: holder.currentCredits },
            CHAT_CREDIT_HOLD_LABEL,
            new Date(Date.now() + CHAT_CREDIT_HOLD_TTL_MS),
            undefined,
            undefined,
            id
          );
          return holder;
        }),

      release: refund =>
        withTransaction(async () => {
          if (!(await pendingCreditHoldRepository.claim(id))) return false;
          await refund();
          return true;
        }),

      async keep() {
        await pendingCreditHoldRepository.markSettled(id, hold.reservedCredits);
      },

      async settle(settledCredits, move) {
        let holder: ICreditHolder | null = null;
        for (let attempt = 1; ; attempt++) {
          let alreadyReturned = false;
          try {
            await withTransaction(async () => {
              alreadyReturned = false;
              if (await pendingCreditHoldRepository.markSettled(id, settledCredits)) {
                holder = await move(true);
                return;
              }
              // An earlier attempt may have committed without its reply reaching us.
              if ((await pendingCreditHoldRepository.findSettlement(id)) !== null) return;
              alreadyReturned = true;
              holder = await move(false);
            });
            if (alreadyReturned) {
              Logger.warn('[chatCreditHolds] settled a hold that was already returned; charged the turn in full', {
                holdId: id,
              });
              recordSettlementAfterSweep(
                {
                  ownerId: hold.ownerId,
                  ownerType: hold.ownerType,
                  featureLabel: CHAT_CREDIT_HOLD_LABEL,
                  lifecycle: 'request',
                },
                id
              );
            }
            return holder;
          } catch (error) {
            // With the row gone no receipt can tell a lost reply from a failed charge, so never repeat it.
            if (alreadyReturned || attempt >= SETTLEMENT_ATTEMPTS) throw error;
          }
        }
      },
    };
  },
};
