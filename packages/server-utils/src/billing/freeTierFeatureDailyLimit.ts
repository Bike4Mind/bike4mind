import {
  DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
  decideCheapLane,
  readCheapLaneSettings,
  shouldExcludeCheapLaneSpend,
  TooManyRequestsError,
  type CheapLaneTurn,
  type FreeTierFeature,
  type GenerationJobKind,
  type IUserDocument,
  type UsageEventFeature,
} from '@bike4mind/common';
import { generationJobRepository } from '@bike4mind/database/models/ai/GenerationJobModel';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import { pendingCreditHoldRepository } from '@bike4mind/database/models/billing/PendingCreditHoldModel';
import { usageEventRepository } from '@bike4mind/database/models/billing/UsageEventModel';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import type { ILogger } from '@bike4mind/observability';
import type { DailySpendCapRefusal } from '@bike4mind/services/generationJobs';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';
import type { RateLimitErrorInfo } from '../cli/auth';
import type { ActiveSubscriptionsRequest } from '../entitlements/activeSubscriptions';
import { isFreeTierCapUser, isFreeTierDailyCapError, utcMidnight } from './freeTierDailyCapGate';
import { recordUserLimitEvent } from './userLimitEvents';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Voice is limited in minutes instead (voice/voiceDailyLimit.ts). */
export type CreditLimitedFeature = Exclude<FreeTierFeature, 'voiceConversation'>;

/** The credit hold label of a submitted transform batch, which settles on a later poll. */
export const BATCH_TRANSFORMS_LABEL = 'batch transforms';

/**
 * The usage events that count toward each feature. The rest (tool, operations, embedding, transcription,
 * decision, voice) count toward none. Voice v2 turns are recorded as chat. Billed text helpers such as
 * prompt optimization and auto-naming are recorded as completion_api and also count toward chat.
 * `jobs` (by kind) and `holds` (by label) count at their reserved credits until they settle. Any other work,
 * chat turns and agent runs included, counts once its usage is recorded.
 */
const COUNTED_USAGE: Record<
  CreditLimitedFeature,
  { label: string; usage: readonly UsageEventFeature[]; jobs?: GenerationJobKind; holds?: string }
> = {
  chat: { label: 'chat', usage: ['chat', 'completion_api', 'agent_execution'], holds: BATCH_TRANSFORMS_LABEL },
  tts: { label: 'text-to-speech', usage: ['text_to_speech'], jobs: 'speech' },
  soundEffects: { label: 'sound effect', usage: ['sound_effects'], jobs: 'sound_effect' },
  music: { label: 'music', usage: ['music_generation'], jobs: 'music' },
  image: { label: 'image', usage: ['image_generation', 'image_edit'], jobs: 'image' },
  video: { label: 'video', usage: ['video_generation'], jobs: 'video' },
};

/**
 * Throws the 429 of checkFreeTierDailySpendCap (freeTierDailyCapGate.ts) once a free account has spent the
 * feature's `dailyLimit` today. Same scope as that cap: enforced credits, personal billing, free rate tier,
 * and it fails open on a read error. It runs whether or not the model gate is on.
 *
 * The chat limit follows the overall cap's cheap-lane rules. Lane turns use cheapLaneDailySpendCapCredits.
 * Frontier turns and checks without a model can exclude recorded lane spend while the lane is active.
 * With Web Only on, API key and CLI turns count all chat spend. All turns count it while the lane is off.
 *
 * Spend is read before the call and recorded after it, so calls running at once can end the day over the limit.
 */
export async function checkFreeTierFeatureDailyLimit({
  user,
  feature,
  billingOrganizationId,
  req,
  cheapLane,
  logger,
}: {
  /** The document when the caller has it; an id is looked up only once a limit applies. */
  user: IUserDocument | string;
  feature: CreditLimitedFeature;
  billingOrganizationId?: string | null;
  req?: ActiveSubscriptionsRequest;
  /** The chat turn as checkFreeTierDailySpendCap receives it; the other features ignore it. */
  cheapLane?: CheapLaneTurn;
  logger: Pick<ILogger, 'info' | 'warn'>;
}): Promise<void> {
  if (billingOrganizationId) return;
  try {
    const settings = await getSettingsMap({ adminSettings: adminSettingsRepository });
    if (getSettingsValue('enforceCredits', settings) !== true) return;
    const limit = getSettingsValue('freeTierFeatureAccess', settings)?.[feature]?.dailyLimit ?? 0;
    if (limit <= 0) return;

    const laneSettings = readCheapLaneSettings(key => getSettingsValue(key, settings));
    const lane = decideCheapLane(laneSettings, cheapLane);
    if (feature === 'chat' && lane === 'lane') return;
    const excludeLaneSpend = feature === 'chat' && shouldExcludeCheapLaneSpend(lane, cheapLane, laneSettings);

    const loaded = typeof user === 'string' ? await userRepository.findById(user) : user;
    if (!loaded || !(await isFreeTierCapUser(loaded, req, { strict: true }))) return;

    const { label, usage, jobs, holds } = COUNTED_USAGE[feature];
    const readSpend = async (now: Date) => {
      const startOfDay = utcMidnight(now);
      let spent = await usageEventRepository.findDailySpendByUserForFeatures(
        loaded.id,
        startOfDay,
        usage,
        excludeLaneSpend ? { cheapLane: 'exclude' } : undefined
      );
      // Read after the usage events: work that settles in between is missed once, never counted twice.
      if (spent < limit && jobs) {
        spent += await generationJobRepository.sumUnsettledCreditsForUser(loaded.id, jobs, startOfDay);
      }
      if (spent < limit && holds) {
        spent += await pendingCreditHoldRepository.sumOutstandingForUser(loaded.id, holds, startOfDay, now);
      }
      return { spent, resetAt: startOfDay.getTime() + DAY_MS };
    };

    let window = await readSpend(new Date());
    let checkedAt = Date.now();
    // A read can finish after midnight. Use the new window for the decision and Retry-After.
    if (checkedAt >= window.resetAt) {
      window = await readSpend(new Date(checkedAt));
      checkedAt = Date.now();
    }
    const { spent, resetAt } = window;
    if (spent < limit) return;

    await recordUserLimitEvent({
      userId: loaded.id,
      kind: 'free_tier_daily_cap',
      details: { feature, capCredits: limit, spentCredits: Math.ceil(spent) },
    });
    logger.info('[freeTierFeatureDailyLimit] daily limit reached', { userId: loaded.id, feature, spent, limit });
    throw new TooManyRequestsError(`Daily free-tier ${label} limit reached. It resets at 00:00 UTC.`, {
      errorCode: DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
      retryAfter: Math.ceil((resetAt - checkedAt) / 1000),
    });
  } catch (error) {
    if (error instanceof TooManyRequestsError) throw error;
    logger.warn('[freeTierFeatureDailyLimit] limit check failed; allowing request', { feature, error });
  }
}

/** Runs a daily cap check and returns its refusal as a value, as the generation-job services take it. */
export async function dailyCapRefusal(check: () => Promise<unknown>): Promise<DailySpendCapRefusal | undefined> {
  try {
    await check();
    return undefined;
  } catch (error) {
    if (!isFreeTierDailyCapError(error)) throw error;
    const { retryAfter, rateLimitHeaders }: RateLimitErrorInfo = error.additionalInfo ?? {};
    return {
      message: error.message,
      retryAfterSeconds: Number(retryAfter ?? 0),
      ...(rateLimitHeaders && { rateLimitHeaders }),
    };
  }
}
