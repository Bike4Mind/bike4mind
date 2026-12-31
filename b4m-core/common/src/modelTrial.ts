/**
 * Free tries of one better text model: a free account may send a few web chat turns on a model its plan does not
 * include, paid by the platform out of a daily budget. Off until an admin sets all three settings. Eligibility, the
 * per-account count and the budget are server-side (packages/server-utils/src/billing/modelTrial.ts); a client only
 * asks for a try.
 */

/** Every setting a try reads; pass to getSettingsMap({ names }) when reading a subset. */
export const MODEL_TRIAL_SETTING_NAMES = [
  'modelTrialTriesPerAccount',
  'modelTrialModelId',
  'modelTrialDailyBudgetUsd',
] as const;
export type ModelTrialSettingName = (typeof MODEL_TRIAL_SETTING_NAMES)[number];

export type ModelTrialSettings = {
  /** Tries per account, ever. */
  triesPerAccount: number;
  modelId: string;
  /** USD the platform pays per UTC day for tries, across all accounts. */
  dailyBudgetUsd: number;
};

/** Prompt-token ceiling of a try; older history is trimmed to fit it. */
export const MODEL_TRIAL_MAX_PROMPT_TOKENS = 32_000;
/** Output ceiling of a try, thinking included. */
export const MODEL_TRIAL_MAX_OUTPUT_TOKENS = 8_000;

/** `errorCode` of the 403 that answers a try the server does not grant. Nothing ran and nothing was charged. */
export const MODEL_TRIAL_UNAVAILABLE_ERROR_CODE = 'model_trial_unavailable';

/** The try a signed-in web account can take now. */
export type ModelTrialOffer = { modelId: string; modelName: string; remaining: number };
/** Body of GET /api/model-trial; null hides the offer. */
export type ModelTrialResponse = { offer: ModelTrialOffer | null };

/** Reads the settings through `get`; null while any of the three is unset, which turns the feature off. */
export function readModelTrialSettings(get: (key: ModelTrialSettingName) => unknown): ModelTrialSettings | null {
  const triesPerAccount = get('modelTrialTriesPerAccount');
  const modelId = get('modelTrialModelId');
  const dailyBudgetUsd = get('modelTrialDailyBudgetUsd');
  if (typeof triesPerAccount !== 'number' || !Number.isInteger(triesPerAccount) || triesPerAccount < 1) return null;
  if (typeof modelId !== 'string' || !modelId.trim()) return null;
  if (typeof dailyBudgetUsd !== 'number' || !Number.isFinite(dailyBudgetUsd) || dailyBudgetUsd <= 0) return null;
  return { triesPerAccount, modelId: modelId.trim(), dailyBudgetUsd };
}
