import { registerOrgAlertObserver } from '@bike4mind/server-utils/organizations/registerOrgAlertObserver';
import '@bike4mind/server-utils/lib/settings/registerContributedSettings';
import '@bike4mind/server-utils/navigation/registerContributedViews';
import { initializeSlackPackage } from '@bike4mind/server-utils/integrations/slack/slackPackageInit';
initializeSlackPackage();

import {
  connectDB,
  questRepository,
  Quest,
  Session,
  sessionRepository,
  User,
  defineAbilitiesFor,
  mongoose,
  adminSettingsRepository,
  userRepository,
  Connection,
  fabFileRepository,
  fabFileChunkRepository,
  projectRepository,
  organizationRepository,
  spendFreezeRepository,
  mcpServerRepository,
  creditTransactionRepository,
  agentRepository,
  skillRepository,
  promptRepository,
  apiKeyRepository,
  rapidReplyMappingRepository,
  rapidReplyResultRepository,
  cacheRepository,
  mementoRepository,
  dataLakeAccessGrantRepository,
  dataLakeRepository,
  fallbackLakeSettingsRepository,
  latticeModelRepository,
  slackDevWorkspaceRepository,
  usageEventRepository,
  lakeAccessEventRepository,
  lakeFollowRepository,
  scopedSettingsRepository,
} from '@bike4mind/database';
import { chatCreditHolds } from '@bike4mind/server-utils/billing/chatCreditHolds';
import { newAccountSpendCapAdaptersWithAlert } from '@bike4mind/server-utils/billing/newAccountSpendCapWithAlert';
import { recordUserLimitEvent } from '@bike4mind/server-utils/billing/userLimitEvents';
import { createTurnFeatureReporter } from '@bike4mind/server-utils/analytics/featureOperations';
import { imageModerationIncidents } from '@bike4mind/server-utils/moderation/imageModerationIncidents';
import { lakeWriteToolDb } from '@bike4mind/server-utils/dataLakes/lakeWriteToolDb';
import { lakeSpaceMembership } from '@bike4mind/server-utils/dataLakes/lakeSpaceMembership';
import { NotFoundError, registerLambdaErrorHandlers } from '@bike4mind/utils';
import { resolveRoleAdminPermissions } from '@bike4mind/server-utils/auth/adminRoles';
import { Logger } from '@bike4mind/observability';

// Register global error handlers for enhanced observability of network errors
registerLambdaErrorHandlers();
import { Config } from '@bike4mind/server-utils/utils/config';
import { getUserEntitlements } from '@bike4mind/server-utils/entitlements/index';
import { resolveThinkingVisibility } from '@bike4mind/server-utils/utils/thinkingVisibility';
import { operationalBillingAdapters } from '@bike4mind/server-utils/billing/operationalBilling';
import { z } from 'zod';
import { QuestStartBodySchema, ChatCompletionProcess } from '@bike4mind/services/llm';
import type { ToolDefinition } from '@bike4mind/services/llm/tools';
import { withLatticeTools } from '@bike4mind/server-utils/queueHandlers/latticeChatTools';
import { premiumLlmTools } from '@bike4mind/server-utils/premium-generated/premiumLlmTools.generated';
import { premiumLlmToolNames } from '@bike4mind/server-utils/premiumLlmToolNames';
import { premiumWorkspaceDeniedTools } from '@bike4mind/server-utils/premium-generated/premiumWorkspaceDeniedTools.generated';
import { premiumWorkspaceSessionSettings } from '@bike4mind/server-utils/premium-generated/premiumWorkspaceSessionSettings.generated';
import { Resource } from 'sst';
import { getFilesStorage, getGeneratedImageStorage } from '@bike4mind/server-utils/utils/storage/index';
import { logEvent } from '@bike4mind/server-utils/utils/analyticsLog';
import { summarizeSession, contextSummarizeSession } from '@bike4mind/server-utils/managers/sessionManager';
import { accessibleBy } from '@casl/mongoose';
import {
  isTerminalCreditRefusal,
  IUserDocument,
  ModerationThrottleError,
  Permission,
  stripSearchResultCardFences,
  turnStopNow,
} from '@bike4mind/common';
import { isAiAccessRefusal } from '@bike4mind/services/userService/accountState';
import { getMcpClientAdapter } from '@bike4mind/server-utils/utils/getMcpClientAdapter';
import { LLMEvents, SessionEvents } from '@bike4mind/server-utils/utils/eventBus';
import { withEventContext } from '@workers/utils/eventContext';
import {
  slackToolDefinitions,
  createPendingActionToolDefs,
  SlackClient,
  formatPreviewFromParams,
  processMarkdownForSlack,
  splitTextIntoBlocks,
} from '@bike4mind/slack';
import { cancelPendingActionOnQuest } from '@bike4mind/server-utils/utils/pendingActionExecutor';
import { buildPendingActionButtons } from '@bike4mind/server-utils/integrations/slack/pendingActionButtons';
import {
  getSharedTokenizer,
  publishModerationEscalation,
  publishTelemetryAlertCallback,
} from '@bike4mind/server-utils/utils/chatCompletionDefaults';
import { recallMementosV2 } from '@bike4mind/server-utils/memory/recallMementosV2';
import { recallLakeMemoryForSession } from '@bike4mind/server-utils/memory/lakeMemoryRecall';
import { loadSystemPromptById } from '@bike4mind/server-utils/utils/sessionSystemPromptResolver';
import { decryptToken } from '@bike4mind/server-utils/security/tokenEncryption';
import { buildVideoToolConfig } from '@bike4mind/server-utils/videoGenerations/buildVideoToolConfig';
import {
  buildSlackVideoToolConfig,
  type PendingSlackNotification,
} from '@workers/videoGenerations/slackVideoToolConfig';
import { getCreateVideoJobDeps, getVideoJobDeps } from '@bike4mind/server-utils/generationJobs/wiring';
import { buildAudioToolJobs } from '@bike4mind/server-utils/generationJobs/audioJobWiring';
import { resolveCallableFunctionsEnabled } from '@bike4mind/server-utils/callableFunctions/access';

// Slack quests settle org credits; this entry does not load queueHandlers/utils.
registerOrgAlertObserver();

// Cache static ChatCompletion options that don't change between invocations
type ChatCompletionOptions = ConstructorParameters<typeof ChatCompletionProcess>[0];
type StaticChatCompletionOptions = Omit<ChatCompletionOptions, 'logger' | 'tokenizer' | 'sessionId' | 'user'>;

let cachedStaticOptions: StaticChatCompletionOptions | null = null;
let cachedDbConnection: typeof mongoose.connection | null = null;

export const getStaticOptions = () => {
  if (cachedStaticOptions) {
    Logger.info('[PERFORMANCE] Reusing cached static ChatCompletion options');
    return cachedStaticOptions;
  }

  Logger.info('[PERFORMANCE] Initializing static ChatCompletion options (first invocation)');
  cachedStaticOptions = {
    db: {
      sessions: sessionRepository,
      quests: questRepository,
      users: userRepository,
      apiKeys: apiKeyRepository,
      adminSettings: adminSettingsRepository,
      connections: Connection,
      fabfiles: fabFileRepository,
      fabfilechunks: fabFileChunkRepository,
      dataLakes: dataLakeRepository,
      dataLakeAccessGrants: dataLakeAccessGrantRepository,
      spaceMembership: lakeSpaceMembership,
      fallbackLakeSettings: fallbackLakeSettingsRepository,
      mementos: mementoRepository,
      projects: projectRepository,
      organizations: organizationRepository,
      spendFreezes: spendFreezeRepository,
      mcpServers: mcpServerRepository,
      newAccountSpendCap: newAccountSpendCapAdaptersWithAlert,
      chatCreditHolds,
      recordLimitEvent: recordUserLimitEvent,
      creditTransactions: creditTransactionRepository,
      usageEvents: usageEventRepository,
      operationalBilling: operationalBillingAdapters,
      agents: agentRepository,
      skills: skillRepository,
      prompts: promptRepository,
      rapidReply: {
        mappings: rapidReplyMappingRepository,
        settings: {
          getSettings: async () => {
            return await adminSettingsRepository.getSettingsValue('RapidReplySettings');
          },
        },
        results: {
          createResult: async data => {
            await rapidReplyResultRepository.createResult(data);
          },
          updateResult: async (id: string, data: any) => {
            // any: RapidReplyResult update payload is schema-generic; typed upstream
            return await rapidReplyResultRepository.updateResult(id, data);
          },
          updateResultByQuestId: async (questId: string, data: any) => {
            // any: same as above
            return await rapidReplyResultRepository.updateResultByQuestId(questId, data);
          },
          findByQuestId: async (questId: string) => {
            return await rapidReplyResultRepository.findByQuestId(questId);
          },
          findLatestBlankRapidReplyBySessionId: async (sessionId: string) => {
            return await rapidReplyResultRepository.findLatestBlankRapidReplyBySessionId(sessionId);
          },
        },
      },
      caches: cacheRepository,
      // Lattice tools persist models to Mongo and reload them by ObjectId on
      // subsequent calls (add_entity / set_value / query). Without this adapter
      // they fall back to an in-memory id that fails the ObjectId guard, silently
      // breaking the create-populate-query chain. Required for the `enableLattice`
      // tools registered below to actually work.
      latticeModels: latticeModelRepository,
      // Audit trail for images blocked by the image_generation/edit_image tools'
      // moderation gate. The gate itself is unconditional (constructed inline
      // in the tool) - this only wires the incident record, not the block.
      imageModerationIncidents,
      lakeAccessEvents: lakeAccessEventRepository,
      lakeFollows: lakeFollowRepository,
      scopedSettings: scopedSettingsRepository,
      ...lakeWriteToolDb,
    },
    storage: getFilesStorage(),
    imageGenerateStorage: getGeneratedImageStorage(),
    imageProcessorLambdaName: Resource.ImageProcessor.name,
    wsHttpsUrl: Resource.websocket.managementEndpoint,
    slackWebhookUrl: Config.SLACK_WEBHOOK_URL,
    abilityGetter: defineAbilitiesFor,
    workspaceDeniedTools: premiumWorkspaceDeniedTools,
    workspaceSessionSettings: premiumWorkspaceSessionSettings,
    getScopeFilter: (user: IUserDocument, permission: Permission, modelName: string) =>
      accessibleBy(defineAbilitiesFor(user), permission).ofType(mongoose.models[modelName]),
    // Entitlement-aware lake retrieval parity with questProcessor (see note there).
    getEntitlements: getUserEntitlements,
    getThinkingVisibility: resolveThinkingVisibility,
    autoNameSession: autoNameSessionAdapter,
    notifyModerationEscalation: publishModerationEscalation,
    invokeCreateMemento: async (
      questId: string,
      sessionId: string,
      userId: string,
      prompt: string,
      model: string,
      flags: { enableMementos: boolean; enableMementosV2: boolean }
    ) => {
      await LLMEvents.CompletionCompleted.publish({
        questId,
        sessionId,
        userId,
        prompt,
        model,
        // Forward the resolved write gates so the memento subscriber does not re-default V1 on.
        enableMementos: flags.enableMementos,
        enableMementosV2: flags.enableMementosV2,
      });
    },
    recallMementosV2,
    recallLakeMemory: recallLakeMemoryForSession,
    // Without this the worker resolves session.systemPromptId to undefined, so a triage session
    // gets no authored prompt while the route has already suppressed the brand identity.
    loadSystemPromptById,
    summarizeSession: summarizeSession,
    contextSummarizeSession: contextSummarizeSession,
    getMcpClient: getMcpClientAdapter,
    logEvent: logEvent,
    cacheRepository: cacheRepository,
    publishTelemetryAlert: publishTelemetryAlertCallback,
  };

  return cachedStaticOptions;
};

const autoNameSessionAdapter = async (sessionId: string, logger: Logger): Promise<string | null> => {
  const session = await Session.findById(sessionId);
  if (!session) {
    logger.warn(`Session ${sessionId} not found for auto-naming`);
    return null;
  }

  try {
    logger.info(`[AUTO_NAME] Publishing auto-naming event for session ${sessionId}, userId: ${session.userId}`);
    await SessionEvents.AutoName.publish({
      sessionId,
      userId: session.userId,
    });
    logger.info(`[AUTO_NAME] Auto-naming event published successfully for session ${sessionId}`);
    return null;
  } catch (error) {
    logger.error(`[AUTO_NAME] Failed to publish auto-naming event for session ${sessionId}:`, error);
    throw error;
  }
};

/**
 * Format Slack response blocks from markdown text.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function formatSimpleAgentResponse(response: string): { blocks: any[] } {
  // any: Slack KnownBlock union type from @slack/web-api is not exported from @bike4mind/slack
  const { text } = processMarkdownForSlack(response);
  const { blocks } = splitTextIntoBlocks(text);
  return { blocks };
}

/**
 * Clear the quest's pending Slack notification so the "Processing..." status message
 * is never left waiting on a delivery that already happened or can no longer happen.
 */
async function clearSlackNotification(questId: string, logger: Logger, context: string): Promise<void> {
  try {
    await Quest.findByIdAndUpdate(questId, { $unset: { slackNotification: 1 } });
  } catch (cleanupErr) {
    logger.warn(`[SLACK-NOTIFY] Failed to clear slackNotification ${context}`, { questId, error: cleanupErr });
  }
}

/**
 * Build the Slack client for a quest's pending notification. Returns null when the
 * workspace, token or decryption is unusable - in that case the pending notification is
 * cleared so users aren't left hanging on the status message.
 */
async function resolveSlackClient(workspaceId: string, questId: string, logger: Logger): Promise<SlackClient | null> {
  const workspace = await slackDevWorkspaceRepository.findByIdWithCredentials(workspaceId);
  if (!workspace) {
    logger.error('[SLACK-NOTIFY] Workspace not found', { workspaceId });
    await clearSlackNotification(questId, logger, 'on missing workspace');
    return null;
  }
  if (!workspace.slackBotToken) {
    logger.error('[SLACK-NOTIFY] Workspace found but bot token is missing', {
      workspaceId,
      workspaceName: workspace.name,
    });
    await clearSlackNotification(questId, logger, 'on missing bot token');
    return null;
  }

  const decryptedToken = decryptToken(workspace.slackBotToken);
  if (!decryptedToken) {
    logger.error('[SLACK-NOTIFY] Failed to decrypt bot token', {
      workspaceId,
      workspaceName: workspace.name,
    });
    await clearSlackNotification(questId, logger, 'on decrypt failure');
    return null;
  }

  return new SlackClient(decryptedToken, logger);
}

export const getSlackVideoToolConfigResolver = (questId: string, userId: string) => () =>
  buildSlackVideoToolConfig(questId, userId, {
    findSlackNotification: async id => {
      const quest = await Quest.findById(id);
      return (quest?.slackNotification as PendingSlackNotification | undefined) ?? null;
    },
    buildConfig: id =>
      buildVideoToolConfig(id, { availability: getVideoJobDeps(), createDeps: getCreateVideoJobDeps() }),
  });

const SLACK_PROCESSING_FAILURE_TEXT = 'Sorry, something went wrong while processing your request. Please try again.';

/**
 * Replace the "Processing..." status message with a failure notice when chat processing
 * throws before any reply is delivered. Without this the Slack message stays pending
 * forever, since the delivery block below is skipped on the error path.
 *
 * Best-effort by contract: it must never mask the original processing error, so every
 * step swallows its own failures.
 */
async function deliverSlackProcessingFailure(questId: string, logger: Logger): Promise<void> {
  const quest = await Quest.findById(questId);
  if (!quest?.slackNotification) {
    return;
  }

  const { workspaceId, channelId, messageTs } = quest.slackNotification as {
    workspaceId: string;
    channelId: string;
    messageTs: string;
  };

  const slackClient = await resolveSlackClient(workspaceId, questId, logger);
  if (!slackClient) {
    return;
  }

  // ChatCompletionProcess saves the error as the quest reply before rethrowing, so reuse
  // it as the detail line when present - it is the same text the web client shows.
  const detail = quest.type === 'error' && quest.reply ? quest.reply : null;
  // Slack blockquotes are per-line, so every line needs its own marker.
  const quotedDetail = detail
    ?.split(/\r?\n/)
    .map(line => `> ${line}`)
    .join('\n');
  const text = quotedDetail ? `${SLACK_PROCESSING_FAILURE_TEXT}\n\n${quotedDetail}` : SLACK_PROCESSING_FAILURE_TEXT;

  if (messageTs) {
    try {
      await slackClient.updateMessage({
        channel: channelId,
        ts: messageTs,
        text,
        blocks: formatSimpleAgentResponse(text).blocks,
      });
    } catch (updateError) {
      logger.error('[SLACK-NOTIFY] Failed to post failure notice to Slack', {
        questId,
        messageTs,
        error: updateError,
      });
    }
  }

  // slackNotification is deliberately left in place: the handler rethrows so the event is
  // retried, and a successful retry must still find it to replace this notice with the
  // answer. A repeat failure only re-edits the same message by ts, which is idempotent.
  // Once every retry is exhausted the field stays set on that quest for good, so any new
  // reader of slackNotification must check the quest's status before acting on it.
}

/**
 * Slack Quest Processor Lambda Handler
 *
 * Handles Slack-originated completion requests ('slack.completion.started' on AppEventBus).
 * Always enables Slack tools (no enableSlackTools flag check needed).
 * Delivers the final AI response directly to Slack after processing,
 * replacing the async notification EventBridge hop.
 */
export const handler = withEventContext(async (event, logger) => {
  const handlerStartTime = Date.now();
  logger.info('[SERVER] slack quest processor handler start');

  const params = LLMEvents.SlackCompletionStart.schema.parse(event.properties as unknown);

  if (!cachedDbConnection || mongoose.connection.readyState !== 1) {
    const dbStartTime = Date.now();
    await connectDB(Config.MONGODB_URI.replace('%STAGE%', Config.STAGE), logger);
    cachedDbConnection = mongoose.connection;
    logger.info(`[TIMING] MongoDB connected (new): ${Date.now() - dbStartTime}ms`);
  } else {
    logger.info(`[PERFORMANCE] Reusing existing DB connection (readyState: ${mongoose.connection.readyState})`);
  }

  const queryStartTime = Date.now();
  const [user, session] = await Promise.all([
    User.findById(params.userId),
    sessionRepository.findById(params.sessionId),
  ]);
  logger.info(`[TIMING] User and session queries completed: ${Date.now() - queryStartTime}ms`);

  if (!user) throw new NotFoundError('User not found');
  await resolveRoleAdminPermissions(user);

  logger.updateMetadata({
    userId: params.userId,
    sessionId: params.sessionId,
    questId: params.questId,
  });

  if (!session) {
    await questRepository.update({
      id: params.questId,
      status: 'stopped',
      turnStop: turnStopNow('session_missing'),
      replies: ['Session not found. Please create a new session or refresh the page.'],
    });

    throw new NotFoundError('Session not found');
  }

  type ServerSideQuestBody = z.infer<typeof QuestStartBodySchema> & {
    params: z.infer<typeof QuestStartBodySchema>['params'] & {
      deepResearchConfig?: {
        maxDepth?: number;
        duration?: number;
        searchers?: unknown[];
      };
    };
  };
  const requestBody: ServerSideQuestBody = {
    ...params,
    params: {
      ...params.params,
    },
  };

  const optionsStartTime = Date.now();
  const staticOptions = getStaticOptions();
  // Slack is not one of the counted clients, so its uses are recorded without one.
  const turnFeatures = createTurnFeatureReporter({ userId: params.userId }, logger);
  const chatCompletion = new ChatCompletionProcess({
    ...staticOptions,
    logger,
    tokenizer: getSharedTokenizer(logger),
    sessionId: params.sessionId,
    user,
    audioToolJobs: buildAudioToolJobs(),
    onFeatureUsed: turnFeatures.onFeatureUsed,
  });
  logger.info(`[TIMING] ChatCompletionProcess instantiation: ${Date.now() - optionsStartTime}ms`);

  const timeToProcess = Date.now() - handlerStartTime;
  logger.info('[SERVER] slack quest processor call chatCompletion.process');
  logger.info(`[TIMING] Handler start to chatCompletion.process: ${timeToProcess}ms`);

  // Slack completions always get Slack tools - no enableSlackTools flag needed
  const baseTools: Record<string, ToolDefinition> = { ...slackToolDefinitions };

  if (requestBody.tools?.includes('cancel_pending_action')) {
    const pendingTools = createPendingActionToolDefs({
      sessionId: params.sessionId,
      cancelPendingAction: cancelPendingActionOnQuest,
      findQuestWithPendingAction: (sessionId: string) =>
        Quest.findOne({ sessionId, pendingAction: { $exists: true } }).sort({ createdAt: -1 }),
    });
    Object.assign(baseTools, pendingTools);
  }

  // Register Lattice tool definitions as externalTools when the flag is set, so
  // the names appended inside ChatCompletionProcess actually resolve.
  // Premium overlay tool implementations merge first so explicit tools win.
  const externalTools = { ...premiumLlmTools, ...withLatticeTools(baseTools, requestBody.enableLattice) };

  try {
    await chatCompletion.process({
      body: requestBody,
      logger,
      externalTools,
      contributedToolNames: premiumLlmToolNames,
      videoToolConfigResolver: getSlackVideoToolConfigResolver(params.questId, user.id),
      callableFunctionsResolver: () => resolveCallableFunctionsEnabled(user),
    });
  } catch (processError) {
    // A credit, AI-access or moderation-throttle refusal fails identically on every retry, so it is an expected outcome, not a fault.
    const isExpectedRefusal =
      isTerminalCreditRefusal(processError) ||
      isAiAccessRefusal(processError) ||
      processError instanceof ModerationThrottleError;
    const failureLog = { questId: params.questId, error: processError };
    if (isExpectedRefusal) {
      logger.warn('[SLACK-NOTIFY] Chat processing refused before a reply was delivered', failureLog);
    } else {
      logger.error('[SLACK-NOTIFY] Chat processing failed before a reply was delivered', failureLog);
    }
    try {
      await deliverSlackProcessingFailure(params.questId, logger);
    } catch (notifyError) {
      logger.error('[SLACK-NOTIFY] Failed to deliver failure notice', {
        questId: params.questId,
        error: notifyError,
      });
    }
    // The notice already tells the user; consume the event rather than retrying into the DLQ.
    if (isExpectedRefusal) return;
    throw processError;
  } finally {
    await turnFeatures.flush();
  }

  // Inline Slack notification delivery - edits the status message with the final AI response
  // and uploads any generated images. Replaces the SlackNotificationEvents EventBridge hop.
  const quest = await Quest.findById(params.questId);

  if (!quest?.slackNotification) {
    return;
  }

  const { workspaceId, channelId, messageTs, threadTs, isPaintCommand } = quest.slackNotification as {
    workspaceId: string;
    channelId: string;
    messageTs: string;
    threadTs?: string;
    isPaintCommand?: boolean;
  };

  const slackClient = await resolveSlackClient(workspaceId, params.questId, logger);
  if (!slackClient) {
    return;
  }

  // The `text` field below (unlike `blocks`) is what Slack uses for push/desktop notifications,
  // so it must be stripped independently rather than relying on formatSimpleAgentResponse's own
  // stripping of its blocks output.
  const aiResponse = stripSearchResultCardFences(
    quest.reply || quest.replies?.[0] || 'Processing complete.',
    quest.promptMeta?.citables
  );
  let formatted = formatSimpleAgentResponse(aiResponse);

  let displayText = aiResponse;
  if (quest.pendingAction && quest.pendingAction.tool !== 'image_generation') {
    const { tool, params: pendingParams } = quest.pendingAction;

    const formattedPreview = formatPreviewFromParams(tool, pendingParams as Record<string, unknown>);
    displayText = formattedPreview;
    formatted = formatSimpleAgentResponse(formattedPreview);

    const confirmButtons = buildPendingActionButtons(quest);
    formatted.blocks = [...formatted.blocks, ...confirmButtons];

    await Quest.findByIdAndUpdate(params.questId, {
      reply: formattedPreview,
      replies: [formattedPreview],
    });
  }

  if (quest.images?.length) {
    if (isPaintCommand && quest.prompt) {
      displayText = `🎨 *Prompt:* ${quest.prompt}`;
      if (aiResponse && aiResponse !== 'Processing complete.') {
        displayText += `\n\n${aiResponse}`;
      }
    }
    formatted = formatSimpleAgentResponse(displayText);
  }

  if (messageTs) {
    try {
      await slackClient.updateMessage({
        channel: channelId,
        ts: messageTs,
        text: displayText,
        blocks: formatted.blocks,
      });
    } catch (updateError) {
      logger.error('[SLACK-NOTIFY] Failed to update status message, continuing with image upload', {
        questId: params.questId,
        messageTs,
        error: updateError,
      });
    }
  }

  if (quest.images?.length) {
    logger.info('[SLACK-NOTIFY] Uploading generated images to Slack', {
      questId: params.questId,
      imageCount: quest.images.length,
      channelId,
    });

    for (const imagePath of quest.images) {
      try {
        const imageBuffer = await getGeneratedImageStorage().download(imagePath);
        const filename = imagePath.split('/').pop() || 'generated-image.png';
        await slackClient.uploadFile({
          channel: channelId,
          filename,
          content: imageBuffer,
          threadTs: threadTs || messageTs,
        });
        logger.info('[SLACK-NOTIFY] Image uploaded to Slack', { questId: params.questId, filename });
      } catch (imgError) {
        logger.error('[SLACK-NOTIFY] Failed to upload image to Slack', {
          questId: params.questId,
          imagePath,
          error: imgError,
        });
      }
    }
  }

  // If this fails after successful delivery, EventBridge would retry the Lambda and the
  // user would receive a duplicate notification.
  await clearSlackNotification(params.questId, logger, 'after delivery (duplicate notification risk on retry)');

  logger.info('[SLACK-NOTIFY] Slack notification delivered', { questId: params.questId });
});
