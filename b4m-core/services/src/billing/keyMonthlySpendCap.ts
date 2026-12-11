import {
  creditsSpentInPeriod,
  monthlySpendPeriod,
  spendCapExceededError,
  type IOAuthGrantSpendRepository,
  type IUserApiKeyRepository,
  type MonthlySpendMeter,
} from '@bike4mind/common';
import type { ILogger } from '@bike4mind/observability';

/**
 * The per-key spend meter and its optional monthly cap, shared by every site that settles credits for an
 * API key: chat turns (llm/chatPayer.ts), agent runs (workers agentExecutor), lake search
 * (runLakeSemanticSearch) and generation jobs (generationJobs/createJob.ts + settlement.ts). The embed route
 * keeps its own lifetime `spendCap` (assertKeySpendWithinCap) and writes the same counter.
 *
 * An OAuth exchange key is re-minted on every token exchange, so its spend also counts against the
 * (user, client) grant, where a cap set on the grant survives the re-mint.
 */
export type KeySpendMeterDb = {
  userApiKeys: Pick<IUserApiKeyRepository, 'findSpendState' | 'incrementSpend'>;
  oauthGrants: Pick<IOAuthGrantSpendRepository, 'findSpendState' | 'incrementMonthlySpend'>;
};

const assertUnderCap = (
  cap: number | undefined,
  meter: MonthlySpendMeter | undefined,
  period: string,
  subject: string,
  settingsPlace: string
): void => {
  if (cap === undefined) return;
  if (creditsSpentInPeriod(meter, period) < cap) return;
  throw spendCapExceededError(
    `${subject} has reached its monthly spend cap of ${cap.toLocaleString('en-US')} credits. Raise or clear the cap in ${settingsPlace} to continue.`
  );
};

/**
 * Pre-flight: throws the 422 `spend_cap_exceeded` error naming the cap when the key, or the OAuth grant an
 * exchange key spends under, has already settled its monthly cap. A key without either cap passes untouched,
 * and so does a request with no key. A backstop, not exact: concurrent requests can each pass and settle past
 * the cap, bounded by the key's rate limit. A failed read propagates (fails closed), like the spend-freeze
 * read beside it: every caller already depends on the same database for the work itself.
 */
export async function assertKeyMonthlySpendWithinCap(
  apiKeyId: string | null | undefined,
  db: KeySpendMeterDb,
  now: Date = new Date()
): Promise<void> {
  if (!apiKeyId) return;
  const key = await db.userApiKeys.findSpendState(apiKeyId);
  if (!key) return;
  const period = monthlySpendPeriod(now);
  assertUnderCap(key.monthlySpendCap, key.monthSpend, period, `API key "${key.name}"`, 'API key settings');
  if (!key.oauthClientId) return;
  const grant = await db.oauthGrants.findSpendState(key.userId, key.oauthClientId);
  if (grant)
    assertUnderCap(grant.monthlySpendCap, grant.monthSpend, period, 'This connected app', 'Security > Approved apps');
}

const requestsPastKeyCapCheck = new WeakSet<object>();

/**
 * assertKeyMonthlySpendWithinCap, once per request object. The cap gates a request's start: a route that
 * reserves several times (sessions/semantic-search expands, then embeds) must not refuse its own later
 * calls for spend its first call already settled and metered.
 */
export async function assertKeyMonthlySpendWithinCapOnce(
  request: object,
  apiKeyId: string | null | undefined,
  db: KeySpendMeterDb
): Promise<void> {
  if (requestsPastKeyCapCheck.has(request)) return;
  await assertKeyMonthlySpendWithinCap(apiKeyId, db);
  requestsPastKeyCapCheck.add(request);
}

/**
 * Adds settled credits to the key's meters (lifetime and this month), and to the grant's monthly meter for an
 * exchange key. Call with the same credits the site wrote to its ledger row, after that row is written.
 */
export async function recordKeySpend(
  apiKeyId: string | null | undefined,
  credits: number,
  db: KeySpendMeterDb,
  now: Date = new Date()
): Promise<void> {
  if (!apiKeyId || !Number.isFinite(credits) || credits <= 0) return;
  const period = monthlySpendPeriod(now);
  await db.userApiKeys.incrementSpend(apiKeyId, credits, period);
  const key = await db.userApiKeys.findSpendState(apiKeyId);
  if (key?.oauthClientId) await db.oauthGrants.incrementMonthlySpend(key.userId, key.oauthClientId, credits, period);
}

/**
 * recordKeySpend for a settlement that has already committed: a meter write failure is logged, never thrown,
 * so it cannot turn a settled charge into a failed request.
 */
export async function recordKeySpendSafely(
  apiKeyId: string | null | undefined,
  credits: number,
  db: KeySpendMeterDb,
  logger: Pick<ILogger, 'warn'>
): Promise<void> {
  try {
    await recordKeySpend(apiKeyId, credits, db);
  } catch (err) {
    logger.warn('[KEY_SPEND] Failed to record per-key spend', {
      apiKeyId,
      credits,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
