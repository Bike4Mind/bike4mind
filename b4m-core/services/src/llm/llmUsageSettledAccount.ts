import type { IUserDocument } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';

/** Same window as newAccountExpression in CounterLogModel. */
const YOUNG_ACCOUNT_WINDOW_MS = 168 * 60 * 60 * 1000;
const SPEND_CAP_LOOKUP_TIMEOUT_MS = 1_000;

type SpendCapReader = {
  findById(userId: string): Promise<Pick<IUserDocument, 'newAccountSpendCapLifted'> | null>;
};

export function isYoungAccount(createdAt: Date | null | undefined, now: Date = new Date()): boolean {
  if (!createdAt) return false;
  const created = new Date(createdAt).getTime();
  return created > now.getTime() - YOUNG_ACCOUNT_WINDOW_MS && created <= now.getTime();
}

/** Read the admin override at publication time so a turn admitted before a change sees the new value. */
export async function resolveLlmSpendCapLifted(
  user: Pick<IUserDocument, 'id'> & { createdAt?: Date | null },
  users: SpendCapReader
): Promise<boolean> {
  if (!isYoungAccount(user.createdAt)) return false;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Spend cap lookup timed out')), SPEND_CAP_LOOKUP_TIMEOUT_MS);
    });
    const current = await Promise.race([users.findById(user.id), timeout]);
    return current?.newAccountSpendCapLifted === true;
  } catch (error) {
    // Keep the spend line and count it toward the alarm when the exemption cannot be verified.
    Logger.warn('[llmSpend] Could not read current new-account spend cap', { userId: user.id, error });
    return false;
  } finally {
    clearTimeout(timer);
  }
}
