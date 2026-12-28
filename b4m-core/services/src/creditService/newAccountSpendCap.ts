import type { InterventionSpendWindow } from './interventionSpendGate';
import {
  CHEAP_LANE_SETTING_NAMES,
  shouldExcludeCheapLaneSpend,
  decideCheapLane,
  insufficientCreditsError,
  isNewAccountSpendCapped,
  readCheapLaneSettings,
  type CheapLaneTurn,
  type IAdminSettingsRepository,
  type NewAccountSpendCapUser,
} from '@bike4mind/common';
import type { ILogger } from '@bike4mind/observability';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';

/**
 * Spend-velocity cap for young accounts, paid or not: stolen-card credits are only worth stealing if
 * they can be burned before the chargeback lands. Applies to the user's own credits (bought or
 * granted). Org-billed usage is exempt: the org pool has its own per-member caps, and its owner,
 * not the member, answers for the spend.
 *
 * Every credit hold calls this before any balance moves: holdCredits (creditHold.ts), the completion
 * holds (apps/client/server/billing/completionCreditHolds.ts), ChatCompletionProcess's inline
 * reservation, the agent executor's iteration gate and voice session holds. A multi-job image batch
 * is also checked as a whole before its per-job holds (generationJobs/createJob.ts checkBatchSpendCap).
 *
 * Cheap lane (b4m-core/common/src/cheapLane.ts): a caller that passes `cheapLane` lets a lane turn skip the
 * hourly and daily caps here, holding it instead to Cheap Lane - Daily Credit Ceiling over the last 24 hours of
 * settled lane spend, and leaves lane spend out of a frontier turn's totals. While the lane is active, a caller that
 * names no model (a hold path, a tool charge) also counts ordinary spend only. Only ChatCompletionProcess's
 * reservation (for a host that applies the cheap-lane limits) and the CLI completion holds pass it; holdCredits, the
 * agent executor, voice, image batches and paid tools in a lane turn pass no model and get the ordinary caps.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const SETTING_NAMES = [
  'enforceCredits',
  'newAccountSpendCapDays',
  'newAccountHourlySpendCapCredits',
  'newAccountDailySpendCapCredits',
  ...CHEAP_LANE_SETTING_NAMES,
] as const;

/** Credits spent at `at`: a settled ledger bucket or a hold still outstanding. */
export type SpendSample = { at: Date; credits: number };

export type NewAccountSpendCapAdapters = {
  adminSettings: Pick<IAdminSettingsRepository, 'findAll' | 'findBySettingNames'>;
  /**
   * Settled AI spend on the user's own credits since `since`, plus their holds not yet settled. With
   * `excludeCheapLane`, only ledger rows with a recorded lane admission are left out. Holds always count.
   */
  personalSpendSince(
    userId: string,
    since: Date,
    /** `onlyCheapLane`: settled ledger rows with a recorded lane admission only, and no holds. */
    options?: { excludeCheapLane?: boolean; onlyCheapLane?: boolean }
  ): Promise<SpendSample[]>;
  /**
   * Told about each refusal, e.g. to alert LiveOps (packages/server-utils/src/billing/fraudBlockAlert.ts).
   * Best-effort: a failure is logged and the refusal stands.
   */
  onRefused?(event: NewAccountSpendCapRefusalEvent): Promise<void>;
  /** Meters a limit intervention hold (interventionSpendGate.ts); without it, such a hold refuses all spend. */
  interventionSpendWindow?: InterventionSpendWindow;
};

export { isNewAccountSpendCapped, type NewAccountSpendCapUser };

export type SpendCapLimits = { hourlyCredits: number; dailyCredits: number };

export type NewAccountSpendCapRefusal = {
  window: 'hour' | 'day';
  capCredits: number;
  spentCredits: number;
  /** When enough spend ages out of the window for this request to fit; null when it never can. */
  resetsAt: Date | null;
};

export type NewAccountSpendCapRefusalEvent = {
  userId: string;
  refusal: NewAccountSpendCapRefusal;
  requestedCredits: number;
  /** The refusal came from the cheap lane's daily credit ceiling, not the ordinary caps. */
  cheapLane?: true;
};

const WINDOWS = [
  { window: 'hour', ms: HOUR_MS, limit: 'hourlyCredits' },
  { window: 'day', ms: DAY_MS, limit: 'dailyCredits' },
] as const;

function refusalFor(
  samples: SpendSample[],
  requestedCredits: number,
  now: Date,
  window: (typeof WINDOWS)[number],
  capCredits: number
): NewAccountSpendCapRefusal | null {
  if (capCredits <= 0) return null;
  const windowStart = now.getTime() - window.ms;
  const inWindow = samples.filter(sample => sample.at.getTime() > windowStart).sort((a, b) => +a.at - +b.at);
  const spentCredits = inWindow.reduce((sum, sample) => sum + sample.credits, 0);
  if (spentCredits + requestedCredits <= capCredits) return null;

  let resetsAt: Date | null = null;
  if (requestedCredits <= capCredits) {
    let remaining = spentCredits;
    for (const sample of inWindow) {
      remaining -= sample.credits;
      if (remaining + requestedCredits <= capCredits) {
        // Ledger samples are floored to the minute: the next whole minute never promises a reset too early.
        resetsAt = new Date(Math.floor((sample.at.getTime() + window.ms) / MINUTE_MS) * MINUTE_MS + MINUTE_MS);
        break;
      }
    }
  }
  return { window: window.window, capCredits, spentCredits, resetsAt };
}

/** Pure decision: the binding window's refusal (the one that frees up last), or null to allow. */
export function evaluateSpendWindows(params: {
  samples: SpendSample[];
  requestedCredits: number;
  now: Date;
  limits: SpendCapLimits;
}): NewAccountSpendCapRefusal | null {
  const { samples, requestedCredits, now, limits } = params;
  const refusals = WINDOWS.map(window =>
    refusalFor(samples, requestedCredits, now, window, limits[window.limit])
  ).filter((refusal): refusal is NewAccountSpendCapRefusal => refusal !== null);
  if (refusals.length === 0) return null;
  return refusals.reduce((binding, refusal) => {
    if (binding.resetsAt === null) return binding;
    if (refusal.resetsAt === null) return refusal;
    return refusal.resetsAt > binding.resetsAt ? refusal : binding;
  });
}

const formatCredits = (credits: number) => Math.ceil(credits).toLocaleString('en-US');

function formatResetTime(resetsAt: Date, now: Date): string {
  const time = `${String(resetsAt.getUTCHours()).padStart(2, '0')}:${String(resetsAt.getUTCMinutes()).padStart(2, '0')} UTC`;
  if (resetsAt.toISOString().slice(0, 10) === now.toISOString().slice(0, 10)) return time;
  const day = resetsAt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return `${day}, ${time}`;
}

export function newAccountSpendCapMessage(
  refusal: NewAccountSpendCapRefusal,
  requestedCredits: number,
  now: Date
): string {
  const limit = `New accounts can spend up to ${formatCredits(refusal.capCredits)} credits per ${refusal.window}`;
  if (refusal.resetsAt === null) {
    return `${limit}, and this request needs about ${formatCredits(requestedCredits)}. Try a smaller model or a shorter request.`;
  }
  return `${limit}; this resets at ${formatResetTime(refusal.resetsAt, now)}.`;
}

/**
 * The refusal message when `requestedCredits` would take a young account over its hourly or daily
 * cap, else null. Counts settled spend, outstanding holds and the request itself, so one large
 * request cannot jump the cap.
 */
export async function checkNewAccountSpendCap(
  params: {
    user: NewAccountSpendCapUser;
    requestedCredits: number;
    /** Org-billed usage follows the org's own limits. */
    billedToOrganization: boolean;
    /** The request's model against the cheap lane; absent counts the request as before the lane existed. */
    cheapLane?: CheapLaneTurn;
    logger?: ILogger;
    now?: Date;
  },
  adapters: NewAccountSpendCapAdapters
): Promise<string | null> {
  const { user, requestedCredits, billedToOrganization, logger } = params;
  if (billedToOrganization || requestedCredits <= 0) return null;
  const now = params.now ?? new Date();

  const settings = await getSettingsMap(adapters, { names: [...SETTING_NAMES] });
  if (getSettingsValue('enforceCredits', settings) !== true) return null;
  const accountAgeDays = getSettingsValue('newAccountSpendCapDays', settings) ?? 0;
  if (!isNewAccountSpendCapped(user, accountAgeDays, now)) return null;
  const laneSettings = readCheapLaneSettings(key => getSettingsValue(key, settings));
  const lane = decideCheapLane(laneSettings, params.cheapLane);
  const since = new Date(now.getTime() - DAY_MS);
  // Before the ordinary limits are read, so the lane ceiling holds whatever they are set to.
  if (lane === 'lane') {
    // A lane turn is held to the lane's own daily ceiling (positive whenever the lane is active).
    const laneSamples = await adapters.personalSpendSince(user.id, since, { onlyCheapLane: true });
    const laneRefusal = evaluateSpendWindows({
      samples: laneSamples,
      requestedCredits,
      now,
      limits: { hourlyCredits: 0, dailyCredits: laneSettings.dailySpendCapCredits },
    });
    if (!laneRefusal) {
      logger?.info('[NEW_ACCOUNT_SPEND_CAP] Cheap-lane request held to the lane ceiling only', {
        userId: user.id,
        model: params.cheapLane?.model,
        requestedCredits,
      });
      return null;
    }
    logger?.warn('[NEW_ACCOUNT_SPEND_CAP] Cheap-lane request refused at the lane ceiling', {
      userId: user.id,
      model: params.cheapLane?.model,
      capCredits: laneRefusal.capCredits,
      spentCredits: laneRefusal.spentCredits,
      requestedCredits,
    });
    await notifyRefused(adapters, { userId: user.id, refusal: laneRefusal, requestedCredits, cheapLane: true }, logger);
    const limit = `New accounts can spend up to ${formatCredits(laneRefusal.capCredits)} credits a day on the low-cost models`;
    return laneRefusal.resetsAt === null
      ? `${limit}, and this request needs about ${formatCredits(requestedCredits)}. Try a shorter request.`
      : `${limit}; this resets at ${formatResetTime(laneRefusal.resetsAt, now)}.`;
  }

  const limits: SpendCapLimits = {
    hourlyCredits: getSettingsValue('newAccountHourlySpendCapCredits', settings) ?? 0,
    dailyCredits: getSettingsValue('newAccountDailySpendCapCredits', settings) ?? 0,
  };
  if (limits.hourlyCredits <= 0 && limits.dailyCredits <= 0) return null;

  const samples = shouldExcludeCheapLaneSpend(lane, params.cheapLane, laneSettings)
    ? await adapters.personalSpendSince(user.id, since, { excludeCheapLane: true })
    : await adapters.personalSpendSince(user.id, since);
  const refusal = evaluateSpendWindows({ samples, requestedCredits, now, limits });
  if (!refusal) return null;

  logger?.warn('[NEW_ACCOUNT_SPEND_CAP] Request refused', {
    userId: user.id,
    window: refusal.window,
    capCredits: refusal.capCredits,
    spentCredits: refusal.spentCredits,
    requestedCredits,
    resetsAt: refusal.resetsAt?.toISOString() ?? null,
  });
  await notifyRefused(adapters, { userId: user.id, refusal, requestedCredits }, logger);
  return newAccountSpendCapMessage(refusal, requestedCredits, now);
}

async function notifyRefused(
  adapters: NewAccountSpendCapAdapters,
  event: NewAccountSpendCapRefusalEvent,
  logger: ILogger | undefined
): Promise<void> {
  try {
    await adapters.onRefused?.(event);
  } catch (error) {
    logger?.error('[NEW_ACCOUNT_SPEND_CAP] Refusal notification failed', {
      userId: event.userId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** checkNewAccountSpendCap, throwing the 422 `insufficient_credits` every hold path already surfaces. */
export async function assertNewAccountSpendWithinCap(
  params: Parameters<typeof checkNewAccountSpendCap>[0],
  adapters: NewAccountSpendCapAdapters
): Promise<void> {
  const message = await checkNewAccountSpendCap(params, adapters);
  if (message) throw insufficientCreditsError(message);
}
