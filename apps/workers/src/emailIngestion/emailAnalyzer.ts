import { z } from 'zod';
import mongoose from 'mongoose';
import type { SQSEvent, SQSHandler } from 'aws-lambda';
import {
  adminSettingsRepository,
  apiKeyRepository,
  ingestedEmailRepository,
  User,
  IngestedEmailModel,
  emailTriageItemRepository,
  assistantBriefRepository,
  emailAnalysisAttemptStore as attempts,
  EmailAnalysisRecoveryError,
  type EmailAnalysisStage,
  type EmailAnalysisStageResult,
  type EmailAnalysisUsageFact,
} from '@bike4mind/database';
import { emailAnalysisService, apiKeyService } from '@bike4mind/services';
import { savedPayerOrgId } from '@bike4mind/server-utils/billing/savedPayer';
import { dispatchWithLogger } from '@bike4mind/server-utils/queueHandlers/utils';
import { BadRequestError, NotFoundError, getSettingsByNames } from '@bike4mind/utils';
import {
  getLlmByModel,
  getAvailableModels,
  isLlmTimeoutError,
  SafetyRefusalError,
  type CompletionInfo,
  type ICompletionBackend,
} from '@bike4mind/llm-adapters';
import { Logger } from '@bike4mind/observability';
import { ChatModels, ModelBackend, type ModelInfo } from '@bike4mind/common';
import { triageEmail, EmailTriageReplyError, removeDeletedEmailTriage } from './emailTriage';
import {
  latchUsage,
  priceCompletionUsage,
  timedOutCompletionUsageFields,
  type CompletionUsage,
} from '@bike4mind/services/billing/completionMeter';

type EmailUsage = CompletionUsage & Pick<CompletionInfo, 'cacheWrite1hInputTokens' | 'stopReason'>;
export type EmailRecoveryOwner = { emailId: string; userId: string; organizationId?: string };
export type EmailRecoveryDependencies = {
  resolveBackend(): Promise<{ backend: ICompletionBackend; modelInfo: ModelInfo }>;
  remainingTime(): number;
  canDispatch(stage: EmailAnalysisStage): Promise<boolean>;
};

class EmailDispatchBlocked extends Error {}

// A confirmed rejection before inference can be retried. Missing usage alone also occurs when an
// accepted request loses its acknowledgement, so keep ambiguous failures on the durable path.
const providerRejections = new Map<ModelBackend, z.ZodType>([
  [
    ModelBackend.Bedrock,
    z.object({
      name: z.enum(['ThrottlingException', 'ModelNotReadyException']),
      $metadata: z.object({ httpStatusCode: z.literal(429) }),
    }),
  ],
  [ModelBackend.Anthropic, z.object({ status: z.literal(429), type: z.literal('rate_limit_error') })],
  [ModelBackend.OpenAI, z.object({ status: z.literal(429), code: z.literal('rate_limit_exceeded') })],
]);
const PERSISTENCE_RESERVE_MS = 55_000;
const MIN_DISPATCH_BUDGET_MS = 70_000;
const MAX_PROVIDER_MS = 25_000;
// Match the email analyzer's Lambda timeout in infra/emailIngestion.ts.
const MAX_ANALYZER_RUNTIME_MS = 120_000;

export function meterEmailBackend(
  stage: EmailAnalysisStage,
  owner: EmailRecoveryOwner,
  deps: EmailRecoveryDependencies
): ICompletionBackend {
  const complete: ICompletionBackend['complete'] = async (_model, messages, options, callback) => {
    let attempt = await attempts.get(owner.emailId, stage);
    if (!attempt) attempt = await attempts.register({ ...owner, stage });
    if (attempt.state === 'completed' || attempt.state === 'erased')
      throw new EmailAnalysisRecoveryError('Email stage is terminal; inference will not be repeated');
    if (attempt.state === 'outcome_known') {
      await recordEmailCompletionUsage(owner.emailId, stage);
      const result = await attempts.getResult(attempt);
      if (!result)
        throw new EmailAnalysisRecoveryError('Retained email result has expired; inference will not be repeated');
      if (result.failure) throw savedFailure(result);
      await callback([result.reply], result.info);
      return;
    }
    if (attempt.state === 'dispatched')
      throw new EmailAnalysisRecoveryError('Email dispatch outcome is unresolved; inference will not be repeated');
    if (deps.remainingTime() < MIN_DISPATCH_BUDGET_MS)
      throw new EmailAnalysisRecoveryError('Email stage deferred to preserve recording time');
    const { backend, modelInfo: configuredModel } = await deps.resolveBackend();
    const modelInfo = structuredClone(configuredModel);
    const providerRejection = providerRejections.get(modelInfo.backend);
    // The stage receipt and policy can both change after the handler first read them.
    if (!(await deps.canDispatch(stage))) {
      throw new EmailDispatchBlocked('Email inference is disabled or at capacity');
    }
    if (deps.remainingTime() < MIN_DISPATCH_BUDGET_MS)
      throw new EmailAnalysisRecoveryError('Email stage deferred after model setup to preserve recording time');
    const token = await attempts.claimDispatch(attempt, modelInfo);
    if (!token) throw new EmailAnalysisRecoveryError('Another delivery owns this email stage');
    const providerBudget = Math.min(MAX_PROVIDER_MS, deps.remainingTime() - PERSISTENCE_RESERVE_MS);
    if (providerBudget <= 0) {
      await attempts.releaseUnsentClaim(attempt, token);
      throw new EmailAnalysisRecoveryError('Email stage deferred before provider dispatch');
    }
    const controller = new AbortController();
    const signal = options.abortSignal ? AbortSignal.any([controller.signal, options.abortSignal]) : controller.signal;
    const timeoutError = new Error('Email model completion timed out');
    const timer = setTimeout(() => controller.abort(timeoutError), providerBudget);
    const startedAt = performance.now();
    const usage: EmailUsage = {};
    let reply = '';
    let failure: unknown;
    let timedOut = false;
    let receivedCallback = false;
    try {
      await backend.complete(
        modelInfo.id,
        messages,
        { ...options, retryMode: 'single-attempt', abortSignal: signal },
        async (chunks, info) => {
          receivedCallback = true;
          latchUsage(usage, info);
          if (info?.cacheWrite1hInputTokens !== undefined) usage.cacheWrite1hInputTokens = info.cacheWrite1hInputTokens;
          if (info?.stopReason !== undefined) usage.stopReason = info.stopReason;
          if (!info?.channel) reply += chunks.filter(Boolean).join('');
          await callback(info?.channel ? [] : chunks, info);
        }
      );
      signal.throwIfAborted();
    } catch (error) {
      failure = error;
      const adapterTimeout = isLlmTimeoutError(error);
      timedOut = signal.aborted || adapterTimeout;
      if ((adapterTimeout || error instanceof SafetyRefusalError) && error.usage) {
        const { turnUsage, ...counts } = error.usage;
        latchUsage(usage, { ...counts, turnUsage: turnUsage?.slice() });
      }
      if (error instanceof SafetyRefusalError) usage.stopReason = 'refusal';
      if (controller.signal.aborted) failure = timeoutError;
    } finally {
      clearTimeout(timer);
    }
    const priced = priceCompletionUsage(modelInfo, usage);
    const hasUsage = priced.inputTokens + priced.outputTokens + priced.cachedInputTokens + priced.cacheWriteTokens > 0;
    if (
      failure instanceof Error &&
      !receivedCallback &&
      !hasUsage &&
      !timedOut &&
      providerRejection?.safeParse(failure).success
    ) {
      await attempts.releaseUnsentClaim(attempt, token);
      throw failure;
    }
    const fact: EmailAnalysisUsageFact | undefined = hasUsage
      ? {
          feature: 'operations',
          source: 'system',
          provider: modelInfo.backend,
          model: modelInfo.id,
          ...priced,
          ...priced.priceStamp,
          settledBasis: 'provider',
          creditsCharged: 0,
          status: usage.stopReason === 'refusal' ? 'refusal' : failure ? 'error' : 'ok',
          latencyMs: Math.round(performance.now() - startedAt),
          requestMeta: { stopReason: usage.stopReason?.slice(0, 64) },
          ...(timedOut ? timedOutCompletionUsageFields(priced) : {}),
        }
      : undefined;
    try {
      await attempts.stageOutcome(attempt, token, {
        usage: fact,
        result: {
          reply,
          info: { inputTokens: priced.inputTokens, outputTokens: priced.outputTokens },
          ...(failure
            ? {
                failure: {
                  name: failure instanceof Error ? failure.name : 'Error',
                  message: failure instanceof Error ? failure.message : 'Email model failed',
                },
              }
            : {}),
        },
      });
    } catch (error) {
      const saved = await attempts.get(owner.emailId, stage);
      if (saved?.state !== 'outcome_known' || saved.dispatchToken !== token) throw error;
    }
    await recordEmailCompletionUsage(owner.emailId, stage);
    if (failure) throw failure;
  };
  return { complete } as ICompletionBackend;
}
function savedFailure(result: EmailAnalysisStageResult): Error {
  const error = new Error(result.failure!.message);
  error.name = result.failure!.name;
  return error;
}

async function recordEmailCompletionUsage(emailId: string, stage: EmailAnalysisStage) {
  return attempts.flushUsage(emailId, stage);
}

function logTerminalModelFailure(
  logger: Logger,
  stage: EmailAnalysisStage,
  accounting: 'recorded' | 'unresolved',
  error: unknown
): void {
  if (accounting === 'unresolved') {
    logger.error('Email model stage ended with unresolved provider accounting', { stage });
    return;
  }
  logger.warn(`Email ${stage} ended after a recorded model outcome`, {
    error: error instanceof Error ? error.name : 'Error',
  });
}

const EmailAnalysisPayload = z.object({ emailId: z.string().min(1, 'emailId is required') });
const TRIAGE_MAX_TOKENS = 1200;
function calculateLLMCost(model: string, inputTokens: number, outputTokens: number): number {
  // Pricing per 1M tokens (USD)
  const pricing: Record<string, { input: number; output: number }> = {
    [ChatModels.CLAUDE_5_5_HAIKU_BEDROCK]: { input: 0.1, output: 0.5 },
    [ChatModels.CLAUDE_4_5_HAIKU_BEDROCK]: { input: 0.8, output: 4.0 },
    [ChatModels.CLAUDE_5_SONNET_BEDROCK]: { input: 3.0, output: 15.0 },
    [ChatModels.CLAUDE_4_6_SONNET_BEDROCK]: { input: 3.0, output: 15.0 },
    [ChatModels.CLAUDE_4_OPUS_BEDROCK]: { input: 15.0, output: 75.0 },
    [ChatModels.GPT4o]: { input: 5.0, output: 15.0 },
  };

  const modelPricing = pricing[model] || { input: 3.0, output: 15.0 };

  const inputCost = (inputTokens / 1_000_000) * modelPricing.input;
  const outputCost = (outputTokens / 1_000_000) * modelPricing.output;

  return inputCost + outputCost;
}

/**
 * Safely parse temperature value from AdminSettings
 * Handles both number and string inputs, with validation
 */
function parseTemperature(value: unknown, logger: Logger): number {
  if (typeof value === 'number') {
    if (value >= 0 && value <= 1) {
      return value;
    }
    logger.warn('Temperature out of valid range [0, 1], using default 0.3', { temperature: value });
    return 0.3;
  }

  if (typeof value === 'string') {
    const parsed = parseFloat(value);
    if (!isNaN(parsed) && parsed >= 0 && parsed <= 1) {
      return parsed;
    }
    logger.warn('Invalid temperature string value, using default 0.3', { temperature: value });
    return 0.3;
  }

  logger.warn('Invalid temperature value type, using default 0.3', { temperature: value });
  return 0.3;
}

async function hasReachedDailyAnalysisLimit(userId: string): Promise<boolean> {
  const limit = (await adminSettingsRepository.getSettingsValue('MaxDailyEmailAnalyses')) ?? 100;
  const count = await IngestedEmailModel.countDocuments({
    userId,
    'aiAnalysis.summary': { $exists: true },
    ingestedAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
  });
  return count >= limit;
}

export const dispatch: SQSHandler = dispatchWithLogger(async (event: SQSEvent, context, logger: Logger) => {
  const { emailId } = EmailAnalysisPayload.parse(JSON.parse(event.Records[0].body));
  const remainingTime = () => context.getRemainingTimeInMillis?.() ?? MAX_ANALYZER_RUNTIME_MS;
  logger.updateMetadata({ emailId });
  const receipt = async (stage: EmailAnalysisStage) => {
    const attempt = await attempts.get(emailId, stage);
    if (attempt?.state === 'outcome_known' && attempt.accounting === 'pending')
      return attempts.flushUsage(emailId, stage);
    return attempt;
  };
  const triageCleanup = {
    items: emailTriageItemRepository,
    removeBriefItems: (userId: string, ids: string[]) => assistantBriefRepository.removeEmailSourcedItems(userId, ids),
    logger,
  };
  const email = await ingestedEmailRepository.findById(emailId);
  if (!email) {
    await attempts.eraseEmail(emailId);
    if (!mongoose.isObjectIdOrHexString(emailId)) return;
    // The earlier delivery may have failed to remove derived items after the source was soft-deleted.
    const deleted = await IngestedEmailModel.findOne({ _id: emailId, deletedAt: { $ne: null } })
      .setOptions({ includeDeleted: true })
      .select('userId')
      .lean();
    if (deleted && !(await removeDeletedEmailTriage(triageCleanup, { id: emailId, userId: deleted.userId })))
      throw new EmailAnalysisRecoveryError('Deleted email triage cleanup requires recovery');
    return;
  }
  const analysisAttempt = await receipt('analysis');
  const triageAttempt = await receipt('triage');
  if (analysisAttempt?.state === 'erased' || triageAttempt?.state === 'erased') return;
  if (email.aiAnalysis?.summary && !analysisAttempt) return;
  if (triageAttempt?.state === 'completed') return;
  if (analysisAttempt?.state === 'completed' && !email.aiAnalysis?.summary) return;
  for (const attempt of [analysisAttempt, triageAttempt]) {
    if (
      attempt?.state === 'dispatched' &&
      (!attempt.dispatchedAt || Date.now() - attempt.dispatchedAt.getTime() >= MAX_ANALYZER_RUNTIME_MS)
    )
      logger.error('Email model stage is stuck with an unresolved dispatch', { stage: attempt.stage });
  }

  const user = await User.findById(email.userId);
  if (!user) throw new NotFoundError('Email owner is unavailable');
  const payerOrgId = await savedPayerOrgId(user);
  const owner = {
    emailId,
    userId: email.userId,
    ...(payerOrgId ? { organizationId: payerOrgId } : {}),
  };
  const enabled = Boolean(await adminSettingsRepository.getSettingsValue('EnableEmailAnalysis'));
  // Skip registering idle attempts while analysis is disabled or already at the limit.
  if (!analysisAttempt && (!enabled || (await hasReachedDailyAnalysisLimit(owner.userId)))) return;
  const configuredModel =
    (await adminSettingsRepository.getSettingsValue('EmailAnalysisModel')) || ChatModels.CLAUDE_5_5_HAIKU_BEDROCK;
  const temperature = parseTemperature(
    (await adminSettingsRepository.getSettingsValue('EmailAnalysisTemperature')) || 0.3,
    logger
  );
  const customMetaPrompt = await adminSettingsRepository.getSettingsValue('EmailAnalysisPrompt');
  let resolveBackend: EmailRecoveryDependencies['resolveBackend'];
  resolveBackend = async () => {
    const keys = await apiKeyService.getEffectiveLLMApiKeys(
      email!.userId,
      {
        db: { apiKeys: apiKeyRepository, adminSettings: adminSettingsRepository },
        getSettingsByNames,
      },
      { logger }
    );
    if (!keys) throw new Error('No API keys available for email analysis');
    const models = await getAvailableModels(keys);
    const modelInfo = models.find(model => model.id === configuredModel);
    if (!modelInfo) throw new Error('Configured email model is unavailable');
    const backend = getLlmByModel(keys, { modelInfo, logger, endUserId: email!.userId });
    if (!backend) throw new Error('Could not initialize email model');
    if (!backend.supportsSingleAttempt) {
      logger.error('Configured email adapter does not support single-attempt recovery', {
        backend: modelInfo.backend,
        model: modelInfo.id,
      });
      throw new EmailDispatchBlocked('Configured email adapter does not support single-attempt recovery');
    }
    const selection = { backend, modelInfo };
    resolveBackend = async () => selection;
    return selection;
  };
  const deps: EmailRecoveryDependencies = {
    resolveBackend: () => resolveBackend(),
    remainingTime,
    async canDispatch(stage) {
      if (!(await adminSettingsRepository.getSettingsValue('EnableEmailAnalysis'))) return false;
      if (stage === 'triage') return Boolean(await adminSettingsRepository.getSettingsValue('EnableEmailTriage'));
      return !(await hasReachedDailyAnalysisLimit(owner.userId));
    },
  };
  let analysis = email.aiAnalysis;
  if (!analysis?.summary) {
    try {
      const result = await emailAnalysisService.analyzeEmail(
        emailAnalysisService.emailDocumentToAnalysisInput(email),
        { llm: { backend: meterEmailBackend('analysis', owner, deps) } },
        {
          model: configuredModel,
          temperature,
          metaPrompt: typeof customMetaPrompt === 'string' ? customMetaPrompt : undefined,
          context: { userEmail: email.to[0] },
        }
      );
      const saved = await attempts.get(emailId, 'analysis');
      const executedModel = saved?.model ?? configuredModel;
      const inputTokens = result.tokensUsed?.input ?? 0;
      const outputTokens = result.tokensUsed?.output ?? 0;
      analysis = {
        ...result,
        analyzedAt: new Date(),
        model: executedModel,
        tokensUsed: { input: inputTokens, output: outputTokens },
        costUSD: calculateLLMCost(executedModel, inputTokens, outputTokens),
      };
      await attempts.projectAnalysis(emailId, analysis);
    } catch (error) {
      if (error instanceof EmailDispatchBlocked) return;
      const saved = await attempts.get(emailId, 'analysis');
      if (
        saved?.state === 'outcome_known' &&
        saved.accounting !== 'pending' &&
        (saved.failed || error instanceof BadRequestError)
      ) {
        await attempts.failResult(emailId, 'analysis');
        await attempts.retire(emailId, 'analysis');
        logTerminalModelFailure(logger, 'analysis', saved.accounting, error);
        return;
      }
      throw error;
    }
  }
  const currentAnalysis = await attempts.get(emailId, 'analysis');
  if (currentAnalysis?.state === 'outcome_known') {
    if (!currentAnalysis.projected) await attempts.projectAnalysis(emailId, analysis);
    await attempts.retire(emailId, 'analysis');
  }
  if (!enabled || !(await adminSettingsRepository.getSettingsValue('EnableEmailTriage'))) {
    // Finish projecting a durable outcome even when new triage inference is disabled.
    if ((await receipt('triage'))?.state !== 'outcome_known') return;
  }
  if (await emailTriageItemRepository.existsForEmail(emailId)) {
    const saved = await attempts.get(emailId, 'triage');
    if (saved?.state === 'outcome_known') {
      await attempts.retire(emailId, 'triage');
    }
    return;
  }
  let reply = '';
  let tokensUsed: number | null = null;
  let outcome;
  try {
    outcome = await triageEmail(
      {
        ...triageCleanup,
        throwOnFailure: true,
        enabled: async () => true,
        items: {
          existsForEmail: emailTriageItemRepository.existsForEmail,
          storeForLiveEmail: input => attempts.projectTriage(emailId, input),
          deleteByEmailIds: emailTriageItemRepository.deleteByEmailIds,
        },
        emailExists: async id => (await ingestedEmailRepository.findById(id)) !== null,
        complete: async prompt => {
          const llmBackend = meterEmailBackend('triage', owner, deps);
          await llmBackend.complete(
            configuredModel,
            [{ role: 'user', content: prompt }],
            { maxTokens: TRIAGE_MAX_TOKENS, temperature, stream: false },
            async (chunks: (string | null | undefined)[], info?: CompletionInfo) => {
              if (!info?.channel) reply += chunks.filter(Boolean).join('');
              if (info?.inputTokens !== undefined || info?.outputTokens !== undefined)
                tokensUsed = (info.inputTokens ?? 0) + (info.outputTokens ?? 0);
            }
          );
          const saved = await attempts.get(emailId, 'triage');
          return { reply, model: saved?.model ?? configuredModel, tokensUsed };
        },
      },
      {
        email: {
          id: emailId,
          userId: email.userId,
          from: email.from,
          subject: email.subject,
          date: email.date,
          bodyText: email.bodyText,
        },
        analysis: analysis!,
      }
    );
  } catch (error) {
    if (error instanceof EmailDispatchBlocked) return;
    const attempt = await attempts.get(emailId, 'triage');
    if (
      attempt?.state === 'outcome_known' &&
      attempt.accounting !== 'pending' &&
      (attempt.failed || error instanceof EmailTriageReplyError)
    ) {
      await attempts.failResult(emailId, 'triage');
      await attempts.retire(emailId, 'triage');
      logTerminalModelFailure(logger, 'triage', attempt.accounting, error);
      return;
    }
    throw error;
  }
  if (outcome === 'email_deleted' || outcome === 'source_unavailable') {
    await attempts.eraseEmail(emailId);
    return;
  }
  const saved = await attempts.get(emailId, 'triage');
  if (saved?.state === 'outcome_known') {
    if (saved.accounting === 'pending') throw new EmailAnalysisRecoveryError();
    if (saved.failed) {
      await attempts.retire(emailId, 'triage');
      return;
    }
    if (saved.projected) {
      await attempts.retire(emailId, 'triage');
      return;
    }
  }
  if (saved?.state === 'dispatched')
    throw new EmailAnalysisRecoveryError('Email triage dispatch outcome is unresolved');
});
