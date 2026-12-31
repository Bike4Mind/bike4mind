import '../lib/settings/registerContributedSettings';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { agentRepository } from '@bike4mind/database/models/ai/AgentModel';
import { apiKeyRepository } from '@bike4mind/database/models/auth/ApiKeyModel';
import { cacheRepository } from '@bike4mind/database/models/infra/ops/CacheModel';
import { artifactRepository } from '@bike4mind/database/models/content/ArtifactModel';
import { artifactContentRepository } from '@bike4mind/database/models/content/ArtifactContentModel';
import { artifactVersionRepository } from '@bike4mind/database/models/content/ArtifactVersionModel';
import { Connection } from '@bike4mind/database/models/social/ConnectionModel';
import { creditTransactionRepository } from '@bike4mind/database/models/billing/CreditTransactionModel';
import { defineAbilitiesFor } from '@bike4mind/database/ability';
import { fabFileChunkRepository, fabFileRepository } from '@bike4mind/database/models/content/FabFileModel';
import { lakeAccessEventRepository } from '@bike4mind/database/models/ai/LakeAccessEventModel';
import { lakeFollowRepository } from '@bike4mind/database/models/ai/LakeFollowModel';
import { latticeModelRepository } from '@bike4mind/database/models/ai/LatticeModel';
import { mcpServerRepository } from '@bike4mind/database/models/ai/McpServerModel';
import { mementoRepository } from '@bike4mind/database/models/content/MementoModel';
import { mongoose } from '@bike4mind/database/mongoose';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import { spendFreezeRepository } from '@bike4mind/database/models/billing/SpendFreezeModel';
import { projectRepository } from '@bike4mind/database/models/content/ProjectModel';
import { promptRepository } from '@bike4mind/database/models/content/PromptModel';
import { questRepository } from '@bike4mind/database/models/content/QuestModel';
import { rapidReplyMappingRepository } from '@bike4mind/database/models/ai/RapidReplyMappingModel';
import { rapidReplyResultRepository } from '@bike4mind/database/models/ai/RapidReplyResultModel';
import { Session, sessionRepository } from '@bike4mind/database/models/auth/SessionModel';
import { scopedSettingsRepository } from '@bike4mind/database/models/infra/ops/ScopedSettingModel';
import { skillRepository } from '@bike4mind/database/models/ai/SkillModel';
import { usageEventRepository } from '@bike4mind/database/models/billing/UsageEventModel';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import { dataLakeAccessGrantRepository } from '@bike4mind/database/models/ai/DataLakeAccessGrantModel';
import { dataLakeRepository } from '@bike4mind/database/models/ai/DataLakeModel';
import { fallbackLakeSettingsRepository } from '@bike4mind/database/models/infra/ops/FallbackLakeSettingModel';
import { userApiKeyRepository } from '@bike4mind/database/models/auth/UserApiKeyModel';
import { keySpendMeterDb } from '../billing/keySpendMeter';
import { chatCreditHolds } from '../billing/chatCreditHolds';
import { newAccountSpendCapAdaptersWithAlert } from '../billing/newAccountSpendCapWithAlert';
import { recordUserLimitEvent } from '../billing/userLimitEvents';
import { lakeWriteToolDb } from '../dataLakes/lakeWriteToolDb';
import {
  ChatModels,
  bedrockClientCredentials,
  ContextTelemetry,
  ContextTelemetryAlerts,
  IMcpServerDocument,
  IUserDocument,
  ModelBackend,
  Permission,
  type ModelInfo,
} from '@bike4mind/common';
import type { MCPClient } from '@bike4mind/mcp';
import { getEffectiveLLMApiKeys } from '@bike4mind/auth/apiKeyService';
import type { DecideToolFn, IChatCompletionServiceOptions } from '@bike4mind/services/llm';
import { ApiKeyTable, getAvailableModels, getLlmByModel } from '@bike4mind/llm-adapters';
import { getSettingsByNames } from '@bike4mind/utils/settings';
import { type ITokenizer, TiktokenTokenizer } from '@bike4mind/utils/tokenCounting';
import { ILogger, Logger } from '@bike4mind/observability';
import { accessibleBy } from '@casl/mongoose';
import { operationalBillingAdapters } from '../billing/operationalBilling';
import { logEvent } from './analyticsLog';
import { signingKey } from '../security/signingKeys';
import { recallMementosV2 } from '../memory/recallMementosV2';
import { recallLakeMemoryForSession } from '../memory/lakeMemoryRecall';
import { loadSystemPromptById } from './sessionSystemPromptResolver';
import { summarizeSession, contextSummarizeSession } from '../managers/sessionManager';
import { getUserEntitlements } from '../entitlements/index';
import { resolveThinkingVisibility } from './thinkingVisibility';
import { Config } from './config';
import { getFilesStorage, getGeneratedImageStorage } from './storage/index';
import { Resource } from 'sst';
import { premiumWorkspaceDeniedTools } from '../premium-generated/premiumWorkspaceDeniedTools.generated';
import { coreTutorialTurns } from '../tutorials/chatTurns';
import { premiumWorkspaceSessionSettings } from '../premium-generated/premiumWorkspaceSessionSettings.generated';
import { buildMcpEnvVariables } from './mcpEnv';
import { LLMEvents, ModerationEvents, TelemetryEvents } from './eventBus';
import { imageModerationIncidents } from '../moderation/imageModerationIncidents';
import { lakeSpaceMembership } from '../dataLakes/lakeSpaceMembership';

/**
 * Publish telemetry alert events to EventBridge for async processing.
 * The actual alert handling (Slack notification, GitHub issue creation, dedup)
 * is done by the dedicated telemetryAlert event handler Lambda.
 *
 * This ensures alerts complete even when the main request Lambda terminates.
 * Exported for use by QuestProcessor which handles async completions.
 */
export const publishTelemetryAlertCallback = async (args: {
  telemetry: ContextTelemetry;
  alertConfig: ContextTelemetryAlerts;
  requestId?: string;
}): Promise<void> => {
  await TelemetryEvents.Alert.publish({
    telemetry: args.telemetry,
    alertConfig: args.alertConfig,
    requestId: args.requestId,
  });
};

/** Hands a moderation escalation to the liveops alert handler; shared by every chat host. */
export const publishModerationEscalation: NonNullable<
  IChatCompletionServiceOptions['notifyModerationEscalation']
> = async alert => {
  await ModerationEvents.Escalation.publish(alert);
};

/**
 * The `decide` tool's host seam: the same runner, credit hold and retry the public decisions route
 * uses, so a tool answer and an API answer are one code path. Shared by the default options and
 * questProcessor's hand-built static options; a host that omits it never offers `decide`.
 */
export const runDecideToolSeam: DecideToolFn = async params => {
  const { runDecisionTool } = await import('../decisions/runDecisionTool');
  return runDecisionTool({ ...params, source: params.authOrigin === 'apiKey' ? 'api' : 'web' });
};

// Create an adapter for sessionService.autoName to publish event to EventBridge
const autoNameSessionAdapter = async (sessionId: string, logger: Logger): Promise<string | null> => {
  // Import SessionEvents dynamically to avoid circular dependencies
  const { SessionEvents } = await import('./eventBus');

  // Get the session to determine the userId
  const session = await Session.findById(sessionId);
  if (!session) {
    logger.warn(`Session ${sessionId} not found for auto-naming`);
    return null;
  }

  // Publish event to EventBridge for async processing
  try {
    await SessionEvents.AutoName.publish({
      sessionId,
      userId: session.userId,
    });
    logger.info(`Auto-naming event published for session ${sessionId}`);
    return null; // Return null as naming happens asynchronously now
  } catch (error) {
    logger.error(`Failed to publish auto-naming event for session ${sessionId}:`, error);
    throw error;
  }
};

type DefaultChatCompletionOptions = Omit<
  IChatCompletionServiceOptions,
  'user' | 'sessionId' | 'features' | 'logger' | 'tokenizer'
>;

// Memoized lazy factory.
//
// Previously a module-level `export const defaultChatCompletionOptions` evaluated
// `getFilesStorage()`, `getGeneratedImageStorage()`, `Resource.websocket.managementEndpoint`,
// and `Resource.SECRET_ENCRYPTION_KEY.value` at module load. Any Lambda whose link array
// omitted those resources crashed at cold start the moment something in the import chain
// pulled this file in (e.g. just to grab `getSharedTokenizer`).
//
// The factory below defers all Resource access to first invocation, matching the lazy
// pattern in `@bike4mind/server-utils/utils/storage` and the queueHandler service factories. Memoization
// preserves the prior reference-equality semantics for callers that spread the object.
let _defaultChatCompletionOptions: DefaultChatCompletionOptions | undefined;

export const getDefaultChatCompletionOptions = (): DefaultChatCompletionOptions => {
  if (_defaultChatCompletionOptions) return _defaultChatCompletionOptions;
  _defaultChatCompletionOptions = {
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
      latticeModels: latticeModelRepository,
      // Audit trail for images blocked by the image_generation/edit_image tools'
      // moderation gate. The gate itself is unconditional (constructed inline
      // in the tool) - this only wires the incident record, not the block.
      imageModerationIncidents,
      lakeAccessEvents: lakeAccessEventRepository,
      lakeFollows: lakeFollowRepository,
      scopedSettings: scopedSettingsRepository,
      // list_artifacts / get_artifact. No artifactSources here: that reader lives in apps/client, so
      // notebook names come back null on these paths while ids and access are the same.
      artifacts: artifactRepository,
      artifactContents: artifactContentRepository,
      artifactVersions: artifactVersionRepository,
      ...lakeWriteToolDb,
    },
    storage: getFilesStorage(),
    imageGenerateStorage: getGeneratedImageStorage(),
    wsHttpsUrl: Resource.websocket.managementEndpoint,
    slackWebhookUrl: Config.SLACK_WEBHOOK_URL,
    // Queue is NOT included here - consumers must create SQSService per-request
    // to avoid credential expiration issues.
    // @deprecated: Use scope instead
    abilityGetter: defineAbilitiesFor,
    workspaceDeniedTools: premiumWorkspaceDeniedTools,
    workspaceSessionSettings: premiumWorkspaceSessionSettings,
    coreTutorialTurns,
    getScopeFilter: (user: IUserDocument, permission: Permission, modelName: string) =>
      accessibleBy(defineAbilitiesFor(user), permission).ofType(mongoose.models[modelName]),
    // Resolve entitlement keys so ALL chat surfaces (chat/opti/voice/ai-llm/rapid-reply/slack)
    // reach entitlement-gated lakes - a tag-less subscriber gets the SAME lake access a
    // comp-tag holder already gets here, closing the Q3b asymmetry on the generic surfaces
    // (not just the libonc Tutor). Pure fn ref; per-request resolution is memoized in core.
    getEntitlements: getUserEntitlements,
    getThinkingVisibility: resolveThinkingVisibility,
    autoNameSession: autoNameSessionAdapter,
    notifyModerationEscalation: publishModerationEscalation,
    invokeCreateMemento: async (questId, sessionId, userId, prompt, model, flags): Promise<void> => {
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
    // Loaded on first use: the budget module reaches the database and decision-provider barrels, which must
    // stay off the static import graph of the chat routes (baseApi.importGraph.repo.test.ts).
    adminAssistantBudget: {
      open: async input => {
        const { createAdminAssistantBudget } = await import('../admin/ai/adminAssistantBudget');
        return createAdminAssistantBudget(adminAssistantBudgetLogger).open(input);
      },
    },
    recallLakeMemory: recallLakeMemoryForSession,
    // Shared with the queue processors - see sessionSystemPromptResolver for why this must not be
    // an inline lambda per factory.
    loadSystemPromptById,
    summarizeSession: summarizeSession,
    contextSummarizeSession: contextSummarizeSession,
    getMcpClient: async (
      mcpServer: IMcpServerDocument
    ): Promise<{
      serverName: string;
      getTools: () => Promise<MCPClient['tools']>;
      callTool: (toolName: string, toolArgs: any) => Promise<any>;
    }> => {
      return {
        serverName: mcpServer.name,
        getTools: async () => {
          const { InvokeCommand, LambdaClient } = await import('@aws-sdk/client-lambda');
          const { assertMcpServerStartable } = await import('@bike4mind/mcp');
          // Create fresh LambdaClient per-call to prevent credential expiration in warm containers
          const client = new LambdaClient({});

          const envVariables = await buildMcpEnvVariables(mcpServer);
          assertMcpServerStartable(mcpServer.name, envVariables);
          const command = new InvokeCommand({
            FunctionName: Resource.mcpHandler.name,
            Payload: JSON.stringify({
              id: mcpServer.id,
              envVariables,
              name: mcpServer.name,
              action: 'getTools',
              userId: mcpServer.userId,
            }),
            InvocationType: 'RequestResponse',
          });
          const response = await client.send(command);
          const result = JSON.parse(Buffer.from(response.Payload || '').toString());
          return result as MCPClient['tools'];
        },
        callTool: async (toolName: string, toolArgs: any) => {
          const { InvokeCommand, LambdaClient } = await import('@aws-sdk/client-lambda');
          const { assertMcpServerStartable } = await import('@bike4mind/mcp');
          // Create fresh LambdaClient per-call to prevent credential expiration in warm containers
          const client = new LambdaClient({});

          const envVariables = await buildMcpEnvVariables(mcpServer);
          assertMcpServerStartable(mcpServer.name, envVariables);
          const command = new InvokeCommand({
            FunctionName: Resource.mcpHandler.name,
            Payload: JSON.stringify({
              id: mcpServer.id,
              envVariables,
              name: mcpServer.name,
              action: 'callTool',
              toolName,
              toolArgs,
              userId: mcpServer.userId,
            }),
            InvocationType: 'RequestResponse',
          });

          const response = await client.send(command);
          const result = JSON.parse(Buffer.from(response.Payload || '').toString());
          return result;
        },
      };
    },
    decide: runDecideToolSeam,
    // The Slack read tools' seam: the signed-in user's own Slack link, offered only on their session
    // turns while it is connected. Imported lazily, so a turn without a Slack link never loads the SDK.
    resolveSlackAssistant: async params => {
      const { resolveSlackAssistant } = await import('../integrations/slack/assistant/resolveSlackAssistant');
      return resolveSlackAssistant(params);
    },
    logEvent: logEvent,
    cacheRepository: cacheRepository,
    publishTelemetryAlert: publishTelemetryAlertCallback,
    telemetryHmacSecret: signingKey('telemetry-salt'),
    imageUrlSigningSecret: signingKey('search-image-url'),
  };
  return _defaultChatCompletionOptions;
};

// PERFORMANCE: Module-level singleton tokenizer that persists across Lambda warm invocations.
// The WASM tiktoken encoder cache is reused across requests, avoiding repeated encoder creation
// and preventing WASM memory leaks from un-freed encoders.
const tokenizerLogger = new Logger({ metadata: { component: 'tokenizer' } });
const adminAssistantBudgetLogger = new Logger({ metadata: { component: 'adminAssistantBudget' } });
let sharedTokenizer: TiktokenTokenizer | null = null;

/**
 * Returns the shared tokenizer singleton. When a request-scoped logger is provided,
 * returns a lightweight proxy that delegates WASM encoder ops to the singleton (preserving
 * the encoder cache) but routes log output through a child of the provided logger enriched
 * with `{ component: 'tokenizer' }`. This means tokenizer logs carry full request context
 * (requestId, userId, etc.) without sacrificing the singleton WASM encoder benefit.
 */
export function getSharedTokenizer(logger?: ILogger): ITokenizer {
  if (!sharedTokenizer) {
    sharedTokenizer = new TiktokenTokenizer({ logger: tokenizerLogger });
  }
  if (logger) {
    const enrichedLogger = logger.withMetadata?.({ component: 'tokenizer' }) ?? logger;
    return sharedTokenizer.withLogger(enrichedLogger);
  }
  return sharedTokenizer;
}

/**
 * Whether `modelInfo` can actually serve a completion with these keys. `getLlmByModel`
 * returns null when the provider key is absent AND throws ('<provider> API key is expired')
 * when a stored key is past its expiry - both mean "not usable" here, so the throw is
 * swallowed rather than surfaced as a 500. Shared by the resolver's fallback decision and
 * chat.ts's no-usable-model guard so they agree on what "usable" means.
 */
export function isChatModelUsable(apiKeys: ApiKeyTable, modelInfo: ModelInfo | undefined, logger: Logger): boolean {
  if (!modelInfo) return false;
  try {
    return getLlmByModel(apiKeys, { modelInfo, logger }) !== null;
  } catch {
    return false;
  }
}

/**
 * Heuristic name match for an Ollama embedding model. The Ollama backend enumerates every
 * pulled model as type 'text', so an embedding model (e.g. nomic-embed-text) would otherwise
 * be a valid chat fallback and answer with empty replies. Matched by id against known
 * embedding families; kept deliberately narrow so a general model like gemma3 does NOT trip
 * the `embeddinggemma` term. Self-contained on purpose - do not couple to ollamaBackend.
 */
export function isLikelyEmbeddingModel(id: string): boolean {
  return /embed|bge-|bge:|minilm|arctic-embed|embeddinggemma/i.test(id);
}

export interface ResolvedDefaultChatModel {
  /** The model id to use when a request omits one. */
  model: string;
  /**
   * Effective API keys and the available-models list. Computed only on self-host
   * (undefined on hosted, where no per-request probing happens) and returned so the
   * caller can judge the model's usability without re-running the two lookups.
   */
  apiKeys?: ApiKeyTable;
  models?: ModelInfo[];
}

const DIRECT_TWIN_OF_BEDROCK_DEFAULT: Readonly<Record<string, string>> = {
  [ChatModels.CLAUDE_5_5_SONNET_BEDROCK]: ChatModels.CLAUDE_5_5_SONNET,
  // The previous schema default, still stored on deployments that saved it explicitly.
  [ChatModels.CLAUDE_5_SONNET_BEDROCK]: ChatModels.CLAUDE_5_SONNET,
};

/**
 * Resolve the default chat model for a request that omits `model`.
 *
 * Hosted (B4M_SELF_HOST !== 'true'): the Bedrock-backed schema default is always
 * reachable via IAM, so return it directly with zero extra work.
 *
 * Self-host: Bedrock needs the opt-in BEDROCK_AWS_* pair, so the schema default maps to its
 * direct-API Anthropic twin (an admin's explicit Bedrock pick is kept when that pair is set).
 * But a local-only box may have no ANTHROPIC_API_KEY at all. Probe
 * the effective keys and the live model list, then keep the configured default when
 * its provider key is usable, else fall back to the first local Ollama chat model
 * (needs no key; embedding models are skipped), else return the (unusable) default so
 * the caller can raise a clear error. The live Ollama /api/tags list is the source of
 * truth for local models, not OLLAMA_PULL_MODELS.
 */
export async function resolveDefaultChatModel(params: {
  configuredModel: string | null | undefined;
  userId: string;
  logger?: Logger;
}): Promise<ResolvedDefaultChatModel> {
  const cloudDefault = params.configuredModel || ChatModels.CLAUDE_5_5_SONNET_BEDROCK;

  if (process.env.B4M_SELF_HOST !== 'true') {
    return { model: cloudDefault };
  }

  const keepExplicitBedrock = !!params.configuredModel && bedrockClientCredentials() !== null;
  const configuredDefault = (!keepExplicitBedrock && DIRECT_TWIN_OF_BEDROCK_DEFAULT[cloudDefault]) || cloudDefault;

  const logger = params.logger ?? new Logger();
  const apiKeys = (await getEffectiveLLMApiKeys(
    params.userId,
    { db: { apiKeys: apiKeyRepository, adminSettings: adminSettingsRepository }, getSettingsByNames },
    { logger }
  )) as ApiKeyTable;
  const models = await getAvailableModels(apiKeys);

  const configuredInfo = models.find(m => m.id === configuredDefault);
  if (isChatModelUsable(apiKeys, configuredInfo, logger) && !isLikelyEmbeddingModel(configuredDefault)) {
    return { model: configuredDefault, apiKeys, models };
  }

  // First local Ollama text model that is not an embedding model (those enumerate as 'text'
  // but produce no chat reply, e.g. nomic-embed-text pulled alongside a coder model).
  const localModel = models.find(
    m => m.backend === ModelBackend.Ollama && m.type === 'text' && !isLikelyEmbeddingModel(m.id)
  );
  if (localModel) {
    // No isChatModelUsable re-check on this pick: the route guard (chat.ts) re-validates via
    // isChatModelUsable, and an Ollama model is usable iff apiKeys.ollama is set - the same
    // condition under which getAvailableModels enumerates it into `models`. So any Ollama model
    // present here is already usable, and the guard and this fallback stay in agreement.
    return { model: localModel.id, apiKeys, models };
  }

  return { model: configuredDefault, apiKeys, models };
}
