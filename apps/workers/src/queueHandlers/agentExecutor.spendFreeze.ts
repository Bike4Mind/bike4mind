import { getQuestErrorCode, isSpendFrozenError, type ISpendFreezeRepository } from '@bike4mind/common';
import { creditService } from '@bike4mind/services';
import { assertKeyMonthlySpendWithinCap, type KeySpendMeterDb } from '@bike4mind/services/billing/keyMonthlySpendCap';
import { spendFreezeSubjectForRequest } from '@bike4mind/server-utils/billing/spendFreezeSubject';

/** The run identity a spend freeze is read for; `organizationId` is the org the run is billed to. */
export type SpendFreezeRun = {
  userId: string;
  organizationId?: string | null;
  apiKeyId?: string | null;
};

export type SpendFreezeDenialDeps = {
  spendFreezes: Pick<ISpendFreezeRepository, 'findActiveForSubject'>;
  /** The run's API key monthly cap (billing/keyMonthlySpendCap.ts), checked with the freeze. */
  keySpend?: KeySpendMeterDb;
};

/**
 * Reads whether any scope the run spends under is frozen, or its API key has reached its monthly spend cap: the
 * refusal message, or null when spend is allowed. A capped run stops with the same spend-stop reason as a freeze;
 * the message names the cap.
 * Always a live read (a freeze lands mid-run). A failed read propagates so the caller decides: the run fails closed
 * (the outer catch marks it failed and acks), like the account gate; subagent checks fail closed too.
 */
export function createSpendFreezeDenialReader(
  run: SpendFreezeRun,
  deps: SpendFreezeDenialDeps
): () => Promise<string | null> {
  return async () => {
    const subject = spendFreezeSubjectForRequest(
      {
        user: { id: run.userId },
        apiKeyInfo: { keyId: run.apiKeyId ?? undefined },
      },
      run.organizationId ?? null
    );
    try {
      await creditService.assertSpendNotFrozen(subject, { db: { spendFreezes: deps.spendFreezes } });
      if (deps.keySpend) await assertKeyMonthlySpendWithinCap(run.apiKeyId, deps.keySpend);
      return null;
    } catch (error) {
      if (isSpendFrozenError(error) || isSpendCapExceededError(error)) return error.message;
      throw error;
    }
  };
}

function isSpendCapExceededError(error: unknown): error is Error {
  return error instanceof Error && getQuestErrorCode(error) === 'spend_cap_exceeded';
}
