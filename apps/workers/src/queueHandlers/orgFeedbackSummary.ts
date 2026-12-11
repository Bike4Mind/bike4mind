/**
 * Worker for the org feedback LLM summary: aggregate -> LLM pass -> S3 artifact -> websocket.
 *
 * Runs on the quest-export queue rather than one of its own. A queue here is 1:1 with a lambda in
 * the infra stack, and that lambda already carries everything this needs (Bedrock invoke, the app
 * files bucket, the websocket API, a 10-minute timeout), so the message carries a `jobType` and
 * `questExport.dispatch` routes on it - the same multiplex `sreJob.ts` uses.
 *
 * INHERITED, and deliberately so: the quest-export DLQ, its retry count and its visibility/lambda
 * timeouts. A failure here lands in the quest-export DLQ and pages the quest-export runbook, and a
 * redrive replays the message through the export handler's dispatch. Anyone changing either side's
 * timeout or retry policy is changing both.
 */

import {
  ChatModels,
  ModelBackend,
  type ModelInfo,
  ORG_FEEDBACK_SUMMARY_JOB_TYPE,
  ORG_FEEDBACK_SUMMARY_TAG_LIMIT,
  OrgFeedbackSummaryArtifact,
} from '@bike4mind/common';
import {
  OrgFeedbackSummaryJob,
  adminSettingsRepository,
  apiKeyRepository,
  orgFeedbackReport,
} from '@bike4mind/database';
import { organizationRepository } from '@bike4mind/database/infra';
import {
  orgFeedbackSummaryAttemptStore as attempts,
  OrgFeedbackSummaryRecoveryError,
  type OrgFeedbackSummaryUsageFact,
} from '@bike4mind/database/models/social/OrgFeedbackSummaryAttemptModel';
import { S3Storage } from '@bike4mind/fab-pipeline';
import {
  buildApiKeyTable,
  getAvailableModels,
  getLlmByModel,
  isLlmTimeoutError,
  SafetyRefusalError,
  type CompletionInfo,
} from '@bike4mind/llm-adapters';
import { Logger } from '@bike4mind/observability';
import { apiKeyService } from '@bike4mind/services';
import {
  latchUsage,
  priceCompletionUsage,
  timedOutCompletionUsageFields,
  type CompletionUsage,
} from '@bike4mind/services/billing/completionMeter';
import { getSettingsByNames } from '@bike4mind/utils';
import { sendToClient } from '@bike4mind/server-utils/websocket/utils';
import { Resource } from 'sst';
import { z } from 'zod';

const DEFAULT_SUMMARY_MODEL = ChatModels.CLAUDE_5_5_HAIKU_BEDROCK;
const SUMMARY_MAX_TOKENS = 2000;
const SUMMARY_TIMEOUT_MS = 60_000;
const MIN_SUMMARY_BUDGET_MS = 120_000;
// Backends whose adapters honour `retryMode: 'single-attempt'`, so one dispatch is at most one paid call.
const SINGLE_ATTEMPT_BACKENDS: readonly ModelBackend[] = [
  ModelBackend.Bedrock,
  ModelBackend.Anthropic,
  ModelBackend.OpenAI,
];

class SummaryDispatchBusyError extends Error {}

export type CheckRunBudget = (minimumRemainingMs?: number) => void;
type SummaryUsage = CompletionUsage & Pick<CompletionInfo, 'cacheWrite1hInputTokens' | 'stopReason'>;

export const OrgFeedbackSummaryPayload = z.object({
  jobType: z.literal(ORG_FEEDBACK_SUMMARY_JOB_TYPE),
  summaryJobId: z.string(),
  organizationId: z.string(),
  startDate: z.string(),
  endDate: z.string(),
  userId: z.string(),
});

export type OrgFeedbackSummaryMessage = z.infer<typeof OrgFeedbackSummaryPayload>;

/** Where an org's summaries live in the app files bucket. */
export const summaryS3Key = (organizationId: string, summaryJobId: string) =>
  `org-feedback-summaries/${organizationId}/${summaryJobId}.json`;

async function sendProgress(
  userId: string,
  summaryJobId: string,
  organizationId: string,
  status: 'processing' | 'completed' | 'failed',
  progress: number,
  errorMessage?: string
) {
  await sendToClient(userId, Resource.websocket.managementEndpoint, {
    action: 'org_feedback_summary_progress',
    summaryJobId,
    organizationId,
    status,
    progress,
    ...(errorMessage ? { errorMessage } : {}),
  });
}

const bucketList = (rows: { key: string; count: number }[], limit = rows.length) =>
  rows
    .slice(0, limit)
    .map(row => `- ${row.key}: ${row.count}`)
    .join('\n') || '- none';

/**
 * Renders the aggregate as the prompt's only input.
 *
 * Counts are NOT suppressed at low cell sizes. The same viewer is already reading exact counts,
 * including per-member ones, on the Analysis tab this summary sits in, so rounding here would only
 * make the prose disagree with the panel beside it without withholding anything. What the redaction
 * actually turns on is the fields chosen: no feedback text, no member names, no ids.
 */
function buildPrompt(report: Awaited<ReturnType<typeof orgFeedbackReport>>) {
  // Either cut hides tags: the report's own top-N ceiling, or this prompt's shorter one.
  const tagsPartial = report.byTagTruncated === true || report.byTag.length > ORG_FEEDBACK_SUMMARY_TAG_LIMIT;
  const tagNote = tagsPartial
    ? `\n(only the top ${Math.min(report.byTag.length, ORG_FEEDBACK_SUMMARY_TAG_LIMIT)} tags by count are listed; more tags exist, so do not describe this as the complete tag breakdown)`
    : '';
  return `Feedback window: ${report.range.from} to ${report.range.to}
Total items: ${report.totals.count}

By type:
${bucketList(report.byType)}

By status:
${bucketList(report.byStatus)}

By area of the product:
${bucketList(report.bySubject)}

By tag (items with no tag are absent, so these do not sum to the total):${tagNote}
${bucketList(report.byTag, ORG_FEEDBACK_SUMMARY_TAG_LIMIT)}

By day:
${bucketList(report.byDay.map(row => ({ key: row.day, count: row.count })))}`;
}

async function generateSummary(
  message: OrgFeedbackSummaryMessage,
  promptBody: string,
  model: string,
  checkBudget: CheckRunBudget,
  logger: Logger,
  claimDispatch: (model: ModelInfo) => Promise<void>
) {
  const dbAdapters = {
    db: { apiKeys: apiKeyRepository, adminSettings: adminSettingsRepository },
    getSettingsByNames,
  };
  const coreKeys = await apiKeyService.getEffectiveLLMApiKeys('system', dbAdapters);
  const apiKeyTable = buildApiKeyTable(coreKeys);

  const models = await getAvailableModels(apiKeyTable);
  let modelInfo = models.find(m => m.id === model);
  if (modelInfo && !SINGLE_ATTEMPT_BACKENDS.includes(modelInfo.backend)) {
    logger.warn(`Summary model ${model} lacks single-attempt recovery; using ${DEFAULT_SUMMARY_MODEL}`);
    modelInfo = models.find(m => m.id === DEFAULT_SUMMARY_MODEL);
  }
  if (!modelInfo) throw new Error(`Summary model ${model} is not available`);

  if (!SINGLE_ATTEMPT_BACKENDS.includes(modelInfo.backend))
    throw new Error('Summary model does not support single-attempt recording recovery');

  const llm = getLlmByModel(apiKeyTable, { modelInfo, logger, endUserId: message.userId });
  if (!llm) throw new Error(`Failed to initialize LLM for ${modelInfo.id}`);

  const systemPrompt = `You are summarizing user feedback for the administrators of an organization.

You will be given COUNTS ONLY - no feedback text. Do not invent quotes, examples or individual
reports, and do not attribute anything to a named person.

Write 200-400 words covering:
- the overall volume for the window and how it moved across it
- which types and areas of the product dominate, with the numbers
- what the status mix says about how much is still open
- one or two things worth looking into, phrased as questions the counts raise rather than
  conclusions the counts cannot support`;

  const messages = [
    { role: 'system' as const, content: systemPrompt },
    { role: 'user' as const, content: promptBody },
  ];

  checkBudget(MIN_SUMMARY_BUDGET_MS);
  await claimDispatch(modelInfo);
  const startedAt = performance.now();
  const controller = new AbortController();
  const timeoutError = new Error(`Summary generation timeout after ${SUMMARY_TIMEOUT_MS}ms`);
  const deadline = setTimeout(() => controller.abort(timeoutError), SUMMARY_TIMEOUT_MS);
  const usage: SummaryUsage = {};
  let responseText = '';
  let failure: unknown;
  let timedOut = false;
  try {
    await llm.complete(
      modelInfo.id,
      messages,
      {
        temperature: 0.3,
        maxTokens: SUMMARY_MAX_TOKENS,
        stream: false,
        retryMode: 'single-attempt',
        abortSignal: controller.signal,
      },
      async (texts, info) => {
        latchUsage(usage, info);
        if (info?.cacheWrite1hInputTokens !== undefined) usage.cacheWrite1hInputTokens = info.cacheWrite1hInputTokens;
        if (info?.stopReason !== undefined) usage.stopReason = info.stopReason;
        if (!controller.signal.aborted && texts?.length) responseText += texts.filter(Boolean).join('');
      }
    );
    controller.signal.throwIfAborted();
  } catch (error) {
    failure = error;
    const adapterTimeout = isLlmTimeoutError(error);
    timedOut = controller.signal.aborted || adapterTimeout;
    if ((adapterTimeout || error instanceof SafetyRefusalError) && error.usage) {
      const { turnUsage, ...counts } = error.usage;
      latchUsage(usage, { ...counts, turnUsage: turnUsage?.slice() });
    }
    if (error instanceof SafetyRefusalError) usage.stopReason = 'refusal';
    failure = controller.signal.aborted ? timeoutError : error;
  } finally {
    clearTimeout(deadline);
  }

  if (!failure && !responseText.trim()) failure = new Error('Empty summary response from LLM');
  const priced = priceCompletionUsage(modelInfo, usage);
  const hasUsage = priced.inputTokens + priced.outputTokens + priced.cachedInputTokens + priced.cacheWriteTokens > 0;
  const fact: OrgFeedbackSummaryUsageFact | undefined = hasUsage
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
        requestMeta: { operation: 'org_feedback_summary', stopReason: usage.stopReason?.slice(0, 64) },
        ...(timedOut ? timedOutCompletionUsageFields(priced) : {}),
      }
    : undefined;
  return { summary: responseText.trim(), model: modelInfo.id, usage: fact, failure };
}

export async function runOrgFeedbackSummary(
  message: OrgFeedbackSummaryMessage,
  logger: Logger,
  checkBudget: CheckRunBudget = () => undefined
): Promise<void> {
  const { summaryJobId, organizationId, userId } = message;
  logger.updateMetadata({ handler: 'orgFeedbackSummary', summaryJobId, organizationId, userId });

  const job = await OrgFeedbackSummaryJob.findOne({ summaryJobId });
  let attempt = await attempts.get(summaryJobId);
  if (attempt?.state === 'erased') throw new OrgFeedbackSummaryRecoveryError('Summary attempt has been erased');
  if (
    attempt &&
    attempt.state !== 'completed' &&
    (attempt.organizationId !== organizationId || attempt.requestedBy !== userId)
  )
    throw new OrgFeedbackSummaryRecoveryError('Summary attempt owner does not match the message');
  if (attempt?.state === 'outcome_known') attempt = await attempts.flushUsage(summaryJobId);
  if (!job) {
    if (attempt?.state === 'outcome_known' && attempt.accounting !== 'pending') await attempts.retire(summaryJobId);
    logger.warn(`No summary job record for ${summaryJobId}; dropping message`);
    return;
  }
  if (job.requestedBy !== userId || job.organizationId !== organizationId)
    throw new OrgFeedbackSummaryRecoveryError('Summary job owner does not match the message');
  if (job.status === 'completed') {
    if (attempt?.state === 'outcome_known') await attempts.retire(summaryJobId);
    await sendProgress(userId, summaryJobId, organizationId, 'completed', 100);
    return;
  }
  // A SQS redelivery of a durably failed job has nothing left to recover; rethrowing would only reach the shared DLQ.
  if (job.status === 'failed' && attempt?.state === 'completed') {
    logger.warn(`Summary job ${summaryJobId} already failed with a terminal attempt; dropping redelivery`);
    return;
  }

  let ownedToken: string | undefined;
  try {
    checkBudget();
    if (!attempt) {
      if (job.status !== 'pending')
        throw new OrgFeedbackSummaryRecoveryError(
          'Legacy summary dispatch is unresolved; inference will not be repeated'
        );
      attempt = await attempts.register({ summaryJobId, requestedBy: userId, organizationId });
    }
    if (attempt.state === 'completed')
      throw new OrgFeedbackSummaryRecoveryError('Summary attempt is terminal; inference will not be repeated');
    if (
      attempt.state === 'dispatched' &&
      attempt.dispatchedAt &&
      Date.now() - attempt.dispatchedAt.getTime() < MIN_SUMMARY_BUDGET_MS
    )
      throw new SummaryDispatchBusyError();
    if (attempt.state === 'dispatched')
      throw new OrgFeedbackSummaryRecoveryError('Provider outcome is unresolved; inference will not be repeated');
    if (attempt.state === 'registered') {
      await sendProgress(userId, summaryJobId, organizationId, 'processing', 10);
      const members = await organizationRepository.findMemberUserIds(organizationId);
      const report = await orgFeedbackReport({
        organizationId,
        from: new Date(message.startDate),
        to: new Date(message.endDate),
        members,
      });
      await sendProgress(userId, summaryJobId, organizationId, 'processing', 40);
      const model =
        (await adminSettingsRepository.getSettingsValue('OrgFeedbackSummaryModel')) || DEFAULT_SUMMARY_MODEL;
      let token: string | null = null;
      const generated = await generateSummary(
        message,
        buildPrompt(report),
        model,
        checkBudget,
        logger,
        async modelInfo => {
          token = await attempts.claimDispatch(attempt!, modelInfo);
          if (!token) throw new SummaryDispatchBusyError();
          ownedToken = token;
        }
      );
      const artifact: OrgFeedbackSummaryArtifact | undefined = generated.failure
        ? undefined
        : {
            summaryJobId,
            organizationId,
            range: report.range,
            generatedAt: new Date().toISOString(),
            model: generated.model,
            summary: generated.summary,
            counts: {
              totals: report.totals,
              byDay: report.byDay,
              bySubject: report.bySubject,
              byType: report.byType,
              byStatus: report.byStatus,
              byTag: report.byTag,
              byTagTruncated: report.byTagTruncated,
            },
          };
      try {
        await attempts.stageOutcome(attempt, token!, {
          usage: generated.usage,
          artifact,
          ...(generated.failure
            ? {
                failure: {
                  name: generated.failure instanceof Error ? generated.failure.name : 'Error',
                  message: generated.failure instanceof Error ? generated.failure.message : 'Unknown provider failure',
                },
              }
            : {}),
        });
        attempt = await attempts.flushUsage(summaryJobId);
      } catch (recordingError) {
        if (generated.failure) {
          logger.error('Summary provider failed with pending recording recovery');
          throw generated.failure;
        }
        throw recordingError;
      }
      if (generated.failure) throw generated.failure;
    }
    if (attempt.outcome?.failure) {
      const failure = new Error(attempt.outcome.failure.message);
      failure.name = attempt.outcome.failure.name;
      throw failure;
    }
    if (!attempt.outcome?.artifact) throw new OrgFeedbackSummaryRecoveryError('Summary outcome is unavailable');
    checkBudget();
    const key = summaryS3Key(organizationId, summaryJobId);
    if (!attempt.artifactStored) {
      await new S3Storage(Resource.appFilesBucket.name).upload(JSON.stringify(attempt.outcome.artifact), key, {
        ContentType: 'application/json',
      });
      await attempts.markArtifactStored(summaryJobId);
    }
    await OrgFeedbackSummaryJob.updateOne(
      { summaryJobId, requestedBy: userId, organizationId, status: { $ne: 'completed' } },
      { status: 'completed', s3Key: key, activeKey: summaryJobId },
      { runValidators: true }
    );
    await attempts.retire(summaryJobId);
  } catch (error) {
    if (error instanceof SummaryDispatchBusyError) return;
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    logger.error(`Org feedback summary ${summaryJobId} failed: ${errorMessage}`);
    let marked = false;
    try {
      marked = await attempts.markFailed(
        { summaryJobId, requestedBy: userId, organizationId },
        errorMessage,
        ownedToken,
        attempt?.state === 'outcome_known'
      );
      if (marked && attempt?.state === 'outcome_known' && attempt.accounting !== 'pending' && attempt.outcome?.failure)
        await attempts.retire(summaryJobId);
    } catch (updateError) {
      logger.error(`Failed to mark summary job ${summaryJobId} as failed: ${String(updateError)}`);
    }
    if (!marked) throw error;
    try {
      await sendProgress(userId, summaryJobId, organizationId, 'failed', 100, errorMessage);
    } catch (progressError) {
      logger.error(`Failed to send failure progress for summary job ${summaryJobId}: ${String(progressError)}`);
    }
    throw error;
  }
  try {
    await sendProgress(userId, summaryJobId, organizationId, 'completed', 100);
  } catch (progressError) {
    logger.error(`Failed to send completion progress for summary job ${summaryJobId}: ${String(progressError)}`);
  }
}
