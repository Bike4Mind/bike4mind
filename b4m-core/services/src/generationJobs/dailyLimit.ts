/** A free-tier user who has spent today's allowance: refused until `retryAfterSeconds` from now. */
export type DailySpendCapRefusal = { message: string; retryAfterSeconds: number };

export type DailySpendCapDeps = {
  /**
   * The free-tier daily limits that apply to this kind of job (server-utils billing), checked before the hold when
   * credits are enforced. Absent: no daily limit applies.
   */
  checkDailySpendCap?(params: {
    userId: string;
    billingOrganizationId: string | null;
  }): Promise<DailySpendCapRefusal | undefined>;
};

export type DailyLimitReached = {
  ok: false;
  status: 429;
  code: 'daily_limit_reached';
  message: string;
  retryAfterSeconds: number;
};

/** The daily limits count credits, so they apply only while credits are enforced. */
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
