import '@bike4mind/server-utils/lib/settings/registerContributedSettings';
import '@bike4mind/server-utils/navigation/registerContributedViews';
import {
  createTurnFeatureReporter,
  settleFeatureOperationFromQuest,
} from '@bike4mind/server-utils/analytics/featureOperations';
import {
  connectDB,
  questRepository,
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
  artifactContentRepository,
  artifactRepository,
  artifactVersionRepository,
  dataLakeAccessGrantRepository,
  dataLakeRepository,
  fallbackLakeSettingsRepository,
  latticeModelRepository,
  lakeAccessEventRepository,
  lakeFollowRepository,
  Quest,
  scopedSettingsRepository,
  usageEventRepository,
  generationJobRepository,
} from '@bike4mind/database';
import { userApiKeyRepository } from '@bike4mind/database/auth';
import { artifactSourceReader } from '@server/services/artifacts/artifactListReaders';
import { keySpendMeterDb } from '@bike4mind/server-utils/billing/keySpendMeter';
import { chatCreditHolds } from '@bike4mind/server-utils/billing/chatCreditHolds';
import { newAccountSpendCapAdaptersWithAlert } from '@bike4mind/server-utils/billing/newAccountSpendCapWithAlert';
import { recordUserLimitEvent } from '@bike4mind/server-utils/billing/userLimitEvents';
import { createAdminAssistantBudget } from '@bike4mind/server-utils/admin/ai/adminAssistantBudget';
import { lakeWriteToolDb } from '@bike4mind/server-utils/dataLakes/lakeWriteToolDb';
import { lakeSpaceMembership } from '@bike4mind/server-utils/dataLakes/lakeSpaceMembership';
import { NotFoundError } from '@bike4mind/utils';
import { Logger } from '@bike4mind/observability';
import { Config } from '@bike4mind/server-utils/utils/config';
import { z } from 'zod';
import { QuestStartBodySchema, ChatCompletionProcess, type ClientFrameSender } from '@bike4mind/services/llm';
import type { ToolDefinition } from '@bike4mind/services/llm/tools';
import { withLatticeTools } from '@bike4mind/server-utils/queueHandlers/latticeChatTools';
import { adminAssistantToolDefinitions } from '@server/adminAssistant';
import { premiumLlmTools } from '@bike4mind/server-utils/premium-generated/premiumLlmTools.generated';
import { premiumLlmToolNames } from '@bike4mind/server-utils/premiumLlmToolNames';
import { resolveRoleAdminPermissions } from '@bike4mind/server-utils/auth/adminRoles';
import { ownerWithheldUsers, withholdAdminRole } from '@bike4mind/server-utils/auth/apiKeyAdminScope';
import { withSpaceReach } from '@bike4mind/server-utils/auth/spaceReach';
import { premiumWorkspaceDeniedTools } from '@bike4mind/server-utils/premium-generated/premiumWorkspaceDeniedTools.generated';
import { coreTutorialTurns } from '@bike4mind/server-utils/tutorials/chatTurns';
import { premiumWorkspaceSessionSettings } from '@bike4mind/server-utils/premium-generated/premiumWorkspaceSessionSettings.generated';
import { Resource } from 'sst';
import { signingKey } from '@bike4mind/server-utils/security/signingKeys';
import { getFilesStorage, getGeneratedImageStorage } from '@bike4mind/server-utils/utils/storage/index';
import { logEvent } from '@bike4mind/server-utils/utils/analyticsLog';
import { publishPushNotification, sessionDeepLink } from '@bike4mind/server-utils/utils/pushNotifications';
import { publishLiveActivityUpdate } from '@bike4mind/server-utils/utils/liveActivityPush';
import { createChatLiveActivity, publishChatCompletedPush } from './questProcessor.push';
import { recordFirstChatValue } from '@server/analytics/funnel';
import { summarizeSession, contextSummarizeSession } from '@bike4mind/server-utils/managers/sessionManager';
import { getUserEntitlements } from '@bike4mind/server-utils/entitlements/index';
import { resolveThinkingVisibility } from '@bike4mind/server-utils/utils/thinkingVisibility';
import { operationalBillingAdapters } from '@bike4mind/server-utils/billing/operationalBilling';
import { accessibleBy } from '@casl/mongoose';
import {
  IUserDocument,
  Permission,
  SPEND_FROZEN_ERROR_CODE,
  isSpendFrozenError,
  spaceReachOf,
  turnStopNow,
} from '@bike4mind/common';
import type { ICompletionOptionTools } from '@bike4mind/llm-adapters';
import { LLMEvents, SessionEvents } from '@bike4mind/server-utils/utils/eventBus';
import {
  getSharedTokenizer,
  publishModerationEscalation,
  publishTelemetryAlertCallback,
  runDecideToolSeam,
} from '@bike4mind/server-utils/utils/chatCompletionDefaults';
import { recallMementosV2 } from '@bike4mind/server-utils/memory/recallMementosV2';
import { recallLakeMemoryForSession } from '@bike4mind/server-utils/memory/lakeMemoryRecall';
import { loadSystemPromptById } from '@bike4mind/server-utils/utils/sessionSystemPromptResolver';
import { slackToolDefinitions, createPendingActionToolDefs } from '@bike4mind/slack';
import { cancelPendingActionOnQuest } from '@bike4mind/server-utils/utils/pendingActionExecutor';
import { buildVideoToolConfig } from '@bike4mind/server-utils/videoGenerations/buildVideoToolConfig';
import { buildMusicToolConfig } from '@bike4mind/server-utils/musicGenerations/buildMusicToolConfig';
import { buildAudioToolJobs } from '@bike4mind/server-utils/generationJobs/audioJobWiring';
import {
  getCreateImageJobsDeps,
  getCreateMusicJobDeps,
  getCreateVideoJobDeps,
  getMusicJobDeps,
  getVideoJobDeps,
} from '@bike4mind/server-utils/generationJobs/wiring';
import { withJobOrigin, type RequestOrigin } from '@bike4mind/server-utils/generationJobs/requestOrigin';
import { createImageJobs } from '@bike4mind/services/imageJobs';
import { resolveImageJobFiles } from '@bike4mind/server-utils/generations/resolveImageJobFiles';
import { resolveCallableFunctionsEnabled } from '@bike4mind/server-utils/callableFunctions/access';
import { getMcpClientAdapter } from '@bike4mind/server-utils/utils/getMcpClientAdapter';
import { functionAndConnectorToolHost } from '@bike4mind/server-utils/callableFunctions/functionToolHost';
import {
  checkFreeTierDailySpendCap,
  isFreeTierDailyCapError,
} from '@bike4mind/server-utils/billing/freeTierDailyCapGate';
import {
  admitCheapLaneTurn,
  cheapLaneProcessOption,
  type CheapLaneAdmission,
} from '@bike4mind/server-utils/billing/cheapLane';
import type { ModelTrialGrant } from '@bike4mind/server-utils/billing/modelTrial';
import { checkFreeTierFeatureDailyLimit } from '@bike4mind/server-utils/billing/freeTierFeatureDailyLimit';
import { assertSpendNotFrozen } from '@bike4mind/services/creditService';
import { spendFreezeSubjectForRequest } from '@bike4mind/server-utils/billing/spendFreezeSubject';
import { imageModerationIncidents } from '@bike4mind/server-utils/moderation/imageModerationIncidents';

// Cache static ChatCompletion options (DB repos, storage clients, config) across invocations;
// dynamic per-request properties (user, sessionId, logger) are added below. Tokenizer is a
// module-level singleton (shared WASM encoder cache across warm invocations).
type ChatCompletionOptions = ConstructorParameters<typeof ChatCompletionProcess>[0];
type StaticChatCompletionOptions = Omit<ChatCompletionOptions, 'logger' | 'tokenizer' | 'sessionId' | 'user'>;

let cachedStaticOptions: StaticChatCompletionOptions | null = null;
let cachedDbConnection: typeof mongoose.connection | null = null;

const staticOptionsLogger = new Logger({ metadata: { handler: 'questProcessor' } });

export const getStaticOptions = () => {
  if (cachedStaticOptions) {
    staticOptionsLogger.debug('Reusing cached static ChatCompletion options');
    return cachedStaticOptions;
  }

  staticOptionsLogger.debug('Initializing static ChatCompletion options (first invocation)');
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
      userApiKeys: userApiKeyRepository,
      keySpend: keySpendMeterDb,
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
            return await rapidReplyResultRepository.updateResult(id, data);
          },
          updateResultByQuestId: async (questId: string, data: any) => {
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
      // list_artifacts / get_artifact read through artifactService with these, as the artifact routes do.
      artifacts: artifactRepository,
      artifactContents: artifactContentRepository,
      artifactVersions: artifactVersionRepository,
      artifactSources: artifactSourceReader,
      ...lakeWriteToolDb,
    },
    storage: getFilesStorage(),
    imageGenerateStorage: getGeneratedImageStorage(),
    imageProcessorLambdaName: Resource.ImageProcessor.name,
    wsHttpsUrl: Resource.websocket.managementEndpoint,
    slackWebhookUrl: Config.SLACK_WEBHOOK_URL,
    abilityGetter: defineAbilitiesFor,
    workspaceDeniedTools: premiumWorkspaceDeniedTools,
    // Shared with getDefaultChatCompletionOptions: the admin panel's chat can reach either path.
    adminAssistantBudget: createAdminAssistantBudget(new Logger({ metadata: { component: 'adminAssistantBudget' } })),
    workspaceSessionSettings: premiumWorkspaceSessionSettings,
    coreTutorialTurns,
    getScopeFilter: (user: IUserDocument, permission: Permission, modelName: string) =>
      accessibleBy(defineAbilitiesFor(user), permission).ofType(mongoose.models[modelName]),
    // Resolve the caller's entitlement keys so retrieval can reach entitlement-gated lakes
    // (e.g. a tag-less, entitlement-only subscriber). Pure function ref - safe to cache; the
    // per-request, per-user resolution happens inside ChatCompletionProcess.resolveEntitlementKeys.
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
    customMcp: functionAndConnectorToolHost('chat'),
    // Not spread from getDefaultChatCompletionOptions, so without this web chat never offers `decide`.
    decide: runDecideToolSeam,
    // Same seam as getDefaultChatCompletionOptions: the Slack read tools on the user's own link.
    resolveSlackAssistant: async params => {
      const { resolveSlackAssistant } =
        await import('@bike4mind/server-utils/integrations/slack/assistant/resolveSlackAssistant');
      return resolveSlackAssistant(params);
    },
    logEvent: logEvent,
    cacheRepository: cacheRepository,
    publishTelemetryAlert: publishTelemetryAlertCallback,
    telemetryHmacSecret: signingKey('telemetry-salt'),
    imageUrlSigningSecret: signingKey('search-image-url'),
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
    logger.info('Publishing auto-naming event', { sessionId, userId: session.userId });
    await SessionEvents.AutoName.publish({
      sessionId,
      userId: session.userId,
    });
    logger.info('Auto-naming event published successfully', { sessionId });
    return null; // Return null as naming happens asynchronously now
  } catch (error) {
    logger.error('Failed to publish auto-naming event', { sessionId, error });
    throw error;
  }
};

/**
 * API-key turns must not start billed video jobs: that would bypass the video-generations contract's
 * scope check and rate limit, so only session-authenticated turns are offered the tool. `origin` is stored on each job.
 */
export const getVideoToolConfigResolver = (apiKeyId: string | undefined, userId: string, origin?: RequestOrigin) =>
  apiKeyId
    ? undefined
    : () =>
        buildVideoToolConfig(userId, { availability: getVideoJobDeps(), createDeps: getCreateVideoJobDeps(origin) });

/** Same rule as video: the music-generations contract's scope check and rate limit must not be bypassed. */
export const getMusicToolConfigResolver = (apiKeyId: string | undefined, userId: string, origin?: RequestOrigin) =>
  apiKeyId
    ? undefined
    : () =>
        buildMusicToolConfig(userId, { availability: getMusicJobDeps(), createDeps: getCreateMusicJobDeps(origin) });

/**
 * Session turns start image jobs (one card per image). An API-key turn keeps the in-process render: a job it
 * started would bypass the image-generations contract's scope check and rate limit, as for video. `origin` is stored
 * on each job.
 */
export const getImageJobsResolver = (apiKeyId: string | undefined, origin?: RequestOrigin) =>
  apiKeyId
    ? undefined
    : async () => (input: Parameters<typeof createImageJobs>[0]) =>
        createImageJobs(input, {
          ...getCreateImageJobsDeps(),
          ...(origin && { repository: withJobOrigin(generationJobRepository, origin) }),
        });

/**
 * Quest Processor - shared processing core.
 *
 * Runs a single chat-completion quest end-to-end (load user/session, assemble
 * context, call the model, stream over WebSocket, persist). Designed for warm
 * reuse: the static options and DB connection are module-level singletons, so a
 * long-running container pays the setup cost once and every quest after is warm.
 *
 * Invoked by the always-on ChatCompletion HTTP server (see
 * `apps/client/server/chatCompletion/server.ts`). The caller has already validated
 * `params` against `QuestStartBodySchema` (= `LLMEvents.CompletionStart.schema`).
 */
export type ProcessQuestOptions = {
  /** Sink for the turn's websocket frames; see IChatCompletionServiceOptions.clientMessageSender. */
  clientMessageSender?: ClientFrameSender;
  desktopTools?: readonly ((getTurnSignal: () => AbortSignal | undefined) => ICompletionOptionTools)[];
  /**
   * A free try granted by the turn route (packages/server-utils/src/billing/modelTrial.ts). An argument and not a
   * field of the quest body, so no request or queued message can carry one.
   */
  modelTrial?: ModelTrialGrant['processOptions'];
};

export async function processQuest(
  params: z.infer<typeof QuestStartBodySchema>,
  logger: Logger,
  { clientMessageSender, desktopTools, modelTrial }: ProcessQuestOptions = {}
): Promise<void> {
  const handlerStartTime = Date.now();
  logger.debug('Quest processor start');

  // Reuse DB connection if available (the service keeps the container warm)
  if (!cachedDbConnection || mongoose.connection.readyState !== 1) {
    const dbStartTime = Date.now();
    await connectDB(Config.MONGODB_URI.replace('%STAGE%', Config.STAGE), logger);
    cachedDbConnection = mongoose.connection;
    logger.debug('MongoDB connected (new)', { durationMs: Date.now() - dbStartTime });
  } else {
    logger.debug('Reusing existing DB connection', { readyState: mongoose.connection.readyState });
  }

  // Load user and session in parallel for better performance
  const queryStartTime = Date.now();
  const [storedUser, session] = await Promise.all([
    User.findById(params.userId),
    sessionRepository.findById(params.sessionId),
  ]);
  logger.debug('User and session queries completed', { durationMs: Date.now() - queryStartTime });

  if (!storedUser) throw new NotFoundError('User not found');
  await resolveRoleAdminPermissions(storedUser);

  logger.updateMetadata({
    userId: params.userId,
    sessionId: params.sessionId,
    questId: params.questId,
  });

  // Validate session exists before processing
  if (!session) {
    // Update quest to stopped status
    await questRepository.update({
      id: params.questId,
      status: 'stopped',
      turnStop: turnStopNow('session_missing'),
      replies: ['Session not found. Please create a new session or refresh the page.'],
    });

    throw new NotFoundError('Session not found');
  }

  const liveActivity = createChatLiveActivity(
    { userId: params.userId, questId: params.questId, apiKeyId: params.apiKeyId },
    {
      findQuest: questId => questRepository.findById(questId),
      publishLiveActivity: event => publishLiveActivityUpdate(event, logger),
    },
    logger
  );

  const origin: RequestOrigin = { client: params.client, impersonated: params.impersonated };
  const turnFeatures = createTurnFeatureReporter({ userId: params.userId, ...origin }, logger);

  let user: typeof storedUser;
  // Recheck the current policy against the door's admission. Legacy and internal turns keep ordinary caps.
  let cheapLane: CheapLaneAdmission | undefined;
  try {
    // Web app and public chat API turns land here, so this is the caps' backstop for them. A capped turn is
    // the user's limit, not a processing failure: settle the quest with the reason instead of throwing into
    // the route's generic-failure reply and metric.
    try {
      // Ahead of the cap and the turn: a frozen subject is refused before any context is assembled.
      await assertSpendNotFrozen(
        spendFreezeSubjectForRequest(
          {
            user: { id: params.userId },
            apiKeyInfo: params.apiKeyId ? { keyId: params.apiKeyId } : undefined,
          },
          params.organizationId ?? null
        ),
        { db: { spendFreezes: spendFreezeRepository } }
      );
      const previousAdmission = params.cheapLaneAdmission;
      if (previousAdmission && previousAdmission.model === params.params.model && !params.researchMode?.enabled) {
        cheapLane = await admitCheapLaneTurn({
          user: storedUser,
          request: { model: previousAdmission.model, webSession: params.authOrigin === 'session' && !params.apiKeyId },
          billingOrganizationId: params.organizationId,
          logger,
          previousAdmission,
        });
      }
      if (!cheapLane?.turn && params.apiKeyId && params.params.model) {
        cheapLane = {
          turn: { model: params.params.model, webSession: false, laneModels: [] },
          inLane: false,
          capped: false,
        };
      }
      await checkFreeTierDailySpendCap({
        user: storedUser,
        billingOrganizationId: params.organizationId,
        usageEventRepository,
        logger,
        ...(cheapLane?.turn ? { cheapLane: cheapLane.turn } : {}),
      });
      await checkFreeTierFeatureDailyLimit({
        user: storedUser,
        feature: 'chat',
        billingOrganizationId: params.organizationId,
        logger,
        ...(cheapLane?.turn ? { cheapLane: cheapLane.turn } : {}),
      });
    } catch (error) {
      const frozen = isSpendFrozenError(error);
      if (!frozen && !isFreeTierDailyCapError(error)) throw error;
      logger.info(`Quest refused by the ${frozen ? 'spend freeze' : 'free-tier daily spend cap'}`, {
        questId: params.questId,
      });
      await questRepository.settleIfUnfinished(params.questId, {
        status: 'stopped',
        turnStop: turnStopNow('refused'),
        type: 'error',
        reply: error.message,
        replies: [error.message],
        ...(frozen ? { errorCode: SPEND_FROZEN_ERROR_CODE } : {}),
      });
      await liveActivity.end('failed');
      await settleFeatureOperationFromQuest(params.questId, logger);
      return;
    }

    // Withholding mutates the document, so do it after the billing exemption check.
    user = params.adminRoleWithheld ? withholdAdminRole(storedUser) : storedUser;

    // Prepare the request body with server-side searchers augmentation
    // Note: searchers are server-side only and not part of the API schema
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

    // Use cached static options + add dynamic properties per request
    const optionsStartTime = Date.now();
    const staticOptions = getStaticOptions();
    const chatCompletion = new ChatCompletionProcess({
      ...staticOptions,
      // Override with request-specific dynamic properties
      // A tool that re-reads the owner by id must see the same withheld role as `user`.
      db: params.adminRoleWithheld
        ? { ...staticOptions.db, users: ownerWithheldUsers(params.userId, staticOptions.db.users) }
        : staticOptions.db,
      logger,
      tokenizer: getSharedTokenizer(logger),
      sessionId: params.sessionId,
      user,
      // Resolved on a bare id object: reach on `user` itself would widen the turn's CASL ability.
      spaceReach: spaceReachOf(await withSpaceReach({ id: user.id })),
      customMcp: functionAndConnectorToolHost('chat', origin),
      audioToolJobs: buildAudioToolJobs(undefined, origin),
      ...(modelTrial ?? (cheapLane?.turn ? { cheapLane: cheapLaneProcessOption(cheapLane) } : {})),
      onStatusUpdate: liveActivity.onStatusUpdate,
      onFeatureUsed: turnFeatures.onFeatureUsed,
      ...(clientMessageSender ? { clientMessageSender } : {}),
    });
    logger.debug('ChatCompletionProcess instantiation', { durationMs: Date.now() - optionsStartTime });

    const timeToProcess = Date.now() - handlerStartTime;
    logger.debug('Calling chatCompletion.process', { durationMs: timeToProcess });
    // Build external tools: base Slack tools + conditional pending action tools,
    // plus Lattice definitions when the feature is enabled. These can't be
    // serialized through EventBridge, so they're supplied to process() directly.
    let externalTools: Record<string, ToolDefinition> | undefined;
    if (requestBody.enableSlackTools) {
      externalTools = { ...slackToolDefinitions };

      // Add the cancel tool only when the tools array includes it
      if (requestBody.tools?.includes('cancel_pending_action')) {
        const pendingTools = createPendingActionToolDefs({
          sessionId: params.sessionId,
          cancelPendingAction: cancelPendingActionOnQuest,
          findQuestWithPendingAction: (sessionId: string) =>
            Quest.findOne({ sessionId, pendingAction: { $exists: true } }).sort({ createdAt: -1 }),
        });
        Object.assign(externalTools, pendingTools);
      }
    }

    // Register Lattice tool definitions as externalTools when the flag is set, so
    // the names appended inside ChatCompletionProcess actually resolve.
    externalTools = withLatticeTools(externalTools, requestBody.enableLattice);

    // Premium overlay tool implementations (PremiumOverlayToolName): their names
    // live in the b4mLLMTools enum but their implementations are not in b4mTools;
    // without this merge an enabled premium tool silently no-ops. Spread first so
    // explicit Slack/pending/Lattice tools win on any collision.
    externalTools = { ...premiumLlmTools, ...externalTools };

    // Admin assistant tools: empty unless the DB-loaded user is an admin. The session-surface gate
    // in ChatCompletionProcess decides whether they are enabled; spread first so they never shadow
    // an existing external tool.
    externalTools = { ...adminAssistantToolDefinitions(user), ...externalTools };

    await chatCompletion.process({
      body: requestBody,
      logger,
      externalTools,
      desktopTools,
      contributedToolNames: premiumLlmToolNames,
      videoToolConfigResolver: getVideoToolConfigResolver(params.apiKeyId, user.id, origin),
      musicToolConfigResolver: getMusicToolConfigResolver(params.apiKeyId, user.id, origin),
      imageJobsResolver: getImageJobsResolver(params.apiKeyId, origin),
      imageJobFilesResolver: resolveImageJobFiles,
      callableFunctionsResolver: () => resolveCallableFunctionsEnabled(user),
    });
  } catch (error) {
    await liveActivity.end('failed');
    await turnFeatures.flush();
    throw error;
  }
  await liveActivity.end();
  await turnFeatures.flush();
  await settleFeatureOperationFromQuest(params.questId, logger);

  await recordFirstChatValue({
    user,
    loadQuest: () => questRepository.findById(params.questId),
    visitId: params.visitId,
  });

  await publishChatCompletedPush(
    {
      userId: params.userId,
      sessionId: params.sessionId,
      questId: params.questId,
      sessionName: session.name,
      apiKeyId: params.apiKeyId,
      enableSlackTools: params.enableSlackTools,
    },
    {
      connections: Connection,
      findQuest: questId => questRepository.findById(questId),
      sessionDeepLink,
      publish: event => publishPushNotification(event, logger),
    },
    logger
  );

  return;
}
