import {
  DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
  TooManyRequestsError,
  type FreeTierFeature,
  type IUserDocument,
  type UsageEventFeature,
} from '@bike4mind/common';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import { usageEventRepository } from '@bike4mind/database/models/billing/UsageEventModel';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import type { ILogger } from '@bike4mind/observability';
import type { DailySpendCapRefusal } from '@bike4mind/services/generationJobs';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';
import type { ActiveSubscriptionsRequest } from '../entitlements/activeSubscriptions';
import { isFreeTierCapUser, isFreeTierDailyCapError, utcMidnight } from './freeTierDailyCapGate';
import { recordUserLimitEvent } from './userLimitEvents';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Voice is limited in minutes instead (voice/voiceDailyLimit.ts). */
export type CreditLimitedFeature = Exclude<FreeTierFeature, 'voiceConversation'>;

/**
 * The usage events that count toward each feature. The rest (tool, operations, embedding, transcription,
 * decision, voice) count toward none. Voice v2 turns are recorded, and so counted, as chat.
 */
const COUNTED_USAGE: Record<CreditLimitedFeature, { label: string; usage: readonly UsageEventFeature[] }> = {
  chat: { label: 'chat', usage: ['chat', 'completion_api', 'agent_execution'] },
  tts: { label: 'text-to-speech', usage: ['text_to_speech'] },
  soundEffects: { label: 'sound effect', usage: ['sound_effects'] },
  music: { label: 'music', usage: ['music_generation'] },
  image: { label: 'image', usage: ['image_generation', 'image_edit'] },
  video: { label: 'video', usage: ['video_generation'] },
};

/**
 * Throws the 429 of checkFreeTierDailySpendCap (freeTierDailyCapGate.ts) once a free account has spent the
 * feature's `dailyLimit` today. Same scope as that cap: enforced credits, personal billing, free rate tier,
 * and it fails open on a read error. It runs whether or not the model gate is on.
 *
 * Spend is read before the call and recorded after it, so calls running at once can end the day over the limit.
 */
export async function checkFreeTierFeatureDailyLimit({
  user,
  feature,
  billingOrganizationId,
  req,
  logger,
}: {
  /** The document when the caller has it; an id is looked up only once a limit applies. */
  user: IUserDocument | string;
  feature: CreditLimitedFeature;
  billingOrganizationId?: string | null;
  req?: ActiveSubscriptionsRequest;
  logger: Pick<ILogger, 'info' | 'warn'>;
}): Promise<void> {
  if (billingOrganizationId) return;
  try {
    const settings = await getSettingsMap({ adminSettings: adminSettingsRepository });
    if (getSettingsValue('enforceCredits', settings) !== true) return;
    const limit = getSettingsValue('freeTierFeatureAccess', settings)?.[feature]?.dailyLimit ?? 0;
    if (limit <= 0) return;

    const loaded = typeof user === 'string' ? await userRepository.findById(user) : user;
    if (!loaded || !(await isFreeTierCapUser(loaded, req, { strict: true }))) return;

    const now = new Date();
    const startOfDay = utcMidnight(now);
    const { label, usage } = COUNTED_USAGE[feature];
    const spent = await usageEventRepository.findDailySpendByUserForFeatures(loaded.id, startOfDay, usage);
    if (spent < limit) return;

    await recordUserLimitEvent({
      userId: loaded.id,
      kind: 'free_tier_daily_cap',
      details: { feature, capCredits: limit, spentCredits: Math.ceil(spent) },
    });
    logger.info('[freeTierFeatureDailyLimit] daily limit reached', { userId: loaded.id, feature, spent, limit });
    throw new TooManyRequestsError(`Daily free-tier ${label} limit reached. Try again tomorrow.`, {
      errorCode: DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
      retryAfter: Math.ceil((startOfDay.getTime() + DAY_MS - now.getTime()) / 1000),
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
    const retryAfter = error.additionalInfo?.retryAfter;
    return { message: error.message, retryAfterSeconds: typeof retryAfter === 'number' ? retryAfter : 0 };
  }
}

/** The `checkDailySpendCap` dependency of a generation job that only its feature's limit applies to. */
export const featureDailyLimitCheck =
  (feature: CreditLimitedFeature, logger: Pick<ILogger, 'info' | 'warn'>) =>
  ({ userId, billingOrganizationId }: { userId: string; billingOrganizationId: string | null }) =>
    dailyCapRefusal(() => checkFreeTierFeatureDailyLimit({ user: userId, feature, billingOrganizationId, logger }));
