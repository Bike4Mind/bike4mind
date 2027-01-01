import {
  cheapLaneModelIds,
  cheapLaneModelStatuses,
  DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
  decideCheapLane,
  HTTPError,
  insufficientCreditsError,
  isActiveInterventionHold,
  PENDING_FREE_CREDITS_TAG,
  readCheapLaneSettings,
  TooManyRequestsError,
  type CheapLaneCatalogEntry,
  type CheapLaneExecutionOptions,
  type CheapLaneRequest,
  type CheapLaneSettings,
  type CheapLaneTurn,
  type IUserDocument,
  type ModelSwitchReason,
  type QueuedCheapLaneAdmission,
  type SessionTurnModelSwitch,
} from '@bike4mind/common';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { cacheRepository } from '@bike4mind/database/models/infra/ops/CacheModel';
import type { ILogger } from '@bike4mind/observability';
import type { CheapLaneBudget } from '@bike4mind/services/llm';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';
import { persistedIsAdmin } from '../auth/apiKeyAdminScope';
import type { ActiveSubscriptionsRequest } from '../entitlements/activeSubscriptions';
import { createCheapLaneBudget } from './cheapLaneBudget';
import { emitCheapLaneMetric } from './cheapLaneMetric';
import {
  checkFreeTierDailySpendCap,
  isFreeTierCapUser,
  isFreeTierDailyCapError,
  utcMidnight,
} from './freeTierDailyCapGate';

/**
 * Admission and limits for personally billed free-tier turns on cheap-lane models.
 * Membership itself is b4m-core/common/src/cheapLane.ts; the caps a lane turn skips are freeTierDailyCapGate.ts
 * and b4m-core/services/src/creditService/newAccountSpendCap.ts. A turn door calls admitCheapLaneTurn once and
 * hands the returned turn to both caps. The quest worker rechecks eligibility using the door's admission, so it
 * can apply current limits without counting a request twice.
 */

const MINUTE_MS = 60_000;
/** The fixed-window bucket shared with the rateLimit middleware's store (packages/server-utils/src/middlewares/rateLimit.ts). */
const RATE_BUCKET = 'cheap-lane-turns';
export const CHEAP_LANE_RATE_LIMITED_ERROR_CODE = 'cheap_lane_rate_limited';
/**
 * A personal balance below this counts as out of credits. One turn at the default prompt limit (100k tokens in, 4k
 * out at $0.10 / $0.50 per 1M) holds about 24 credits, so a smaller balance could be refused on every model while
 * never reaching zero.
 */
export const OUT_OF_CREDITS_BELOW = 25;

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
  /** The account is out of credits and the platform budget is on, so a lane model can still serve it. */
  outOfCredits?: true;
  /** Set with `outOfCredits` on a lane turn: the platform pays for it out of this budget. */
  budget?: CheapLaneBudget;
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

export async function loadPlatformCatalog() {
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
  return getAvailableModels(buildApiKeyTable(keys));
}

/**
 * The lane's models from the platform catalog. Loaded only while the lane is on; a catalog failure leaves the lane
 * empty, so every model keeps the normal caps.
 */
export async function loadCheapLaneModels(settings: CheapLaneSettings, logger: ILogger): Promise<string[]> {
  if (!settings.enabled || settings.listedModels.length === 0) return [];
  try {
    return laneModelsFromCatalog(settings, await loadPlatformCatalog(), logger);
  } catch (error) {
    logger.warn('[CHEAP_LANE] Model catalog unavailable; no model takes the cheap lane for this request', {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

/**
 * Resolves a personally billed free-tier turn against the cheap lane and applies the requests-per-minute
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
  /** For Desktop, whose tool loop sends one request per step; the daily ceiling still bounds it. */
  skipRateLimit?: boolean;
}): Promise<CheapLaneAdmission> {
  const { request, logger, previousAdmission } = input;
  if (
    !request?.model ||
    input.billingOrganizationId ||
    (previousAdmission && previousAdmission.model !== request.model)
  ) {
    return NOT_IN_LANE;
  }
  const ordinaryAdmission: CheapLaneAdmission = {
    ...NOT_IN_LANE,
    turn: { ...request, laneModels: [] },
    queuedAdmission: { model: request.model, requestsPerMinute: null },
  };
  try {
    const settings = await getSettingsMap({ adminSettings: adminSettingsRepository });
    const laneSettings = readCheapLaneSettings(key => getSettingsValue(key, settings));
    if (!laneSettings.enabled || getSettingsValue('enforceCredits', settings) !== true) return NOT_IN_LANE;
    if (laneSettings.webOnly && !request.webSession) return ordinaryAdmission;

    const user = typeof input.user === 'function' ? await input.user() : input.user;
    if (!user || persistedIsAdmin(user)) return ordinaryAdmission;
    // Paid accounts too: running out is about the balance, not the plan. Never an API key, whatever Web Only says,
    // never an account whose signup credits are still pending (it has not run out of anything yet), and never one
    // under an intervention hold, whose hourly limit is metered on credit holds these turns do not take.
    const now = new Date();
    const outOfCredits =
      request.webSession &&
      laneSettings.outOfCreditsDailyBudgetUsd > 0 &&
      !(user.tags ?? []).includes(PENDING_FREE_CREDITS_TAG) &&
      !(user.interventionHolds ?? []).some(hold => isActiveInterventionHold(hold, now)) &&
      (user.currentCredits ?? 0) < OUT_OF_CREDITS_BELOW;
    if (!outOfCredits && !(await isFreeTierCapUser(user, input.req, { strict: true }))) return ordinaryAdmission;
    const turn: CheapLaneTurn = { ...request, laneModels: await loadCheapLaneModels(laneSettings, logger) };
    if (decideCheapLane(laneSettings, turn) !== 'lane') {
      return {
        turn,
        inLane: false,
        capped: false,
        queuedAdmission: { model: request.model, requestsPerMinute: null },
        ...(outOfCredits ? { outOfCredits } : {}),
      };
    }
    const { requestsPerMinute } = laneSettings;
    if (previousAdmission) {
      const previouslyEnforced = previousAdmission.requestsPerMinute;
      if (
        previouslyEnforced === null ||
        (requestsPerMinute > 0 && (previouslyEnforced === 0 || previouslyEnforced > requestsPerMinute))
      ) {
        return ordinaryAdmission;
      }
    } else {
      if (requestsPerMinute > 0 && !input.skipRateLimit) await enforceCheapLaneRate(user.id, requestsPerMinute, logger);
      logger.info('[CHEAP_LANE] Turn takes the cheap lane', { userId: user.id, model: request.model });
      void emitCheapLaneMetric('taken', 'none');
    }

    const { maxPromptTokens } = laneSettings;
    return {
      turn,
      inLane: true,
      capped: true,
      ...(maxPromptTokens ? { maxPromptTokens } : {}),
      queuedAdmission: previousAdmission ?? { model: request.model, requestsPerMinute },
      ...(outOfCredits
        ? {
            outOfCredits,
            checkToolSpend: refusePlatformPaidToolSpend(
              'You are out of credits. Add credits to use image tools and other paid tools.'
            ),
            budget: createCheapLaneBudget({
              userId: user.id,
              platformDailyUsd: laneSettings.outOfCreditsDailyBudgetUsd,
              accountDailyCredits: laneSettings.dailySpendCapCredits,
              logger,
            }),
          }
        : { checkToolSpend: (credits: number) => checkLaneToolSpend(user, credits, logger) }),
    };
  } catch (error) {
    if (error instanceof HTTPError) throw error;
    logger.warn('[CHEAP_LANE] Cheap-lane check failed; the normal caps apply', {
      error: error instanceof Error ? error.message : String(error),
    });
    return ordinaryAdmission;
  }
}

/**
 * The lane model a turn refused by the daily cap or an empty balance moves to: the first, in the admin's list
 * order, that this account may chat with. Undefined when none is open or the check fails, so the caller keeps its
 * original refusal.
 */
export async function pickCheapLaneSwitchModel(input: {
  user: IUserDocument;
  laneModels: readonly string[];
  /** Whether the turn was authenticated with an API key; applies the chat feature's free-tier rule for it. */
  viaApiKey: boolean;
  /** Whether the turn runs through the completions endpoint; see FreeTierCall.directApi. */
  directApi?: boolean;
  logger: ILogger;
}): Promise<string | undefined> {
  const { user, laneModels, viaApiKey, directApi, logger } = input;
  if (laneModels.length === 0) return undefined;
  try {
    const { createModelAdmission } = await import('./modelAdmission');
    const admission = await createModelAdmission(user, await loadPlatformCatalog(), false, {
      feature: 'chat',
      viaApiKey,
      directApi,
    });
    for (const id of laneModels) {
      if (await admission.admits(id)) return id;
    }
  } catch (error) {
    logger.warn('[CHEAP_LANE] Could not pick a cheap-lane model to switch to', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return undefined;
}

/**
 * The switch to name in a refusal, for a client that builds its request for one model and so must resend it itself
 * (Desktop). Undefined when the refusal is not a limit the lane lifts, or the lane could not serve the resend.
 */
export async function offerCheapLaneSwitch(input: {
  user: IUserDocument;
  admission: CheapLaneAdmission;
  from: string;
  errorCode: unknown;
  logger: ILogger;
}): Promise<SessionTurnModelSwitch | undefined> {
  const { user, admission, from, errorCode, logger } = input;
  const reason: ModelSwitchReason | undefined =
    errorCode === DAILY_FREE_LIMIT_REACHED_ERROR_CODE
      ? 'daily_limit'
      : errorCode === 'insufficient_credits' && admission.outOfCredits
        ? 'out_of_credits'
        : undefined;
  if (!reason || admission.inLane) return undefined;
  const laneModels = admission.turn?.laneModels ?? [];
  // Only a signed-in Desktop session is offered a switch, and it resends through the completions endpoint.
  const to = await pickCheapLaneSwitchModel({ user, laneModels, viaApiKey: false, directApi: true, logger });
  if (!to) return undefined;
  try {
    const { usageEventRepository } = await import('@bike4mind/database/models/billing/UsageEventModel');
    await checkFreeTierDailySpendCap({
      user,
      usageEventRepository,
      logger,
      billingOrganizationId: null,
      cheapLane: { model: to, webSession: true, laneModels },
    });
  } catch {
    return undefined;
  }
  logger.info('[CHEAP_LANE] Refusal names a cheap-lane model to continue on', { from, to, reason });
  return { from, to, reason };
}

/**
 * Pass the lane decision, prompt ceiling and limit metrics from the door into the completion.
 */
export function cheapLaneProcessOption(admission: CheapLaneAdmission): CheapLaneExecutionOptions & {
  onPromptClamped: () => void;
  budget?: CheapLaneBudget;
} {
  return {
    turn: admission.turn,
    capped: admission.capped,
    ...(admission.maxPromptTokens ? { maxPromptTokens: admission.maxPromptTokens } : {}),
    onPromptClamped: () => void emitCheapLaneMetric('clamped', 'promptTokens'),
    onPromptRefused: () => void emitCheapLaneMetric('refused', 'promptTokens'),
    ...(admission.checkToolSpend ? { checkToolSpend: admission.checkToolSpend } : {}),
    ...(admission.budget ? { budget: admission.budget } : {}),
  };
}

/** On a turn the platform pays for, it pays for the chat model only, not for image or other paid tools. */
export function refusePlatformPaidToolSpend(message: string): (credits: number) => Promise<void> {
  return async credits => {
    if (credits <= 0) return;
    throw insufficientCreditsError(message);
  };
}

/**
 * A paid tool call in a capped lane turn is recorded as ordinary spend, so it is checked as ordinary spend: the
 * free-tier daily credit cap with lane spend left out. A refusal is the insufficient_credits error the image gate
 * already raises, so the tool call fails rather than the turn being answered with a 429. The user's generation jobs
 * still holding credits count as spent: the cap itself reads settled usage only.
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
      pendingCredits: credits + (await outstandingJobCredits(user.id, logger)),
    });
  } catch (error) {
    if (!isFreeTierDailyCapError(error)) throw error;
    throw insufficientCreditsError(
      'This would pass your daily free-tier credit limit. Image tools and other paid tools count toward it; chat on the low-cost models does not.'
    );
  }
}

/** Credits held today by the user's unfinished generation jobs; 0 when the read fails, as the cap itself fails open. */
async function outstandingJobCredits(userId: string, logger: ILogger): Promise<number> {
  try {
    const { generationJobRepository } = await import('@bike4mind/database/models/ai/GenerationJobModel');
    const holds = await generationJobRepository.findOutstandingHoldsForUser(userId, utcMidnight(new Date()));
    return holds.reduce((total, hold) => total + hold.credits, 0);
  } catch (error) {
    logger.warn('[CHEAP_LANE] Could not read outstanding job holds; counting settled spend only', {
      error: error instanceof Error ? error.message : String(error),
    });
    return 0;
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
