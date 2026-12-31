import {
  ForbiddenError,
  getTextModelCost,
  HTTPError,
  isActiveInterventionHold,
  MODEL_TRIAL_MAX_OUTPUT_TOKENS,
  MODEL_TRIAL_MAX_PROMPT_TOKENS,
  MODEL_TRIAL_SETTING_NAMES,
  MODEL_TRIAL_UNAVAILABLE_ERROR_CODE,
  PENDING_FREE_CREDITS_TAG,
  questReplyText,
  readModelTrialSettings,
  type IUserDocument,
  type ModelInfo,
  type ModelTrialOffer,
  type ModelTrialSettings,
} from '@bike4mind/common';
import { modelTrialUseRepository } from '@bike4mind/database/models/billing/ModelTrialUseModel';
import { questRepository } from '@bike4mind/database/models/content/QuestModel';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import type { ILogger } from '@bike4mind/observability';
import type { IChatCompletionServiceOptions } from '@bike4mind/services/llm';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';
import { persistedIsAdmin } from '../auth/apiKeyAdminScope';
import type { ActiveSubscriptionsRequest } from '../entitlements/activeSubscriptions';
import { loadPlatformCatalog, refusePlatformPaidToolSpend } from './cheapLane';
import { createModelTrialBudget, modelTrialBudgetHasRoom } from './cheapLaneBudget';
import { isFreeTierCapUser } from './freeTierDailyCapGate';

/**
 * Free tries of one better text model (b4m-core/common/src/modelTrial.ts) for a personally billed free account in web
 * chat. The turn route is the only caller that grants one, and it hands the grant to the quest processor in memory, so
 * neither a request body nor a queued body can carry it. Every check here fails closed: no offer, or a 403.
 */

/** What the route passes to invoke and process for a granted try. */
export type ModelTrialGrant = {
  modelId: string;
  /** ChatCompletionProcess options: the platform pays from the trial budget, for this model only. */
  processOptions: Required<Pick<IChatCompletionServiceOptions, 'cheapLane' | 'grantedModelId'>>;
  /** The turn ended before it was dispatched: gives the try back. */
  cancel(): Promise<void>;
  /** Call once the quest finished: gives the try back when it failed without an answer. */
  settle(questId: string): Promise<void>;
};

type EligibilityInput = {
  user: IUserDocument;
  req?: ActiveSubscriptionsRequest;
  /** Whether an API key made the request; a key never gets a try. */
  viaApiKey: boolean;
};

/** The settings and model when this account may take tries at all, before counting; null otherwise. Throws on a failed read. */
async function resolveTrial({
  user,
  req,
  viaApiKey,
}: EligibilityInput): Promise<{ settings: ModelTrialSettings; model: ModelInfo } | null> {
  if (viaApiKey) return null;
  const stored = await getSettingsMap(
    { adminSettings: adminSettingsRepository },
    { names: [...MODEL_TRIAL_SETTING_NAMES, 'enforceCredits'] }
  );
  const settings = readModelTrialSettings(key => getSettingsValue(key, stored));
  // Without enforced credits nothing holds or settles the budget.
  if (!settings || getSettingsValue('enforceCredits', stored) !== true) return null;

  const now = new Date();
  if (
    persistedIsAdmin(user) ||
    user.emailVerified !== true ||
    (user.tags ?? []).includes(PENDING_FREE_CREDITS_TAG) ||
    // An intervention hold meters credit holds, which a platform-paid turn does not take.
    (user.interventionHolds ?? []).some(hold => isActiveInterventionHold(hold, now))
  ) {
    return null;
  }
  if (!(await isFreeTierCapUser(user, req, { strict: true }))) return null;

  const catalog = await loadPlatformCatalog();
  const model = catalog.find(entry => entry.id === settings.modelId);
  if (model?.type !== 'text') return null;
  const { createModelAdmission } = await import('./modelAdmission');
  // Only a model the plan locks is worth a try, and every rule but the plan must admit it.
  const ordinary = await createModelAdmission(user, catalog, false, { feature: 'chat', viaApiKey });
  if (await ordinary.admits(model.id)) return null;
  const granted = await createModelAdmission(user, catalog, false, {
    feature: 'chat',
    viaApiKey,
    grantedModelId: model.id,
  });
  return (await granted.admits(model.id)) ? { settings, model } : null;
}

/** A turn holds at least its capped output, so a budget with less left than that would refuse the try. */
const budgetHasRoom = ({ settings, model }: { settings: ModelTrialSettings; model: ModelInfo }) =>
  modelTrialBudgetHasRoom(
    settings.dailyBudgetUsd,
    new Date(),
    getTextModelCost(model, 0, Math.min(model.max_tokens, MODEL_TRIAL_MAX_OUTPUT_TOKENS))
  );

/** The try to offer this account, or null. Reads only; admitModelTrial decides again when one is sent. */
export async function getModelTrialOffer(
  input: EligibilityInput & { logger: ILogger }
): Promise<ModelTrialOffer | null> {
  try {
    const trial = await resolveTrial(input);
    if (!trial) return null;
    const { settings, model } = trial;
    const [used, hasRoom] = await Promise.all([modelTrialUseRepository.used(input.user.id), budgetHasRoom(trial)]);
    const remaining = settings.triesPerAccount - used;
    return remaining > 0 && hasRoom ? { modelId: model.id, modelName: model.name, remaining } : null;
  } catch (error) {
    input.logger.warn('[MODEL_TRIAL] Could not resolve the offer; none is shown', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

const unavailable = () =>
  new ForbiddenError('This free try is not available right now. Send your message on another model.', {
    errorCode: MODEL_TRIAL_UNAVAILABLE_ERROR_CODE,
  });

/**
 * Takes one try for a turn, or throws a 403 `model_trial_unavailable`; it never falls back to an ordinary turn, which
 * would bill the user. The caller has already established a signed-in web session and run the turn gates.
 */
export async function admitModelTrial({
  user,
  req,
  viaApiKey,
  requestedModel,
  billingOrganizationId,
  logger,
}: EligibilityInput & {
  requestedModel: string;
  billingOrganizationId: string | null | undefined;
  logger: ILogger;
}): Promise<ModelTrialGrant> {
  if (billingOrganizationId) throw unavailable();
  let trial: Awaited<ReturnType<typeof resolveTrial>>;
  let claimed = false;
  try {
    trial = await resolveTrial({ user, req, viaApiKey });
    if (trial && trial.model.id === requestedModel && (await budgetHasRoom(trial))) {
      claimed = await modelTrialUseRepository.claim(user.id, trial.settings.triesPerAccount);
    }
  } catch (error) {
    if (error instanceof HTTPError) throw error;
    logger.warn('[MODEL_TRIAL] Could not check a try; refusing it', {
      error: error instanceof Error ? error.message : String(error),
    });
    throw unavailable();
  }
  if (!trial || !claimed) throw unavailable();

  const modelId = trial.model.id;
  logger.info('[MODEL_TRIAL] Try granted', { userId: user.id, model: modelId });
  let open = true;
  const giveBack = async (reason: string) => {
    if (!open) return;
    open = false;
    try {
      await modelTrialUseRepository.giveBack(user.id);
      logger.info('[MODEL_TRIAL] Try given back', { userId: user.id, reason });
    } catch (error) {
      logger.warn('[MODEL_TRIAL] Could not give a try back', {
        userId: user.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  return {
    modelId,
    processOptions: {
      grantedModelId: modelId,
      cheapLane: {
        turn: { model: modelId, webSession: true, laneModels: [modelId] },
        capped: true,
        maxPromptTokens: MODEL_TRIAL_MAX_PROMPT_TOKENS,
        checkToolSpend: refusePlatformPaidToolSpend('Free tries do not include paid tools.'),
        budget: createModelTrialBudget({ userId: user.id, dailyUsd: trial.settings.dailyBudgetUsd, logger }),
      },
    },
    cancel: () => giveBack('not_dispatched'),
    settle: async questId => {
      if (!open) return;
      // An unreadable quest keeps the try counted, since an answer may have been delivered.
      const quest = await questRepository.findById(questId).catch(() => null);
      if (!quest) return;
      // A stop by the user is not a failure.
      if (quest.type === 'error') return giveBack('failed');
      if (!questReplyText(quest)?.trim() && quest.turnStop?.cause !== 'user_stop') return giveBack('no_answer');
      open = false;
    },
  };
}
