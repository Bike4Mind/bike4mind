import {
  cheapLaneModelIds,
  cheapLaneModelStatuses,
  decideCheapLane,
  HTTPError,
  insufficientCreditsError,
  isNewAccountSpendCapped,
  readCheapLaneSettings,
  TooManyRequestsError,
  type CheapLaneCatalogEntry,
  type CheapLaneExecutionOptions,
  type CheapLaneRequest,
  type CheapLaneSettings,
  type CheapLaneTurn,
  type IUserDocument,
  type QueuedCheapLaneAdmission,
} from '@bike4mind/common';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { cacheRepository } from '@bike4mind/database/models/infra/ops/CacheModel';
import type { ILogger } from '@bike4mind/observability';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';
import { persistedIsAdmin } from '../auth/apiKeyAdminScope';
import type { ActiveSubscriptionsRequest } from '../entitlements/activeSubscriptions';
import { emitCheapLaneMetric } from './cheapLaneMetric';
import { checkFreeTierDailySpendCap, isFreeTierCapUser, isFreeTierDailyCapError } from './freeTierDailyCapGate';

/**
 * The cheap-lane limits that are not based on credits, for a capped account (a free-tier cap user or a young
 * account, personally billed) on a cheap-lane model: a requests-per-minute limit and a prompt-token ceiling.
 * Membership itself is b4m-core/common/src/cheapLane.ts; the caps a lane turn skips are freeTierDailyCapGate.ts
 * and b4m-core/services/src/creditService/newAccountSpendCap.ts. A turn door calls admitCheapLaneTurn once and
 * hands the returned turn to both caps. The quest worker rechecks eligibility using the door's admission, so it
 * can apply current limits without counting a request twice.
 */

const MINUTE_MS = 60_000;
/** The fixed-window bucket shared with the rateLimit middleware's store (packages/server-utils/src/middlewares/rateLimit.ts). */
const RATE_BUCKET = 'cheap-lane-turns';
export const CHEAP_LANE_RATE_LIMITED_ERROR_CODE = 'cheap_lane_rate_limited';

export type CheapLaneAdmission = {
  /** Pass to checkFreeTierDailySpendCap and the new-account spend cap; undefined while the lane is off. */
  turn: CheapLaneTurn | undefined;
  /** The turn takes the lane: its model is in the lane and Web Only does not hold it back. */
  inLane: boolean;
  /** A free-tier cap user or a young account, personally billed; only these get the limits below. */
  capped: boolean;
  /** The prompt-token ceiling for this turn, set only for a capped lane turn. */
  maxPromptTokens?: number;
  queuedAdmission?: QueuedCheapLaneAdmission;
  /** For a capped lane turn: checks a paid tool charge against the free-tier daily cap as ordinary spend. */
  checkToolSpend?: (credits: number) => Promise<void>;
};

const NOT_IN_LANE: CheapLaneAdmission = { turn: undefined, inLane: false, capped: false };

/** Ids already logged as over the price ceiling, so a hot path logs each once per process and ceiling. */
const loggedOverCeiling = new Set<string>();

/** The listed models that are in the lane, by the catalog's type and price. Logs each one the price guardrail drops. */
export function laneModelsFromCatalog(
  settings: CheapLaneSettings,
  catalog: readonly CheapLaneCatalogEntry[],
  logger?: ILogger
): string[] {
  const statuses = cheapLaneModelStatuses(settings, catalog);
  for (const status of statuses) {
    if (status.inLane || status.reason !== 'over_price_ceiling') continue;
    const key = `${status.id}@${settings.maxOutputUsdPer1M}`;
    if (loggedOverCeiling.has(key)) continue;
    loggedOverCeiling.add(key);
    logger?.info('[CHEAP_LANE] Free-tier model kept out of the cheap lane by the output price ceiling', {
      model: status.id,
      outputUsdPer1M: status.outputUsdPer1M,
      ceilingUsdPer1M: settings.maxOutputUsdPer1M,
    });
  }
  return cheapLaneModelIds(statuses);
}

/**
 * The lane's models from the platform catalog. Loaded only while the lane is on; a catalog failure leaves the lane
 * empty, so every model keeps the normal caps.
 */
export async function loadCheapLaneModels(settings: CheapLaneSettings, logger: ILogger): Promise<string[]> {
  if (!settings.enabled || settings.listedModels.length === 0) return [];
  try {
    // Dynamic: the adapters and the key service are heavy, and a turn door must not load them while the lane is off.
    const [
      { buildApiKeyTable, getAvailableModels },
      { getEffectiveLLMApiKeys },
      { apiKeyRepository },
      { getSettingsByNames },
    ] = await Promise.all([
      import('@bike4mind/llm-adapters'),
      import('@bike4mind/auth/apiKeyService'),
      import('@bike4mind/database/models/auth/ApiKeyModel'),
      import('@bike4mind/utils/settings'),
    ]);
    const keys = await getEffectiveLLMApiKeys(null, {
      db: { apiKeys: apiKeyRepository, adminSettings: adminSettingsRepository },
      getSettingsByNames,
    });
    const catalog = await getAvailableModels(buildApiKeyTable(keys));
    return laneModelsFromCatalog(settings, catalog, logger);
  } catch (error) {
    logger.warn('[CHEAP_LANE] Model catalog unavailable; no model takes the cheap lane for this request', {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

/**
 * A free-tier cap user or a young account whose turn bills them personally. Admins are never capped. A failed tier
 * lookup counts as capped, so the limits still apply.
 */
export async function isCheapLaneCappedUser(
  user: IUserDocument,
  input: {
    settings: Record<string, string>;
    billingOrganizationId?: string | null;
    req?: ActiveSubscriptionsRequest;
    logger: ILogger;
    now?: Date;
  }
): Promise<boolean> {
  if (input.billingOrganizationId) return false;
  if (getSettingsValue('enforceCredits', input.settings) !== true) return false;
  if (persistedIsAdmin(user)) return false;
  const accountAgeDays = getSettingsValue('newAccountSpendCapDays', input.settings) ?? 0;
  if (isNewAccountSpendCapped(user, accountAgeDays, input.now ?? new Date())) return true;
  try {
    return await isFreeTierCapUser(user, input.req, { strict: true });
  } catch (error) {
    input.logger.warn('[CHEAP_LANE] Tier lookup failed; applying the cheap-lane limits', {
      userId: user.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}

/**
 * Resolves a turn against the cheap lane and, for a capped account taking it, applies the requests-per-minute
 * limit (a 429 with Retry-After). Returns the turn for the two caps and the prompt ceiling for the chat path.
 * While the lane is off, or the request names no model, it reads only the settings and returns at once. Any other
 * failure is logged and the turn is treated as outside the lane, so the normal caps apply.
 */
export async function admitCheapLaneTurn(input: {
  user: IUserDocument | (() => Promise<IUserDocument | null>);
  request: CheapLaneRequest | undefined;
  billingOrganizationId?: string | null;
  req?: ActiveSubscriptionsRequest;
  logger: ILogger;
  /** Trusted admission produced by the turn door before dispatch. */
  previousAdmission?: QueuedCheapLaneAdmission;
}): Promise<CheapLaneAdmission> {
  const { request, logger, previousAdmission } = input;
  if (
    !request?.model ||
    input.billingOrganizationId ||
    (previousAdmission && previousAdmission.model !== request.model)
  ) {
    return NOT_IN_LANE;
  }
  try {
    const settings = await getSettingsMap({ adminSettings: adminSettingsRepository });
    const laneSettings = readCheapLaneSettings(key => getSettingsValue(key, settings));
    if (!laneSettings.enabled || (laneSettings.webOnly && !request.webSession)) return NOT_IN_LANE;

    const user = typeof input.user === 'function' ? await input.user() : input.user;
    if (!user || persistedIsAdmin(user)) return NOT_IN_LANE;
    const turn: CheapLaneTurn = { ...request, laneModels: await loadCheapLaneModels(laneSettings, logger) };
    if (decideCheapLane(laneSettings, turn) !== 'lane') {
      return { turn, inLane: false, capped: false, queuedAdmission: { model: request.model, requestsPerMinute: null } };
    }
    const capped = await isCheapLaneCappedUser(user, {
      settings,
      billingOrganizationId: input.billingOrganizationId,
      req: input.req,
      logger,
    });

    const requestsPerMinute = capped ? laneSettings.requestsPerMinute : 0;
    if (previousAdmission) {
      const previouslyEnforced = previousAdmission.requestsPerMinute;
      if (
        previouslyEnforced === null ||
        (requestsPerMinute > 0 && (previouslyEnforced === 0 || previouslyEnforced > requestsPerMinute))
      ) {
        return NOT_IN_LANE;
      }
    } else {
      if (requestsPerMinute > 0) await enforceCheapLaneRate(user.id, requestsPerMinute, logger);
      logger.info('[CHEAP_LANE] Turn takes the cheap lane', { userId: user.id, model: request.model, capped });
      void emitCheapLaneMetric('taken', 'none');
    }

    const maxPromptTokens = capped && laneSettings.maxPromptTokens > 0 ? laneSettings.maxPromptTokens : undefined;
    return {
      turn,
      inLane: true,
      capped,
      ...(maxPromptTokens ? { maxPromptTokens } : {}),
      ...(capped ? { checkToolSpend: (credits: number) => checkLaneToolSpend(user, credits, logger) } : {}),
      queuedAdmission: previousAdmission ?? { model: request.model, requestsPerMinute },
    };
  } catch (error) {
    if (error instanceof HTTPError) throw error;
    logger.warn('[CHEAP_LANE] Cheap-lane check failed; the normal caps apply', {
      error: error instanceof Error ? error.message : String(error),
    });
    return NOT_IN_LANE;
  }
}

/**
 * Pass the lane decision, prompt ceiling and limit metrics from the door into the completion.
 */
export function cheapLaneProcessOption(admission: CheapLaneAdmission): CheapLaneExecutionOptions & {
  onPromptClamped: () => void;
} {
  return {
    turn: admission.turn,
    capped: admission.capped,
    ...(admission.maxPromptTokens ? { maxPromptTokens: admission.maxPromptTokens } : {}),
    onPromptClamped: () => void emitCheapLaneMetric('clamped', 'promptTokens'),
    onPromptRefused: () => void emitCheapLaneMetric('refused', 'promptTokens'),
    ...(admission.checkToolSpend ? { checkToolSpend: admission.checkToolSpend } : {}),
  };
}

/**
 * A paid tool call in a capped lane turn is recorded as ordinary spend, so it is checked as ordinary spend: the
 * free-tier daily credit cap with lane spend left out. A refusal is the insufficient_credits error the image gate
 * already raises, so the tool call fails rather than the turn being answered with a 429.
 */
async function checkLaneToolSpend(user: IUserDocument, credits: number, logger: ILogger): Promise<void> {
  if (credits <= 0) return;
  const { usageEventRepository } = await import('@bike4mind/database/models/billing/UsageEventModel');
  try {
    await checkFreeTierDailySpendCap({
      user,
      usageEventRepository,
      logger,
      billingOrganizationId: null,
      pendingCredits: credits,
    });
  } catch (error) {
    if (!isFreeTierDailyCapError(error)) throw error;
    throw insufficientCreditsError(
      'This would pass your daily free-tier credit limit. Image tools and other paid tools count toward it; chat on the low-cost models does not.'
    );
  }
}

async function enforceCheapLaneRate(userId: string, limit: number, logger: ILogger): Promise<void> {
  const { success, expiresAt } = await cacheRepository.tryIncrementWithinLimitFixedWindow(
    `rate-limit:${userId}:${RATE_BUCKET}`,
    limit,
    MINUTE_MS
  );
  if (success) return;
  const retryAfter = Math.max(1, Math.ceil(Math.max(0, expiresAt.getTime() - Date.now()) / 1000) || MINUTE_MS / 1000);
  logger.info('[CHEAP_LANE] Request refused by the cheap-lane rate limit', { userId, limit, retryAfter });
  void emitCheapLaneMetric('refused', 'requestsPerMinute');
  throw new TooManyRequestsError(`Too many requests on the low-cost models. Try again in ${retryAfter} seconds.`, {
    errorCode: CHEAP_LANE_RATE_LIMITED_ERROR_CODE,
    retryAfter,
  });
}
