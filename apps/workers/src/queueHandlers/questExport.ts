import { randomUUID } from 'node:crypto';
import {
  QuestMasterPlan,
  Quest,
  FabFile,
  fabFileRepository,
  userRepository,
  apiKeyRepository,
  adminSettingsRepository,
} from '@bike4mind/database';
import { createBoundedZeroCreditOperationalUsageStore } from '@bike4mind/database/zero-credit-operational-usage';
import { secureParameters, getSettingsByNames } from '@bike4mind/utils';
import {
  getLlmByModel,
  getAvailableModels,
  isLlmTimeoutError,
  SafetyRefusalError,
  type CompletionInfo,
} from '@bike4mind/llm-adapters';
import { Logger } from '@bike4mind/observability';
import { S3Storage } from '@bike4mind/fab-pipeline';
import { savedPayerOrgId } from '@bike4mind/server-utils/billing/savedPayer';
import { dispatchWithLogger } from '@bike4mind/server-utils/queueHandlers/utils';
import { sendToClient } from '@bike4mind/server-utils/websocket/utils';
import { getFilesStorage, getGeneratedImageStorage } from '@bike4mind/server-utils/utils/storage/index';
import { filterReadableQuests } from '@bike4mind/server-utils/utils/sessionAccess';
import { userCanAccessGeneratedImage } from '@bike4mind/server-utils/utils/generatedImageAccess';
import { generatedKeyFromProxyPath } from '@bike4mind/server-utils/utils/appFileProxy';
import { apiKeyService, recordOperationalUsage } from '@bike4mind/services';
import {
  latchUsage,
  priceCompletionUsage,
  timedOutCompletionUsageFields,
  type CompletionUsage,
} from '@bike4mind/services/billing/completionMeter';
import { aiAccessDeniedMessage } from '@bike4mind/services/userService/accountState';
import {
  ChatModels,
  isImageServeable,
  ORG_FEEDBACK_SUMMARY_JOB_TYPE,
  stripSearchResultCardFences,
  type CitableSource,
  type IUserDocument,
} from '@bike4mind/common';
import {
  OrgFeedbackSummaryPayload,
  runOrgFeedbackSummary,
  type CheckRunBudget,
} from '@workers/queueHandlers/orgFeedbackSummary';
import { getSubQuestStatusIcon } from '@bike4mind/server-utils/shared/subQuestStatusPresentation';
import { extractReplies } from '@bike4mind/server-utils/shared/replyUtils';
import { z } from 'zod';
import { Resource } from 'sst';
import { createZipBuffer } from './createZipBuffer';
import path from 'path';

const USAGE_LOOKUP_TIMEOUT_MS = 10_000;
const USAGE_WRITE_TIMEOUT_MS = 20_000;

const QuestExportPayload = z.object({
  exportJobId: z.string(),
  planId: z.string(),
  userId: z.string(),
});

/**
 * This queue carries two job types. See `orgFeedbackSummary.ts` for why the summary rides here
 * instead of getting a queue of its own, and for what it inherits by doing so.
 *
 * A plain union rather than `z.discriminatedUnion`, because messages already in flight when this
 * ships carry no `jobType` at all and must still parse as an export - a discriminated union needs
 * the key present on every arm.
 */
const QueuePayload = z.union([
  OrgFeedbackSummaryPayload,
  QuestExportPayload.extend({ jobType: z.literal('questExport').optional() }),
]);

type ExportStatus = 'assembling' | 'downloading_images' | 'summarizing' | 'zipping' | 'completed' | 'failed';

// Summary generation constants
const SUMMARY_MODEL = ChatModels.CLAUDE_5_5_HAIKU_BEDROCK;
const SUMMARY_MAX_INPUT_CHARS = 100000; // ~25K tokens - enough for most content
const SUMMARY_MAX_TOKENS = 2000; // Output limit for summary
const SUMMARY_TIMEOUT_MS = 60000; // 1 minute timeout

type SummaryUsage = CompletionUsage & Pick<CompletionInfo, 'cacheWrite1hInputTokens' | 'stopReason'>;

async function sendProgress(
  userId: string,
  endpoint: string,
  exportJobId: string,
  planId: string,
  status: ExportStatus,
  progress: number,
  detail?: string,
  extras?: { downloadUrl?: string; filename?: string; errorMessage?: string; droppedQuestCount?: number }
) {
  await sendToClient(userId, endpoint, {
    action: 'quest_export_progress',
    exportJobId,
    planId,
    status,
    progress,
    detail,
    ...extras,
  });
}

/**
 * Extracts S3 image URLs from markdown content and images arrays.
 * Returns an array of unique URLs.
 */
function extractImageUrls(content: string, imageArrays: string[][]): string[] {
  const urls = new Set<string>();

  // Match markdown images: ![...](url)
  const mdImageRegex = /!\[[^\]]*\]\(([^)]+)\)/g;
  let match: RegExpExecArray | null;
  while ((match = mdImageRegex.exec(content)) !== null) {
    const url = match[1];
    if (isStorageImageUrl(url)) urls.add(url);
  }

  // Match HTML img tags: <img src="url">
  const htmlImgRegex = /<img[^>]+src=["']([^"']+)["']/gi;
  while ((match = htmlImgRegex.exec(content)) !== null) {
    const url = match[1];
    if (isStorageImageUrl(url)) urls.add(url);
  }

  // Add images from arrays
  for (const images of imageArrays) {
    for (const url of images) {
      if (isStorageImageUrl(url)) urls.add(url);
    }
  }

  return Array.from(urls);
}

/**
 * Raw bucket / CloudFront URLs, plus generated images served from the app's own CDN origin
 * (legacy `<cdnUrl>/generated/<key>` links stored in content) - the shape users copy into plans. Other CDN prefixes (org-files, admin-logos, ...) stay out of scope.
 */
function isStorageImageUrl(url: string): boolean {
  if (url.includes('.amazonaws.com') || url.includes('cloudfront.net')) return true;
  const cdnUrl = getCdnUrl();
  return !!cdnUrl && url.startsWith(`${cdnUrl}/generated/`);
}

function getCdnUrl(): string {
  const cdnUrl = (process.env.NEXT_PUBLIC_CDN_URL || '').replace(/\/+$/, '');
  // A relative value (the local `sst dev` file proxy) can't prefix an absolute image URL.
  return /^https?:\/\//.test(cdnUrl) ? cdnUrl : '';
}

/**
 * Extracts the S3 key from a URL.
 * Handles both direct S3 URLs and CloudFront URLs.
 */
function extractS3Key(url: string): string {
  try {
    const parsed = new URL(url);
    // Strip leading slash and query params (presigned signatures)
    return decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  } catch {
    // Fallback: strip everything before the key pattern
    return url.split('?')[0].replace(/^https?:\/\/[^/]+\//, '');
  }
}

/**
 * Determines which storage holds the image and its key there. A raw S3 URL names its bucket in
 * the host; a legacy `<cdnUrl>/generated/<key>` link maps to the generated bucket by path, so the
 * key is the bare name `quest.images` and the access check use.
 */
function resolveImageSource(url: string): {
  storage: S3Storage;
  label: 'generatedImages' | 'files';
  key: string;
} {
  const key = extractS3Key(url);
  let host = '';
  try {
    host = new URL(url).hostname;
  } catch {
    // unparseable: fall through to the files bucket
  }
  if (host.endsWith('.amazonaws.com')) {
    if (host.includes('generatedimages') || host.includes('generated-images')) {
      return { storage: getGeneratedImageStorage(), label: 'generatedImages', key };
    }
    return { storage: getFilesStorage(), label: 'files', key };
  }
  const generatedKey = generatedKeyFromProxyPath(key);
  if (generatedKey !== null) {
    return { storage: getGeneratedImageStorage(), label: 'generatedImages', key: generatedKey };
  }
  return { storage: getFilesStorage(), label: 'files', key };
}

function getExtensionFromUrl(url: string): string {
  try {
    const pathname = new URL(url).pathname;
    const ext = path.extname(pathname).toLowerCase();
    if (ext && ext.length <= 5) return ext;
  } catch {
    // ignore
  }
  return '.png';
}

/**
 * The assistant text of a linked quest, as the chat transcript renders it.
 *
 * The streaming pipeline persists answers into `replies[]`; the scalar `reply` is the legacy/error
 * field and is null on a normal successful turn, so reading it alone exported an empty body for
 * every completed task. `extractReplies` is the same rule the transcript renders by, which also
 * keeps hidden reasoning out of a customer-facing export.
 *
 * It yields nothing when `replies[]` is present but holds only thinking-only slots, and never
 * consults `reply` in that case - so retry with the scalar, which is where an error message for
 * exactly that kind of turn would have landed.
 */
function extractQuestReply(chatItem: Record<string, unknown>): string {
  const reply = chatItem.reply as string | null | undefined;
  const replies = chatItem.replies as string[] | undefined;
  return extractReplies({ reply, replies })[0] ?? extractReplies({ reply })[0] ?? '';
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50);
}

/**
 * Generates an executive summary of the quest plan using an LLM.
 * Truncates input if too large to fit in context.
 *
 * The call runs on the platform key, so its usage is recorded against the requester (and their
 * organization) without a credit debit - the same record-only treatment as the org feedback summary
 * that shares this queue.
 */
export async function generateSummary(
  markdown: string,
  goal: string,
  logger: Logger,
  requester: IUserDocument
): Promise<string | null> {
  try {
    // Truncate if too large
    let content = markdown;
    let truncated = false;
    if (content.length > SUMMARY_MAX_INPUT_CHARS) {
      content = content.slice(0, SUMMARY_MAX_INPUT_CHARS);
      truncated = true;
      logger.info(`Content truncated for summary: ${markdown.length} -> ${SUMMARY_MAX_INPUT_CHARS} chars`);
    }

    // Get API keys
    const dbAdapters = {
      db: { apiKeys: apiKeyRepository, adminSettings: adminSettingsRepository },
      getSettingsByNames,
    };
    const coreKeys = await apiKeyService.getEffectiveLLMApiKeys('system', dbAdapters);
    const apiKeyTable = {
      openai: coreKeys.openai || undefined,
      anthropic: coreKeys.anthropic || undefined,
      gemini: coreKeys.gemini || undefined,
      bfl: coreKeys.bfl || undefined,
      ollama: coreKeys.ollama || undefined,
      xai: coreKeys.xai || undefined,
    };

    // Get available models and find our target model
    const models = await getAvailableModels(apiKeyTable);
    const modelInfo = models.find(m => m.id === SUMMARY_MODEL);

    if (!modelInfo) {
      logger.warn(`Summary model ${SUMMARY_MODEL} not available, skipping summary generation`);
      return null;
    }

    // Initialize LLM
    const llm = getLlmByModel(apiKeyTable, { modelInfo, logger, endUserId: requester.id });
    if (!llm) {
      logger.warn('Failed to initialize LLM for summary, skipping');
      return null;
    }

    const systemPrompt = `You are an expert at creating executive summaries. Your task is to create a polished, professional summary of a QuestMaster project plan.

The summary should:
- Be 1-2 pages (roughly 500-800 words)
- Start with a clear statement of the project goal
- Highlight the key phases/quests and their objectives
- Note major accomplishments and deliverables
- Mention any notable challenges or decisions made
- End with the current status and any next steps

Write in a clear, professional tone suitable for stakeholders or team members who need a quick overview.${truncated ? '\n\nNote: The full content was truncated for processing. Summarize what is provided.' : ''}`;

    const userPrompt = `Please create an executive summary for this QuestMaster project:

**Project Goal:** ${goal}

**Full Content:**
${content}`;

    const messages = [
      { role: 'system' as const, content: systemPrompt },
      { role: 'user' as const, content: userPrompt },
    ];

    let responseText = '';
    // Cancel rather than race the deadline: an abandoned call keeps billing, and its usage would be lost.
    const startedAt = performance.now();
    const controller = new AbortController();
    const timeoutError = new Error(`Summary generation timeout after ${SUMMARY_TIMEOUT_MS}ms`);
    const deadline = setTimeout(() => controller.abort(timeoutError), SUMMARY_TIMEOUT_MS);
    const usage: SummaryUsage = {};
    let failed = false;
    let timedOut = false;
    try {
      await llm.complete(
        SUMMARY_MODEL,
        messages,
        {
          temperature: 0.3, // Lower temperature for more consistent output
          maxTokens: SUMMARY_MAX_TOKENS,
          stream: false,
          retryMode: 'abort-aware',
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
      failed = true;
      const adapterTimeout = isLlmTimeoutError(error);
      timedOut = controller.signal.aborted || adapterTimeout;
      if ((adapterTimeout || error instanceof SafetyRefusalError) && error.usage) {
        const { turnUsage, ...counts } = error.usage;
        latchUsage(usage, { ...counts, turnUsage: turnUsage?.slice() });
      }
      if (error instanceof SafetyRefusalError) usage.stopReason = 'refusal';
      throw controller.signal.aborted ? timeoutError : error;
    } finally {
      clearTimeout(deadline);
      const priced = priceCompletionUsage(modelInfo, usage);
      const reported = priced.inputTokens + priced.outputTokens + priced.cachedInputTokens + priced.cacheWriteTokens;
      try {
        if (reported <= 0) {
          logger.warn('Quest export summary provider did not report token usage', { model: modelInfo.id });
        } else {
          const usageStore = createBoundedZeroCreditOperationalUsageStore({
            lookupTimeoutMS: USAGE_LOOKUP_TIMEOUT_MS,
            writeTimeoutMS: USAGE_WRITE_TIMEOUT_MS,
          });
          // An org member's usage belongs to the org; when that lookup fails, skip rather than book it personally.
          const payerOrgId = await savedPayerOrgId(requester);
          const organization = payerOrgId ? await usageStore.findOrganizationById(payerOrgId) : undefined;
          if (organization === null) {
            logger.warn('Quest export summary usage organization is missing; usage not recorded');
          } else {
            if (failed) logger.warn('Recording reported usage after quest export summary provider failure');
            await recordOperationalUsage(
              {
                requestId: randomUUID(),
                user: requester,
                organization,
                feature: 'operations',
                source: 'system',
                bypassCreditBilling: true,
                provider: modelInfo.backend,
                model: modelInfo.id,
                ...priced,
                operation: 'quest_export_summary',
                finishReason: usage.stopReason,
                latencyMs: Math.round(performance.now() - startedAt),
              },
              {
                db: {
                  adminSettings: adminSettingsRepository,
                  usageEvents: {
                    // A timed-out call keeps the provider's counts as COGS but out of the local token columns.
                    record: event =>
                      usageStore.usageEvents.record({
                        ...event,
                        ...(timedOut ? timedOutCompletionUsageFields(priced) : {}),
                      }),
                  },
                },
                logger,
              }
            );
          }
        }
      } catch (error) {
        logger.warn('Could not record quest export summary usage', error);
      }
    }

    if (!responseText.trim()) {
      logger.warn('Empty summary response from LLM');
      return null;
    }

    logger.info(`Summary generated: ${responseText.length} chars`);
    return responseText;
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : 'Unknown error';
    logger.error(`Summary generation failed: ${errorMsg}`);
    // Don't throw - summary is optional, export should still succeed
    return null;
  }
}

export const dispatch = dispatchWithLogger(async (event, context, logger) => {
  const body = event.Records[0].body;
  // secureParameters stays on the front of this, rather than a raw parse per arm: it is what turns
  // a malformed message into a 422 the wrapper swallows instead of a retry loop into the DLQ.
  const message = secureParameters(JSON.parse(body), QueuePayload);

  const checkBudget: CheckRunBudget = (minimumRemainingMs = 1000) => {
    if (context.getRemainingTimeInMillis() < minimumRemainingMs) throw new Error('Quest export run budget exhausted');
  };
  if (message.jobType === ORG_FEEDBACK_SUMMARY_JOB_TYPE) {
    await runOrgFeedbackSummary(message, logger, checkBudget);
    return;
  }

  checkBudget();
  const { exportJobId, planId, userId } = message;

  logger.updateMetadata({ exportJobId, planId, userId });

  const websocketEndpoint = Resource.websocket.managementEndpoint;
  const appFiles = new S3Storage(Resource.appFilesBucket.name);
  const dateStr = new Date().toISOString().split('T')[0];

  try {
    // Phase 1: Assembling markdown
    await sendProgress(userId, websocketEndpoint, exportJobId, planId, 'assembling', 10, 'Loading quest plan...');

    const plan = await QuestMasterPlan.findById(planId);
    if (!plan) {
      throw new Error(`Quest plan ${planId} not found`);
    }

    // Verify ownership
    if (plan.userId !== userId && !plan.sharedWith?.includes(userId)) {
      throw new Error('Access denied');
    }

    // The subject whose entitlements authorize the plan's embedded images: the plan OWNER, not
    // necessarily the caller. A collaborator reaching the plan via `sharedWith` exports it as the
    // owner assembled it, so owner-uploaded figures - which are not individually shared with the
    // collaborator - must be authorized against the owner or every figure degrades to a breadcrumb.
    // (Owner exporting their own plan is unchanged: owner === caller.) Loaded once for the per-image
    // check below (its `groups` feed the share predicate); a missing owner doc fails closed.
    const exportUser = await userRepository.findById(plan.userId || userId);

    // Keep replay lookup after plan authorization so cached artifacts cannot bypass access checks.
    const slug = slugify(plan.goal);
    const finalZipKey = `exports/quest/${encodeURIComponent(userId)}/${encodeURIComponent(planId)}/${encodeURIComponent(exportJobId)}/artifact.zip`;

    let artifactExists = false;
    try {
      await appFiles.getMetadata(finalZipKey);
      artifactExists = true;
    } catch (error) {
      const missing = error instanceof Error && (error.name === 'NotFound' || error.name === 'NoSuchKey');
      if (!missing) throw error;
    }
    if (artifactExists) {
      logger.info(`ZIP already exists at ${finalZipKey}, emitting completed event for idempotent retry`);

      // Generate presigned URL and emit completed event so client receives download URL on retry
      const filename = `questmaster-${slug}-${dateStr}.zip`;
      const downloadUrl = await appFiles.getSignedUrl(finalZipKey, 'get', {
        audience: 'browser',
        expiresIn: 3600,
        ResponseContentDisposition: `attachment; filename="${filename}"`,
      });
      await sendProgress(userId, websocketEndpoint, exportJobId, planId, 'completed', 100, 'Export complete!', {
        downloadUrl,
        filename,
      });
      return;
    }

    checkBudget();
    // Collect all questIds from subQuests
    const questIds: string[] = [];
    for (const quest of plan.quests) {
      for (const subQuest of quest.subQuests) {
        if (subQuest.questId) {
          questIds.push(subQuest.questId);
        }
      }
    }

    await sendProgress(userId, websocketEndpoint, exportJobId, planId, 'assembling', 20, 'Loading responses...');

    // Batch fetch all ChatHistoryItems, then drop any whose session the CALLER cannot read: a
    // doctored subQuest.questId could otherwise pull another user's quest into this export. Gating
    // by the caller (not the plan owner) means a sharee sees their own quests, and never the owner's
    // quests in sessions the sharee cannot reach.
    // Fetch first, then filter by readability, so droppedQuestCount counts only quests that EXIST
    // but the caller cannot read - not ids the $in never matched (deleted, or a stale subQuest.questId).
    const foundQuests = questIds.length > 0 ? await Quest.find({ _id: { $in: questIds } }).lean() : [];
    // Keep a quest when the CALLER can read its session. The owner arm is applied ONLY when the
    // caller IS the owner: an owner exporting their own plan still recovers quests in sessions they
    // soft-deleted (or a collaborator's session they cannot otherwise reach), but a sharee never gets
    // the owner arm - passing it for a sharee would leak the owner's private (even soft-deleted)
    // quests, since a sharee can write subQuest.questId. plan.userId is the owner.
    const chatItems = await filterReadableQuests(foundQuests, userId, userId === plan.userId ? plan.userId : undefined);
    const droppedQuestCount = foundQuests.length - chatItems.length;
    if (droppedQuestCount > 0) {
      logger.info(`[questExport] Dropped ${droppedQuestCount} quest(s) the caller cannot read`);
    }
    const chatItemMap = new Map<string, Record<string, unknown>>();
    for (const item of chatItems) {
      // Spread: the lean document's interface type carries no string index.
      chatItemMap.set((item._id as { toString(): string }).toString(), { ...item });
    }

    await sendProgress(userId, websocketEndpoint, exportJobId, planId, 'assembling', 40, 'Building document...');

    // Build markdown
    const imageArrays: string[][] = [];
    let markdown = '';

    // Title and metadata
    const totalSubQuests = plan.quests.reduce(
      (sum: number, q: { subQuests: unknown[] }) => sum + q.subQuests.length,
      0
    );
    const completedSubQuests = plan.quests.reduce(
      (sum: number, q: { subQuests: Array<{ status: string }> }) =>
        sum + q.subQuests.filter(sq => sq.status === 'completed').length,
      0
    );

    markdown += `# ${plan.goal}\n\n`;
    markdown += `> Exported from QuestMaster on ${dateStr}\n`;
    markdown += `> Status: ${plan.state} (${completedSubQuests}/${totalSubQuests} tasks)\n\n`;
    markdown += `---\n\n`;

    // Table of Contents
    markdown += `## Table of Contents\n\n`;
    let questNum = 0;
    for (const quest of plan.quests) {
      questNum++;
      markdown += `- Quest ${questNum}: ${quest.title}\n`;
      let subQuestNum = 0;
      for (const subQuest of quest.subQuests) {
        subQuestNum++;
        const statusIcon = getSubQuestStatusIcon(subQuest.status);
        markdown += `  - ${questNum}.${subQuestNum}: ${subQuest.title}${statusIcon}\n`;
      }
    }
    markdown += `\n---\n\n`;

    // Quest sections
    questNum = 0;
    for (const quest of plan.quests) {
      questNum++;
      markdown += `## Quest ${questNum}: ${quest.title} — ${quest.complexity}\n\n`;
      markdown += `> ${quest.description}\n\n`;

      let subQuestNum = 0;
      for (const subQuest of quest.subQuests) {
        subQuestNum++;
        const statusIcon = getSubQuestStatusIcon(subQuest.status);
        markdown += `### ${questNum}.${subQuestNum}: ${subQuest.title}${statusIcon}\n\n`;

        if (subQuest.status === 'not_started') {
          markdown += `_This task has not been started yet._\n\n`;
        } else if (subQuest.status === 'skipped') {
          markdown += `_This task was skipped._\n\n`;
        } else if (!subQuest.questId) {
          markdown += `_No linked response found._\n\n`;
        } else {
          const chatItem = chatItemMap.get(subQuest.questId);
          if (!chatItem) {
            markdown += `_Response content unavailable._\n\n`;
          } else {
            const replyText = extractQuestReply(chatItem);
            const citables = (chatItem.promptMeta as { citables?: CitableSource[] } | undefined)?.citables;
            markdown += replyText
              ? `${stripSearchResultCardFences(replyText, citables)}\n\n`
              : `_No response content._\n\n`;

            // Collect images from this chat item
            const images = (chatItem.images as string[]) || [];
            if (images.length > 0) {
              imageArrays.push(images);
            }
          }
        }
      }

      markdown += `---\n\n`;
    }

    await sendProgress(userId, websocketEndpoint, exportJobId, planId, 'assembling', 60, 'Document assembled');

    // Phase 2: Download images
    const allImageUrls = extractImageUrls(markdown, imageArrays);
    const imageBuffers: Array<{ filename: string; buffer: Buffer }> = [];
    const urlToFilename = new Map<string, string>();

    if (allImageUrls.length > 0) {
      await sendProgress(
        userId,
        websocketEndpoint,
        exportJobId,
        planId,
        'downloading_images',
        65,
        `Downloading ${allImageUrls.length} images...`
      );

      let figNum = 0;
      for (const url of allImageUrls) {
        checkBudget();
        figNum++;
        const ext = getExtensionFromUrl(url);
        const filename = `images/fig-${figNum}${ext}`;
        urlToFilename.set(url, filename);

        try {
          const { storage, label, key } = resolveImageSource(url);

          // A held/blocked uploaded image must not be included in the export zip. Look up
          // a matching FabFile by the extracted storage key; if it exists and isn't
          // serveable yet, skip it via the same breadcrumb path as a download failure below.
          // Fail-closed on lookup error (skip). Untracked keys are handled by the guard below.
          let fabFile;
          try {
            fabFile = await FabFile.findOne({ filePath: key });
          } catch {
            throw new Error('Failed to verify image moderation status');
          }
          if (fabFile && !isImageServeable(fabFile)) {
            throw new Error('Image is pending moderation review and is not available');
          }

          // Object-level guard: a tracked fab-file key embedded in the plan markdown must be
          // accessible to the export subject (the plan owner, resolved above), or its bytes would
          // leak (IDOR). An untracked key has no FabFile owner record, so it is allowed only when it is
          // a generated-images key the owner can reach via quest.images (see generatedImageAccess.ts);
          // every other untracked key fails closed. Lake-tag access isn't resolved here (a queue
          // handler has no entitlement context), so a curated-lake image degrades to the breadcrumb
          // below rather than leaking. Fails closed: no loadable export user means inaccessible.
          if (fabFile) {
            const accessible = exportUser
              ? await fabFileRepository.shareable.findAccessibleById(exportUser, fabFile.id)
              : null;
            if (!accessible) throw new Error('Image is not available');
          } else {
            const allowed =
              label === 'generatedImages' && exportUser ? await userCanAccessGeneratedImage(key, exportUser) : false;
            if (!allowed) throw new Error('Image is not available');
          }

          const buffer = await storage.download(key);
          imageBuffers.push({ filename, buffer });
        } catch (err) {
          const errorMsg = err instanceof Error ? err.message : 'Unknown error';
          logger.warn(`Failed to download image ${url}: ${errorMsg}`);
          // Replace with breadcrumb in markdown
          const escapedUrl = url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const breadcrumb = `> ⚠️ Image unavailable: ${path.basename(extractS3Key(url))}. Reason: ${errorMsg}.\n\n`;

          // Replace all references to this URL with the breadcrumb
          markdown = markdown.replace(new RegExp(`!\\[[^\\]]*\\]\\(${escapedUrl}\\)`, 'g'), breadcrumb);
          markdown = markdown.replace(new RegExp(`<img[^>]+src=["']${escapedUrl}["'][^>]*>`, 'gi'), breadcrumb);
          // Remove from the filename map since download failed
          urlToFilename.delete(url);
        }

        // Update progress
        const imgProgress = 65 + Math.round((figNum / allImageUrls.length) * 15);
        if (figNum % 5 === 0 || figNum === allImageUrls.length) {
          await sendProgress(
            userId,
            websocketEndpoint,
            exportJobId,
            planId,
            'downloading_images',
            imgProgress,
            `Downloaded ${figNum}/${allImageUrls.length} images`
          );
        }
      }

      // Replace URLs with relative paths in markdown
      for (const [url, filename] of urlToFilename.entries()) {
        const escapedUrl = url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        markdown = markdown.replace(new RegExp(escapedUrl, 'g'), filename);
      }
    }

    checkBudget();
    // Phase 3: Generate Summary
    await sendProgress(
      userId,
      websocketEndpoint,
      exportJobId,
      planId,
      'summarizing',
      82,
      'Generating executive summary...'
    );

    const requester = userId ? await userRepository.findById(userId) : null;
    const summary =
      requester && !aiAccessDeniedMessage(requester)
        ? await generateSummary(markdown, plan.goal, logger, requester)
        : null;
    if (summary) {
      logger.info('Executive summary generated successfully');
    } else {
      logger.info('Skipping executive summary (generation failed or unavailable)');
    }

    checkBudget();
    // Phase 4: Create ZIP
    await sendProgress(userId, websocketEndpoint, exportJobId, planId, 'zipping', 88, 'Creating ZIP archive...');

    const zipBuffer = await createZipBuffer(markdown, imageBuffers, `${slug}.md`, summary);

    await sendProgress(userId, websocketEndpoint, exportJobId, planId, 'zipping', 90, 'Uploading ZIP...');
    checkBudget();
    await appFiles.upload(zipBuffer, finalZipKey, { ContentType: 'application/zip' });

    // Generate presigned download URL (1 hour expiry)
    const filename = `questmaster-${slug}-${dateStr}.zip`;
    const downloadUrl = await appFiles.getSignedUrl(finalZipKey, 'get', {
      audience: 'browser',
      expiresIn: 3600,
      ResponseContentDisposition: `attachment; filename="${filename}"`,
    });

    // Phase 4: Complete. Surface droppedQuestCount so a sharee holding a partial export (owner-authored
    // quests filtered out because their sessions were never shared) has a signal it is incomplete.
    await sendProgress(userId, websocketEndpoint, exportJobId, planId, 'completed', 100, 'Export complete!', {
      downloadUrl,
      filename,
      ...(droppedQuestCount > 0 ? { droppedQuestCount } : {}),
    });

    logger.info(
      `Quest export completed: ${finalZipKey} (${imageBuffers.length} images, summary: ${summary ? 'yes' : 'no'})`
    );
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    logger.error(`Quest export failed for plan ${planId}:`, error);

    await sendProgress(userId, websocketEndpoint, exportJobId, planId, 'failed', 0, undefined, { errorMessage });

    throw error;
  }
});
