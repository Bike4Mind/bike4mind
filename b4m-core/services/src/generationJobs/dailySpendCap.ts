/** A free-tier user who has spent today's allowance: refused until `retryAfterSeconds` from now. */
export type DailySpendCapRefusal = {
  message: string;
  retryAfterSeconds: number;
  /** The daily-allowance response headers of the 429, when a credit cap applies. */
  rateLimitHeaders?: Record<string, string | number>;
};

export type DailySpendCapDeps = {
  /**
   * As checkFreeTierDailySpendCap (server-utils billing), checked before the hold when credits are enforced.
   * Absent: no daily cap applies.
   */
  checkDailySpendCap?(params: {
    userId: string;
    billingOrganizationId: string | null;
  }): Promise<DailySpendCapRefusal | undefined>;
};

export type DailyLimitReached = DailySpendCapRefusal & { ok: false; status: 429; code: 'daily_limit_reached' };

/**
 * The free-tier daily cap for a new job or batch, checked once and before the hold. It compares what is already
 * spent, not the request's price, so a request that starts under the cap runs whole and the next one is refused.
 * It counts credits, so it applies only while they are enforced. Call it after the idempotent replay lookup.
 */
export async function dailyLimitRefusal(
  user: { id: string; organizationId: string | null },
  enforceCredits: boolean,
  deps: DailySpendCapDeps
): Promise<DailyLimitReached | undefined> {
  if (!enforceCredits || !deps.checkDailySpendCap) return undefined;
  const refusal = await deps.checkDailySpendCap({ userId: user.id, billingOrganizationId: user.organizationId });
  if (!refusal) return undefined;
  return { ok: false, status: 429, code: 'daily_limit_reached', ...refusal };
}
