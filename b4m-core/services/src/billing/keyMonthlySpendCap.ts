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
 *
 * An MCP connector request has no key at all: connectorGrantAuth (apps/client/server/middlewares) puts its
 * OAuthGrant's id where a key's id goes (`req.apiKeyInfo.keyId`), and every site passes that id on unchanged.
 * So an id that names no key is looked up as a grant, and the grant's own cap and meter apply.
 */
export type KeySpendMeterDb = {
  userApiKeys: Pick<IUserApiKeyRepository, 'findSpendState' | 'incrementSpend'>;
  oauthGrants: Pick<
    IOAuthGrantSpendRepository,
    'findSpendState' | 'findSpendStateById' | 'incrementMonthlySpend' | 'incrementMonthlySpendById'
  >;
};

const CONNECTED_APP_SUBJECT = 'This connected app';
const CONNECTED_APP_SETTINGS = 'Security > Approved apps';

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
 * Pre-flight: throws the 422 `spend_cap_exceeded` error naming the cap when the key, the OAuth grant an
 * exchange key spends under, or the MCP connector grant the id names has already settled its monthly cap. A
 * key or grant without a cap passes untouched, and so does a request with no key. A backstop, not exact: concurrent requests can each pass and settle past
 * the cap, bounded by the key's rate limit. A failed read propagates (fails closed), like the spend-freeze
 * read beside it: every caller already depends on the same database for the work itself.
 */
export async function assertKeyMonthlySpendWithinCap(
  apiKeyId: string | null | undefined,
  db: KeySpendMeterDb,
  now: Date = new Date()
): Promise<void> {
  if (!apiKeyId) return;
  const period = monthlySpendPeriod(now);
  const key = await db.userApiKeys.findSpendState(apiKeyId);
  if (!key) {
    const connectorGrant = await db.oauthGrants.findSpendStateById(apiKeyId);
    if (connectorGrant)
      assertUnderCap(
        connectorGrant.monthlySpendCap,
        connectorGrant.monthSpend,
        period,
        CONNECTED_APP_SUBJECT,
        CONNECTED_APP_SETTINGS
      );
    return;
  }
  assertUnderCap(key.monthlySpendCap, key.monthSpend, period, `API key "${key.name}"`, 'API key settings');
  if (!key.oauthClientId) return;
  const grant = await db.oauthGrants.findSpendState(key.userId, key.oauthClientId);
  if (grant)
    assertUnderCap(grant.monthlySpendCap, grant.monthSpend, period, CONNECTED_APP_SUBJECT, CONNECTED_APP_SETTINGS);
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
 * exchange key. An id that names no key meters the MCP connector grant it names, if any. Call with the same credits the site wrote to its ledger row, after that row is written.
 */
export async function recordKeySpend(
  apiKeyId: string | null | undefined,
  credits: number,
  db: KeySpendMeterDb,
  now: Date = new Date()
): Promise<void> {
  if (!apiKeyId || !Number.isFinite(credits) || credits <= 0) return;
  const period = monthlySpendPeriod(now);
  const key = await db.userApiKeys.findSpendState(apiKeyId);
  if (!key) {
    await db.oauthGrants.incrementMonthlySpendById(apiKeyId, credits, period);
    return;
  }
  await db.userApiKeys.incrementSpend(apiKeyId, credits, period);
  if (key.oauthClientId) await db.oauthGrants.incrementMonthlySpend(key.userId, key.oauthClientId, credits, period);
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
