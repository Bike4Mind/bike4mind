import { resolveAttachmentSender } from '../fabFileService/attachmentSender';
import {
  assertAuthOriginMatchesApiKey,
  BadRequestError,
  ForbiddenError,
  InternalServerError,
  isZodError,
  NotFoundError,
  type AuthOrigin,
  type PublicLakeScope,
  type ApiKeyBillingOwnerType,
  canUpdateShareable,
  ChatCompletionInvokeParamsSchema,
  hasAutoNamePlaceholderName,
  isLowSignalNamingPrompt,
  isPromptMetaModelType,
  isSupportedEmbeddingModel,
  IOrganizationDocument,
  ISessionDocument,
  IUserDocument,
  LLMModelConfig,
  ModelInfo,
  ORG_TOOL_NOT_ALLOWED_ERROR_CODE,
  formatZodError,
  getQuestErrorCode,
  PromptMeta,
  PromptMetaZodSchema,
  readOrgModelPolicy,
} from '@bike4mind/common';
import { getSettingsByNames } from '@bike4mind/utils/settings';
import { getAvailableModels } from '@bike4mind/llm-adapters';
import { resolveSuccessorChain } from '@bike4mind/llm-adapters/resolveDeprecatedModel';
import { Logger } from '@bike4mind/observability';
import { z } from 'zod';
import { admitsPrivateFileInputs } from './questStartBody';
import { getEffectiveLLMApiKeys } from '../apiKeyService';
import type { IChatCompletionServiceOptions } from './ChatCompletionFeatures';
import { QuestStartBodySchema } from './questStartBody';
import {
  createModelAdmission,
  isModelRequiresSubscriptionError,
  isOrgModelNotAllowedError,
  loadFreeTierAllowedModels,
  loadModelConfigurations,
} from './modelAdmission';
import { buildPromptMetaModel } from './buildPromptMetaModel';
import { classifyQueryComplexity } from './queryComplexityClassifier';
import { orgDisallowedTools } from './orgToolPolicy';
import { filterBuiltInTools } from './tools/toolManager';

/** What one attempt left on the quest; a retry reuses the document and must not inherit any of it. */
const PER_ATTEMPT_FIELDS = [
  'errorCode',
  'turnTiming',
  'turnStop',
  'turnDiagnostics',
  'retryRequestedAt',
  'questMasterPlanId',
] as const;

export class ChatCompletionInvoke {
  public db: IChatCompletionServiceOptions['db'];
  private logger: Logger;
  private user: IUserDocument;
  private apiKeyTableCache: any | null = null;
  private modelInfoCache: ModelInfo[] | null = null;
  private modelConfigurationsCache: LLMModelConfig[] | null = null;
  private questStartParams: z.infer<typeof QuestStartBodySchema> | null = null;
  private turnStartAutoNameDispatched = false;
  private invokeLambda?: (params: z.infer<typeof QuestStartBodySchema>) => Promise<void>;
  private getEntitlements: IChatCompletionServiceOptions['getEntitlements'];
  private autoNameSession: IChatCompletionServiceOptions['autoNameSession'];
  private grantedModelId: string | undefined;
  /** Session fetched during invoke; exposed for the wait=true path to avoid a re-fetch in process. */
  public prefetchedSession: ISessionDocument | null = null;
  /** Organization fetched during invoke; exposed for the wait=true path to avoid a re-fetch in process. */
  public prefetchedOrganization: IOrganizationDocument | null = null;
  /**
   * The project this turn runs in: the one the body named, else the one looked up from the notebook.
   * A caller that runs process() itself must pass it on, since process() reads only its own body.
   */
  public resolvedProjectId: string | undefined;

  public get autoNameDispatched(): boolean {
    return this.turnStartAutoNameDispatched;
  }

  constructor(options: IChatCompletionServiceOptions) {
    this.db = options.db;
    this.logger = options.logger;
    this.user = options.user;
    this.invokeLambda = options.invokeLambda;
    this.getEntitlements = options.getEntitlements;
    this.autoNameSession = options.autoNameSession;
    this.grantedModelId = options.grantedModelId;
  }

  /**
   * Resolve the caller's entitlement keys for the admission-time model gate.
   * Same name as `ChatCompletionProcess.resolveEntitlementKeys` but a DIFFERENT
   * shape and a different consumer: that one returns the keys with a completeness
   * signal because a lake-access context reads it, this one is keys-only because
   * the model gate has no "unknown" branch to take. Fail-safe: an
   * entitlement-resolution error (e.g. a subscription DB read failure) must
   * NEVER break the send path - degrade to tag-only matching ([]), the
   * pre-entitlement behavior. No injected resolver means [] means tag-only.
   */
  private async resolveEntitlementKeys(): Promise<string[]> {
    try {
      return (await this.getEntitlements?.(this.user)) ?? [];
    } catch (err) {
      this.logger.warn(
        `Entitlement resolution failed; falling back to tag-only model access: ${(err as Error)?.message}`
      );
      return [];
    }
  }

  /**
   * Creates the quest record and enqueues it; the actual work happens in `process`.
   * Split this way so it can be driven from a queue handler (worker or serverless function).
   */
  public async invoke({
    body,
    userId,
    authOrigin,
    apiKeyId,
    apiKeyBillingOwnerType,
    oauthClientId,
    adminRoleWithheld,
    fileInputsAllowed,
    visitId,
    client,
    impersonated,
    publicLakeScope,
    contributedToolNames,
  }: {
    body: z.infer<typeof ChatCompletionInvokeParamsSchema>;
    userId: string;
    /** Decided by the door from how it authenticated the request (see ToolContext.authOrigin). */
    authOrigin: AuthOrigin;
    /** Server-derived from `req.apiKeyInfo` - never from `body` (see QuestStartBodySchema.apiKeyId). */
    apiKeyId?: string;
    /** Server-derived from `req.apiKeyInfo`; see QuestStartBodySchema.apiKeyBillingOwnerType. */
    apiKeyBillingOwnerType?: ApiKeyBillingOwnerType;
    /** Connected app of a federated exchange key; stamped on the quest beside `apiKeyId`. */
    oauthClientId?: string;
    /** See QuestStartBodySchema.adminRoleWithheld. */
    adminRoleWithheld?: boolean;
    /** Trusted private-file admission from the authenticated door, never the public body. */
    fileInputsAllowed?: boolean;
    /** Read by the door from the request's visit cookie - never from `body` (see QuestStartBodySchema.visitId). */
    visitId?: string;
    /** Resolved by the door from the request - never from `body` (see QuestStartBodySchema.client). */
    client?: z.infer<typeof QuestStartBodySchema>['client'];
    /** See QuestStartBodySchema.impersonated. */
    impersonated?: boolean;
    /** Server-set from the caller's credential and `public_lakes` (see QuestStartBodySchema.publicLakeScope). */
    publicLakeScope?: PublicLakeScope;
    /** Premium tool map keys, governed by the org tool policy beyond the built-in enum. */
    contributedToolNames: ReadonlySet<string>;
  }) {
    // Fail at the door, not later in the worker that builds the tools.
    assertAuthOriginMatchesApiKey(authOrigin, apiKeyId);
    const now = new Date();

    const {
      params,
      sessionId,
      message,
      messageFileIds: requestedMessageFileIds,
      historyCount,
      fabFileIds: requestedFabFileIds,
      dashboardParams,
      questId,
      enableMementos,
      enableArtifacts,
      enableAgents,
      enableLattice,
      promptMode,
      skipAutoOffers,
      disableUserIntegrations,
      skipReplyChoices,
      deniedTools,
      systemPrompt,
      tools,
      projectId: requestedProjectId,
      organizationId,
      toolPromptId,
      researchMode,
      fallbackModel,
      embeddingModel,
      deepResearchConfig,
      imageConfig,
      audioConfig,
      mcpServers,
      disabledMcpConnections,
      enabledPlatformMcpConnections,
      extraContextMessages,
      correctsQuestId,
      allowedAgents,
      enableSlackTools,
      toolMode,
      timezone,
    } = ChatCompletionInvokeParamsSchema.parse(body);

    // Settle this before any write: the retry branch below overwrites an existing quest's prompt and
    // replies in place, and QuestStartBodySchema only rejects an empty message, after that has run.
    if (!message.trim()) {
      throw new BadRequestError('Message cannot be empty');
    }

    const admittedFileInputs = admitsPrivateFileInputs({ authOrigin, apiKeyId, fileInputsAllowed });
    const messageFileIds = admittedFileInputs ? requestedMessageFileIds : [];
    const fabFileIds = admittedFileInputs ? requestedFabFileIds : [];

    // An API key must name its project: that is where its `projects:read` scope is checked.
    const looksUpProject = !requestedProjectId && authOrigin === 'session' && this.user?.id === userId && !promptMode;

    // Parallelize independent operations: API keys, session, organization, project, and the correction
    // target. The correction lookup rides this batch rather than the quest batch below because its
    // validation has to settle BEFORE the quest is created - a refused correction must not mint one.
    const [apiKeyTable, session, organization, correctedTurn, sessionProjects] = await Promise.all([
      this.apiKeyTableCache ||
        getEffectiveLLMApiKeys(userId, { db: this.db, getSettingsByNames }, { logger: new Logger() }),
      this.db.sessions.findById(sessionId),
      organizationId ? this.db.organizations.findById(organizationId) : Promise.resolve(null),
      // Gated on `!questId` too, not just `correctsQuestId`: the combination is refused below with a
      // BadRequestError, and `correctsQuestId` carries no ObjectId-shape constraint, so fetching it
      // here would let a malformed id raise a CastError out of this batch ahead of that refusal.
      correctsQuestId && !questId ? this.db.quests.findById(correctsQuestId) : Promise.resolve(null),
      looksUpProject ? this.db.projects.findAccessibleReferencing(this.user, { sessionId }) : Promise.resolve([]),
    ]);

    // With several candidates there is no telling which one the user means, so none is used.
    const projectId = requestedProjectId || (sessionProjects.length === 1 ? sessionProjects[0].id : undefined);
    this.resolvedProjectId = projectId;

    if (!this.apiKeyTableCache) {
      this.apiKeyTableCache = apiKeyTable;
    }

    // Store session + org for the wait=true path to avoid a re-fetch in process
    this.prefetchedSession = session;
    this.prefetchedOrganization = organization;

    // sessionId is caller-supplied, so a deleted notebook or stale id is a client condition: warn,
    // and throw so every caller answers 404 rather than guessing what an undefined return means.
    // Nothing has been created or admitted yet, so there is no quest or credit state to unwind.
    if (!session) {
      this.logger.warn('Chat completion refused: session not found (it may have been deleted before the turn started)');
      throw new NotFoundError('Session not found');
    }

    // sessionId is caller-supplied (the public POST /api/chat contract accepts any string), and
    // nothing upstream of this class checks it against the caller - so without this, any
    // authenticated caller could target another user's notebook by id: post into its history,
    // have that notebook's full prior context sent to the model, and (with wait: true) read the
    // reply straight back in the response, bypassing the promptMeta redaction on GET
    // /api/quests/{id} entirely. Same owner-or-sharee rule as that route (quests/[id]/index.ts).
    // Update-level, not any-share: a completion appends to this notebook's history and writes
    // lastUsedModel/lastUpdated onto it, so a read-only sharee must not reach it. `this.user` is
    // the acting principal only when it is the id invoke was called for - the two are separate
    // inputs - so its groups are consulted only then, and group grants are otherwise absent
    // rather than assumed.
    const actorGroups = this.user?.id === userId ? (this.user.groups ?? []) : [];
    if (!canUpdateShareable(session, userId, actorGroups)) {
      throw new ForbiddenError('You do not have access to this session');
    }

    // An API-key caller chose these tools, so it is told which ones the org disallows. Session and
    // platform (internal) turns have them dropped silently when ChatCompletionProcess assembles the list.
    if (authOrigin === 'apiKey') {
      const disallowedTools = orgDisallowedTools(
        tools ?? [],
        readOrgModelPolicy(organization?.modelPolicy),
        contributedToolNames
      );
      if (disallowedTools.length > 0) {
        throw new ForbiddenError(`Tools not allowed by your organization: ${disallowedTools.join(', ')}`, {
          errorCode: ORG_TOOL_NOT_ALLOWED_ERROR_CODE,
        });
      }
    }

    // Get model info (depends on apiKeyTable, so must be sequential)
    let modelInfo = this.modelInfoCache;
    if (!modelInfo && apiKeyTable) {
      modelInfo = await getAvailableModels(apiKeyTable);
      this.modelInfoCache = modelInfo;
    }
    if (!modelInfo) {
      throw new InternalServerError('No available models found');
    }
    // Resolve before the availability checks: a pinned model that is now hidden or disabled is
    // absent from (or inert in) the catalog, so ChatCompletionProcess never gets to redirect it.
    // The warning-free variant, because Process still resolves params.model and owns the
    // [model-sunset] log and metric; calling the logging one here would count each redirect twice.
    const resolvedModelId = resolveSuccessorChain(params.model);
    // API-key callers keep the provider convention: a retired id that is hidden or disabled is
    // rejected (naming its successor), not rerouted. Access below is still checked on the id that runs.
    if (authOrigin === 'apiKey' && resolvedModelId !== params.model) {
      const requested = modelInfo.find(m => m.id === params.model);
      if (!requested || requested.disabled) {
        throw new BadRequestError(
          `Invalid model: "${params.model}" is not available; it is replaced by "${resolvedModelId}"`
        );
      }
    }
    // A disabled model is still listed (so the picker can show it greyed out) but must never
    // run. Reject it here with a clean message rather than letting the request reach the backend
    // and fail with a raw provider error (e.g. the Anthropic 404 for gated Fable 5). This also
    // covers sessions/agents already pinned to a model that has since been disabled.
    const availableModel = (id: string, requested: string) => {
      const found = modelInfo.find(m => m.id === id);
      if (!found) throw new BadRequestError(`Invalid model: "${requested}" is not available`);
      if (found.disabled) {
        throw new BadRequestError(
          `Model "${found.id}" is currently unavailable${found.disabledReason ? `: ${found.disabledReason}` : ''}`
        );
      }
      return found;
    };
    const model = availableModel(resolvedModelId, params.model);

    // Research mode runs every enabled configuration's model instead of the primary, so each must
    // pass the same availability gate; the access gate below covers them too.
    const researchModelIds = researchMode?.enabled
      ? [...new Set(researchMode.configurations.filter(c => c.enabled).map(c => c.model))]
      : [];
    for (const researchModelId of researchModelIds) availableModel(researchModelId, researchModelId);

    // What promptMeta.model.type is allowed to record. A completion legitimately resolves to text,
    // image or video - the media backends run through this same path - and speech-to-text is the
    // one catalog type it cannot: that is served by the transcription route, and dispatching it
    // here would fail at the provider with a raw error, so reject it up front like a disabled model.
    // An ABSENT type is a separate case and must not fail the turn: the field is declared required
    // but assembled from discovery feeds and cached catalog rows, so it degrades to unrecorded and
    // resolveQuestModelType falls back.
    if (model.type && !isPromptMetaModelType(model.type)) {
      throw new BadRequestError(`Model "${model.id}" is a ${model.type} model and cannot run a chat completion`);
    }

    // An API-key caller gets the org model refusal as a real 403 before any quest exists; other admission
    // refusals, and session turns, still surface through the quest below.
    if (authOrigin === 'apiKey') {
      const orgAdmission = createModelAdmission({
        user: this.user,
        configs: [],
        models: modelInfo,
        enforceCredits: false,
        orgModelPolicy: readOrgModelPolicy(organization?.modelPolicy),
      });
      for (const gatedModelId of [model.id, ...researchModelIds]) {
        await orgAdmission.assert(gatedModelId).catch(err => {
          if (isOrgModelNotAllowedError(err)) throw err;
        });
      }
    }

    // Initialize promptMeta for this completion attempt.
    const promptMeta: Partial<PromptMeta> = {
      model: {
        ...buildPromptMetaModel(model),
        parameters: {
          temperature: params.temperature,
          topP: params.top_p,
          maxTokens: params.max_tokens,
          presencePenalty: params.presence_penalty,
          frequencyPenalty: params.frequency_penalty,
          logitBias: params.logit_bias || undefined,
          stream: params.stream,
        },
      },
      session: {
        id: sessionId,
        userId,
        organizationId: organizationId || undefined,
        projectId: projectId,
        agentId: session.agentIds?.[0],
        agentName: session.agentIds?.[0] ? `Agent ${session.agentIds[0]}` : undefined,
      },
      context: {
        knowledgeBaseEntries: fabFileIds,
        requestedHistoryCount: historyCount,
        messageHistoryLength: 0,
        totalMessageCount: 0,
        attachedFiles: messageFileIds.map(fileId => ({ id: fileId })),
        systemPrompt: message,
        userPrompt: message,
        conversationContext: [], // messageHistory is not in scope here
      },
      performance: {
        totalResponseTime: 0,
        contextRetrievalTime: 0,
        modelInferenceTime: 0,
        streamingPerformance: {
          chunkCount: 0,
          totalStreamTime: 0,
          totalChars: 0,
          charsPerSecond: 0,
        },
        featureExecutionTimes: {},
        databaseOperationTimes: {},
      },
      executionTracking: {
        steps: [],
        currentStep: 'initialization',
        completedSteps: [],
        failedSteps: [],
      },
      // Seed the status log with request-lifecycle timestamps not captured
      // elsewhere. The queue-processed start is the existing "Processing your
      // request..." entry (ChatCompletionProcess), so it is intentionally NOT
      // duplicated here. `now` is the backend-receive time (same value used for
      // quest.timestamp), reused not re-stamped. The client-submit time rides in
      // on the request payload (`clientSubmittedAt`).
      statusLog: [
        ...(body.clientSubmittedAt
          ? [{ status: 'Submitted from client', timestamp: new Date(body.clientSubmittedAt) }]
          : []),
        { status: 'Received by backend', timestamp: now },
      ],
      ...(toolMode ? { toolMode } : {}),
      // Drives the "is unavailable; answering with" status line in ChatCompletionProcess.
      ...(model.id !== params.model ? { redirectedFrom: params.model } : {}),
    };

    // Correct-and-retry: bind the claimed correction target to the caller's session before it is
    // persisted, for the same reason the retry path below re-checks `questId` - `sessionId` was
    // resolved through an access-scoped lookup, so a quest from another session must not become a
    // link in this session's correction chain. Refusing loudly (rather than dropping the field) is
    // deliberate: a silently-unlinked correction still sends the turn, so the user sees a normal
    // answer and the eval-pair export never learns the turn was a correction at all.
    if (correctsQuestId) {
      // A correction must create a new quest, so it cannot ride a retry: the `questId` branch
      // below overwrites the flagged quest in place, which would both destroy the answer the
      // chain exists to preserve and drop this field on the floor without a word.
      if (questId) {
        this.logger.warn(`Refusing correction of ${correctsQuestId}: correctsQuestId cannot be combined with questId.`);
        throw new BadRequestError('correctsQuestId cannot be combined with questId');
      }
      if (!correctedTurn || correctedTurn.sessionId !== sessionId) {
        this.logger.warn(
          `Quest ${correctsQuestId} is not a correctable turn in session ${sessionId}; refusing correction.`
        );
        throw new NotFoundError('Quest not found');
      }
    }

    // Parallelize independent operations: quest ops + admin settings + session update
    const [
      quest,
      defaultEmbeddingModel,
      modelConfigurations,
      enforceCredits,
      freeTierAllowedModels,
      autoNameNotebookSetting,
    ] = await Promise.all([
      // Quest creation/update
      questId
        ? this.db.quests.findById(questId).then(async q => {
            if (!q) {
              this.logger.warn(
                `Quest not found for questId: ${questId}. Quest may have been deleted before the quest was started.`
              );
              throw new NotFoundError('Quest not found');
            }
            // Bind the retry to the caller's target session. `sessionId` was resolved through an
            // access-scoped lookup upstream (getOrCreateSession), so refusing a quest that belongs
            // to a different session stops a caller retrying/overwriting another user's quest by id.
            // Throw rather than returning null: a bare null flowed to `if (!quest) return` and made
            // the invoke a silent no-op (a 200 with no quest on the media routes). The same generic
            // NotFound as the missing-quest case keeps the refusal from leaking whether the quest
            // exists in a session the caller cannot see.
            if (q.sessionId !== sessionId) {
              this.logger.warn(`Quest ${questId} does not belong to session ${sessionId}; refusing retry.`);
              throw new NotFoundError('Quest not found');
            }
            // Retry path: clear prior replies and images.
            // An edited prompt is a new request, so it gets a fresh data lake save budget. A plain retry
            // keeps the count: the files its earlier attempt saved still exist.
            const promptEdited = q.prompt !== message;
            q.type = 'message';
            q.reply = null;
            q.replies = [];
            q.questMasterReply = null;
            q.fallbackInfo = null;
            q.images = [];
            q.prompt = message;
            // Both read the stored turn, so they run before its files are overwritten.
            const keepsSender = (messageFileIds ?? []).every(id => (q.fabFileIds ?? []).includes(id));
            const attachmentsSentBy = keepsSender
              ? q.attachmentsSentBy
              : await resolveAttachmentSender(
                  this.db.quests,
                  { sessionId, fileIds: messageFileIds, userId },
                  this.logger
                );
            q.fabFileIds = messageFileIds || []; // ONLY message files
            q.attachmentsSentBy = attachmentsSentBy;
            q.timestamp = now;
            q.status = 'running';
            q.promptMeta = promptMeta;
            q.agentIds = session.agentIds || [];
            // Clear a stale classifier from a prior failed attempt - otherwise a retry that
            // succeeds (or fails for a different, uncoded reason) still reports the old code.
            // Two clears, both needed: this one is what the caller sees, because the function
            // returns this local `q` and not the update's result. It does NOT reach the database
            // (a `$set` of `undefined` is dropped), which is what the `unset` option below is for.
            // `null` is not an option: ChatAckSchema types errorCode as an optional enum and rejects null.
            q.errorCode = undefined;
            q.turnTiming = undefined;
            q.turnStop = undefined;
            q.turnDiagnostics = undefined;
            q.retryRequestedAt = undefined;
            // A turn written by the retired in-chat plan feature keeps its plan id, and the client
            // shows a legacy-plan note in place of any reply that has one. A retry is an ordinary turn.
            q.questMasterPlanId = undefined;
            await this.db.quests.update(
              {
                id: q.id,
                type: q.type,
                reply: q.reply,
                replies: q.replies,
                questMasterReply: q.questMasterReply,
                fallbackInfo: q.fallbackInfo,
                images: q.images,
                prompt: q.prompt,
                fabFileIds: q.fabFileIds,
                timestamp: q.timestamp,
                status: q.status,
                promptMeta: q.promptMeta,
                agentIds: q.agentIds,
                ...(attachmentsSentBy && { attachmentsSentBy }),
              },
              {
                unset: [
                  ...PER_ATTEMPT_FIELDS,
                  ...(attachmentsSentBy ? [] : (['attachmentsSentBy'] as const)),
                  ...(promptEdited ? (['lakeSaveCount'] as const) : []),
                ],
              }
            );
            if (promptEdited) q.lakeSaveCount = undefined;
            return q;
          })
        : resolveAttachmentSender(this.db.quests, { sessionId, fileIds: messageFileIds, userId }, this.logger).then(
            attachmentsSentBy =>
              this.db.quests.create({
                sessionId,
                prompt: message,
                fabFileIds: messageFileIds || [], // ONLY message files
                attachmentsSentBy,
                type: 'message' as const,
                timestamp: now,
                replies: [],
                status: 'running',
                promptMeta,
                agentIds: session.agentIds || [],
                // Session-bound by the guard above, so the chain a correction claims to extend is
                // always one the caller can actually see.
                correctsQuestId,
                ...(apiKeyId && oauthClientId ? { apiKeyId, oauthClientId } : {}),
              })
          ),

      // Admin settings fetches
      this.db.adminSettings.getSettingsValue('defaultEmbeddingModel'),
      this.modelConfigurationsCache || this.getModelConfigurations(),
      this.db.adminSettings.getSettingsValue('enforceCredits'),
      loadFreeTierAllowedModels(this.db.adminSettings),
      this.db.adminSettings.getSettingsValue('AutoNameNotebook'),

      this.db.sessions.update({ id: sessionId, lastUpdated: now, updatedAt: now }),
    ]);

    if (!this.modelConfigurationsCache && modelConfigurations) {
      this.modelConfigurationsCache = modelConfigurations;
    }

    if (!quest) {
      return;
    }

    try {
      if (!defaultEmbeddingModel || !isSupportedEmbeddingModel(defaultEmbeddingModel)) {
        throw new InternalServerError('Default embedding model not found or not supported');
      }
      const originalModel = model.id;
      const modelToUse = originalModel;

      // Same admission rule as every other model-selection path (see ./modelAdmission). Research-mode
      // configuration models are admitted by the same rule as the primary.
      const admission = createModelAdmission({
        user: this.user,
        configs: modelConfigurations,
        // Not resolveEntitlementKeys(): admission must see a failed read to answer the free-tier gate
        // with a retryable 503 rather than the upgrade prompt; it degrades to [] for other gates itself.
        getEntitlements: async () => (await this.getEntitlements?.(this.user)) ?? [],
        models: modelInfo,
        enforceCredits: enforceCredits === true,
        freeTierAllowedModels,
        grantedModelId: this.grantedModelId,
        call: { feature: 'chat', viaApiKey: authOrigin === 'apiKey' },
        orgModelPolicy: readOrgModelPolicy(organization?.modelPolicy),
      });
      for (const gatedModelId of [originalModel, ...researchModelIds]) {
        await admission.assert(gatedModelId).catch(async err => {
          // A free-tier caller picking a paid model is their plan, not a fault: warn, still refuse.
          const message = `Model ${gatedModelId} is not admitted: ${(err as Error).message}`;
          if (isModelRequiresSubscriptionError(err)) {
            this.logger.warn(message);
            // Best-effort: a failed record must never replace the refusal rethrown below.
            await this.db
              .recordLimitEvent({ userId: this.user.id, kind: 'model_requires_paid_plan', model: gatedModelId })
              .catch(recordError => this.logger.warn('[USER_LIMIT_EVENT] failed to record', recordError));
          } else this.logger.error(message);
          throw err;
        });
      }

      let currentEmbeddingModel = embeddingModel;
      if (!currentEmbeddingModel) {
        currentEmbeddingModel = defaultEmbeddingModel;
      }
      const builtInTools = filterBuiltInTools(tools);
      const queryComplexity = classifyQueryComplexity(
        message || '',
        fabFileIds || [],
        messageFileIds || [],
        builtInTools,
        researchMode,
        session.agentIds || []
      );

      this.logger.info(`🚀🚀🚀🚀🚀🚀🚀 [RapidReply] Query complexity: ${queryComplexity}`);

      // After admission, so a refused turn never names the notebook.
      const autoNameDispatched = await this.dispatchTurnStartAutoName({
        session,
        message,
        messageFileIds,
        enabled: Boolean(autoNameNotebookSetting),
      });
      this.turnStartAutoNameDispatched = autoNameDispatched;

      this.questStartParams = QuestStartBodySchema.parse({
        userId,
        questId: quest.id,
        message,
        messageFileIds,
        historyCount,
        fabFileIds,
        params,
        dashboardParams,
        enableMementos,
        enableArtifacts,
        enableAgents,
        enableLattice,
        promptMode,
        // Must be carried explicitly: this literal - not the parsed request - is what
        // dispatchQuest ships to the async worker, so a field omitted here is silently dropped on
        // every path except `wait: true`.
        skipAutoOffers,
        disableUserIntegrations,
        skipReplyChoices,
        deniedTools,
        authOrigin,
        apiKeyId,
        fileInputsAllowed,
        ...(apiKeyBillingOwnerType ? { apiKeyBillingOwnerType } : {}),
        ...(adminRoleWithheld ? { adminRoleWithheld } : {}),
        ...(visitId ? { visitId } : {}),
        ...(client ? { client } : {}),
        ...(impersonated ? { impersonated } : {}),
        ...(publicLakeScope ? { publicLakeScope } : {}),
        systemPrompt,
        promptMeta: PromptMetaZodSchema.parse(quest.promptMeta),
        sessionId: session.id,
        tools,
        mcpServers,
        disabledMcpConnections,
        enabledPlatformMcpConnections,
        projectId,
        organizationId,
        toolPromptId,
        researchMode,
        fallbackModel,
        model: modelToUse,
        embeddingModel: currentEmbeddingModel,
        queryComplexity,
        imageConfig,
        audioConfig,
        deepResearchConfig,
        extraContextMessages,
        allowedAgents,
        enableSlackTools,
        timezone,
        ...(autoNameDispatched ? { autoNameDispatched } : {}),
      });

      if (this.invokeLambda && this.questStartParams) {
        this.logger.info('🌍 [SERVER] invokeLambda start:', new Date().toISOString());
        await this.invokeLambda(this.questStartParams);
        // Pinned only after the access check and dispatch: a model that cannot run must not stick to the session.
        // A granted model runs this turn only, so the session keeps the user's own pick.
        if (session.lastUsedModel !== model.id && this.grantedModelId !== model.id) {
          await this.db.sessions
            .update({ id: sessionId, lastUsedModel: model.id })
            .catch(error => this.logger.warn(`Failed to pin ${model.id} to session ${sessionId}`, error));
        }
      } else {
        throw new InternalServerError('No invokeLambda function provided');
      }
    } catch (error) {
      let errorMessage = `Something went wrong. Please try again.`;
      if (isZodError(error)) {
        errorMessage = formatZodError(error);
      } else if (error instanceof Error) {
        errorMessage = error.message;
      }

      quest.promptMeta = {
        ...quest.promptMeta,
        promptErrors: [errorMessage],
      };

      quest.type = 'error';
      quest.status = 'done';
      quest.reply = errorMessage;
      await this.db.quests.update({
        id: quest.id,
        promptMeta: quest.promptMeta,
        type: quest.type,
        status: quest.status,
        reply: quest.reply,
        errorCode: getQuestErrorCode(error),
      });
    }
    return quest;
  }

  /**
   * Names a new notebook from its prompt as the turn starts, instead of after the reply. Awaited:
   * a fire-and-forget publish from a Lambda only leaves when the frozen container is next reused.
   * Returns whether the AutoName event went out; when it did not, the after-reply
   * AutoNameSessionFeature stays the fallback. Mirrors the worker's guards (sessionAutoNaming.ts):
   * a notebook that is already named, or that no longer carries a placeholder name, is left alone.
   * A low-signal prompt ("Hello") is skipped so it does not become a "Greeting" title; the next
   * turn with substance names it.
   */
  private async dispatchTurnStartAutoName({
    session,
    message,
    messageFileIds,
    enabled,
  }: {
    session: ISessionDocument;
    message: string;
    messageFileIds: string[];
    enabled: boolean;
  }): Promise<boolean> {
    if (!enabled || session.isAutoNamed || !hasAutoNamePlaceholderName(session)) return false;
    if (isLowSignalNamingPrompt(message, messageFileIds.length)) return false;
    try {
      await this.autoNameSession(session.id, this.logger);
      return true;
    } catch (error) {
      // Naming is not worth failing the turn over; the after-reply fallback still runs.
      this.logger.warn(`Turn-start auto-naming publish failed for session ${session.id}`, error);
      return false;
    }
  }

  private getModelConfigurations = (): Promise<LLMModelConfig[]> => loadModelConfigurations(this.db.adminSettings);
}
