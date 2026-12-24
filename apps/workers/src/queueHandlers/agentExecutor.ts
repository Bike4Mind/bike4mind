import {
  type EmbeddingKeyTable,
  buildEmbeddingRegistry,
  resolveEmbeddingWithKeylessFallback,
} from '@bike4mind/utils/embeddingProviders';
/**
 * Agent Executor Lambda Handler
 *
 * Runs ReActAgent in an iteration loop with:
 * - Per-iteration checkpointing for Lambda self-dispatch
 * - WebSocket streaming of execution events
 * - MongoDB-based abort signal checking
 * - Credit billing per iteration (delta-based)
 * - Permission gating for sensitive tools
 * - Lambda self-dispatch via SQS for executions exceeding 15min
 *
 * Entry points:
 * 1. Direct Lambda invocation (from WebSocket route or API) - starts new execution
 * 2. SQS trigger (from agentContinuationQueue) - resumes from checkpoint
 * 3. Direct Lambda invocation with ContinuationSchema - resumes after permission response
 */

import { backgroundChildLoopFields, cappedRunSpend } from './agentExecutor.loopSpend';
import '@bike4mind/server-utils/lib/settings/registerContributedSettings';
import '@bike4mind/server-utils/lib/toolSideEffects/registerContributedToolSideEffects';
import {
  connectDB,
  sessionRepository,
  User,
  userRepository,
  adminSettingsRepository,
  organizationRepository,
  creditTransactionRepository,
  apiKeyRepository,
  spendFreezeRepository,
  fabFileRepository,
  FabFile,
  fabFileChunkRepository,
  projectRepository,
  dataLakeAccessGrantRepository,
  dataLakeRepository,
  fallbackLakeSettingsRepository,
  mongoose,
  agentExecutionRepository,
  Connection,
  agentRepository,
  mementoRepository,
  questRepository,
  latticeModelRepository,
  skillRepository,
  usageEventRepository,
  lakeAccessEventRepository,
  lakeFollowRepository,
  mcpServerRepository,
  scopedSettingsRepository,
  cacheRepository,
} from '@bike4mind/database';
import { newAccountSpendCapAdaptersWithAlert } from '@bike4mind/server-utils/billing/newAccountSpendCapWithAlert';
import { imageModerationIncidents } from '@bike4mind/server-utils/moderation/imageModerationIncidents';
import { aiAccessDeniedMessage } from '@bike4mind/services/userService/accountState';
import {
  registerLambdaErrorHandlers,
  getSettingsByNames,
  fetchAgentConversationHistory,
  fetchAndConvertFabFiles,
  processFabFilesServer,
  attachedContentExtractionBudget,
  safeInputWindow,
  DEFAULT_OUTPUT_MAX_TOKENS,
} from '@bike4mind/utils';
import { ensureImageWithinDimensionLimit } from '@bike4mind/utils/imageResize';

import {
  applyWorkspaceSessionSettings,
  workspaceAnswersTurns,
  coreTutorialAnswersTurns,
  defaultEmbeddingModelForEnv,
  isSupportedEmbeddingModel,
  libraryFlagForScope,
  readOrgModelPolicy,
  ForbiddenError,
  UnprocessableEntityError,
} from '@bike4mind/common';
import { toRetrievalFilter } from '@bike4mind/utils/retrievalExclusion';
import {
  getLlmByModel,
  getAvailableModels,
  resolveDeprecatedModelId,
  resolveOutputMaxTokens,
  type ApiKeyTable,
} from '@bike4mind/llm-adapters';
import { Logger } from '@bike4mind/observability';
import { Permission } from '@bike4mind/common';
import { accessibleBy } from '@casl/mongoose';
import { lakeWriteToolDb } from '@bike4mind/server-utils/dataLakes/lakeWriteToolDb';
import { lakeSpaceMembership } from '@bike4mind/server-utils/dataLakes/lakeSpaceMembership';
import { getUserEntitlements } from '@bike4mind/server-utils/entitlements/index';
import { resolveThinkingVisibility } from '@bike4mind/server-utils/utils/thinkingVisibility';
import { runDecisionTool } from '@bike4mind/server-utils/decisions/runDecisionTool';
import { executionPublicLakeScope, executionTurnAuth } from '@bike4mind/server-utils/auth/turnAuth';
import { resolveRoleAdminPermissions } from '@bike4mind/server-utils/auth/adminRoles';
import { ownerWithheldUsers, withholdAdminRole } from '@bike4mind/server-utils/auth/apiKeyAdminScope';
import defineAbilitiesFor from '@bike4mind/server-utils/auth/ability';
import { missionChatTools, MISSION_CHAT_TOOL_NAMES } from '@workers/deepAgent/missionChatTools';
import { premiumLlmTools } from '@bike4mind/server-utils/premium-generated/premiumLlmTools.generated';
import { premiumLlmToolNames } from '@bike4mind/server-utils/premiumLlmToolNames';
import { coreTutorialTurns } from '@bike4mind/server-utils/tutorials/chatTurns';
import { premiumWorkspaceSessionSettings } from '@bike4mind/server-utils/premium-generated/premiumWorkspaceSessionSettings.generated';
import {
  ReActAgent,
  type AgentCheckpoint,
  type AgentResult,
  type AgentStep,
  type GatedToolCall,
  type IterationResult,
  type ServerAgentDefinition,
} from '@bike4mind/agents';
import {
  CreditHolderType,
  PAID_PLAN_ENTITLEMENT_KEY,
  type AttachmentLakeAccess,
  OrchestrationDefaultsSchema,
  type IAgent,
  type IUserDocument,
  isAgentUsableBy,
  usdToCreditsExpected,
} from '@bike4mind/common';
import { usdToCreditsStochastic } from '@bike4mind/utils';
import {
  buildSharedTools,
  UrlProvenance,
  resolveToolAvailability,
  ServerAgentStore,
  ServerSubagentOrchestrator,
  PARENT_DEADLINE_BUFFER_MS,
  spentResultOf,
  type ServerSubagentTracker,
  type SubagentSpend,
  type SubagentHandoffSignal,
  type ChildExecutionStatus,
  type ToolBuilderDeps,
  type ToolBuilderCallbacks,
  buildSubagentUsageMeta,
  buildToolUsageEvent,
  recordToolUsageEvent,
  type SubagentUsageMeta,
} from '@bike4mind/services/llm';
import {
  creditService,
  apiKeyService,
  dataLakeService,
  estimateGeneratedMediaUsd,
  sessionService,
} from '@bike4mind/services';
import { mergeRetrievalSummary, type RetrievalSummary } from '@bike4mind/services/llm';
import { createAttachmentLakeAccess } from '@bike4mind/server-utils/dataLakes/attachmentLakeAccess';
// Lattice launch-gate. `resolveLatticeTools` owns the `enableLattice` flag
// resolution and the Lattice tool contribution (names + `externalTools`
// definitions); see that module's header for the Next-tracing split and the
// continuation-fallback rationale.
import { resolveLatticeTools, buildSubagentLatticeToolPool } from './agentExecutor.latticeTools';
import { resolveLoopTicketTools } from './agentExecutor.loopTicketTools';
import { resolveLoopDirectiveTools } from './agentExecutor.loopDirectiveTools';
import { LOOP_REFLECT_TIMEOUT_MS, reflectLoopRun } from './agentExecutor.loopReflection';
import { requestLoopDispatch } from '@bike4mind/server-utils/utils/loopDispatch';
// Artifact launch-gate. Same admin-AND-caller resolution the chat pipeline uses; see that module's
// header for why the start-payload/doc precedence is the part worth pinning in a test.
import {
  inheritedArtifactFields,
  resolveAgentArtifactEmissionPrompt,
  resolveAgentArtifactGate,
} from '@bike4mind/server-utils/utils/artifactGate';
import { agentArtifactPromptReaders } from './agentExecutor.artifactPrompt';
import { resolveExecutionQuestId } from './agentExecutor.resolveQuestId';
import {
  shouldWithholdToolCall,
  partitionRepeatedApprovedCalls,
  REPEATED_APPROVED_CALL_OBSERVATION,
  resumeApprovedPauseAndGateConfidence,
  handleWithheldToolCalls,
  settleGatedCall as settleGatedCallImpl,
  type GatedAction,
} from './agentExecutorUtils/toolPermissions';
import { resolveDisplayAnswer } from './agentExecutorUtils/truncatedReply';
import {
  evaluateConfidenceGate,
  formatConfidenceGateReason,
  decideIterationConfidencePause,
  gateThresholdFor,
  evaluateLowConfidenceCompletion,
  DEFAULT_LOW_CONFIDENCE_COMPLETION,
} from './agentExecutorUtils/confidenceGate';
import { rehydrateOptiPlanState, ledgerForWrite } from './agentExecutorUtils/optiPlanLedger';
import {
  buildDagResumeReport,
  clampMaxIterationsForOverCapAggregationWake,
  clampMaxIterationsForUnrunnableAggregationWake,
  isDagAggregationWake,
  abortChildExecution,
  abortDagChildren,
  makeDagDispatcher,
  onDagNodeTerminal,
} from './agentExecutorDag';
import { collectDagChildArtifactBlocks } from '@bike4mind/server-utils/utils/agentDagArtifacts';
import type { DagHandoffSignal } from '@bike4mind/services/llm';
import { filterRunnableModels, type LLMModelConfig, type ModelInfo } from '@bike4mind/common';
// `buildFirstIterationQuery` lives in its own module so it can be
// unit-tested without dragging in this file's server-only dependency graph
// (Mongo, AWS SDK, ReActAgent, etc.). `maybeBuildFirstIterationQuery` wraps
// it with the new-execution/iteration-0 gate so the gate is testable too.
import { maybeBuildFirstIterationQuery } from './agentExecutor.firstIterationQuery';
// Content materialization for the agent path - see the module header. Without it the agent gets
// attachment metadata only and can read a file solely through the chunk-backed retrieval tool.
import {
  materializeAttachmentContent,
  composeFirstIterationMessage,
  attachmentNoticeBlock,
  attachmentNoticeStrings,
  unmaterializedAttachments,
} from './agentExecutor.attachmentContent';
import {
  applySessionToolPolicy,
  delegationOffer,
  DELEGATION_TOOLS,
  runHasAttachments,
  runSessionKnowledgeIds,
  sessionDeniedTools,
} from './agentExecutor.sessionToolPolicy';
import { toUserFacingFailureMessage } from '@bike4mind/server-utils/utils/agentFailureMessage';
import { buildReActAgentRuntimeConfig, runReasoningShortfall } from './agentExecutor.reActAgentConfig';
// Per-iteration billing (delta math + #657 context-window guard + tool-internal
// spend fold, #630) lives in its own side-effect-free module so the guard and the
// fold can be unit-tested with injected effect doubles; see `agentExecutor.billing.ts`.
import {
  billIteration,
  lastRequestInputTokens,
  nextIterationCredits,
  uncoveredIterationCredits,
  buildInProcessBalanceCheck,
  readPayerBalance as loadPayerBalance,
  reseedCounters,
  addToolUsage,
  takeToolUsage,
  foldGeneratedMediaUsd,
  settleSubagentMediaUsage,
  type BillingCheckpoint,
  type BillingCounters,
  type MediaCostPhase,
  type PendingToolUsage,
} from './agentExecutor.billing';
import { buildSubagentToolConfig } from './agentExecutor.subagentToolConfig';
import { createSubagentTextDeltaSender } from './agentExecutor.subagentTextDelta';
import {
  aggregationWakeStartIteration as wakeStartIterationOf,
  aggregationGraceReasonOf,
  refusesUnrunnableModel,
  shouldGateIteration,
  stopBlockedAccountIteration,
  stopCappedIteration,
  createSharedCapReader,
  stopSpendFrozenIteration,
  SPEND_FROZEN_STOP_REASON,
  ACCOUNT_CHECK_FAILED_MESSAGE,
  createSubagentAccountCheck,
  latchedAccountDenial,
  stopOutOfCredits,
  stopUnfundedIteration,
} from './agentExecutor.iterationCreditGate';
import { recordKeySpendSafely } from '@bike4mind/services/billing/keyMonthlySpendCap';
import { keySpendMeterDb } from '@bike4mind/server-utils/billing/keySpendMeter';
import { capAgentRoundOutput, capsRoundOutput, outOfCreditsOutcome } from './agentExecutor.roundOutputCap';
import { buildAgentVideoToolConfig, getAgentVideoToolConfigDeps } from './agentExecutor.videoToolConfig';
import { buildAgentMusicToolConfig, getAgentMusicToolConfigDeps } from './agentExecutor.musicToolConfig';
import { buildAgentAudioToolJobs, getAgentAudioToolJobsDeps } from './agentExecutor.audioToolConfig';
import { buildAgentImageToolConfig, getAgentImageToolConfigDeps } from './agentExecutor.imageToolConfig';
import {
  buildAgentProductionToolConfig,
  getAgentProductionToolConfigDeps,
  productionToolsOpen,
} from './agentExecutor.productionToolConfig';
import { buildAgentRecentImagesNote, withRecentImagesNote } from './agentExecutor.recentImagesNote';
import {
  directedFinalCheck,
  loadDirectorBriefing,
  withDirectedSessionTools,
  withDirectedSystemContext,
} from './agentExecutor.directedSession';
import { resolveImageJobFiles } from '@bike4mind/server-utils/generations/resolveImageJobFiles';
import { publishRunGenerationJobs } from './agentExecutor.generationJobs';
import { resolveMediaRoot } from './agentExecutor.mediaRoot';
import {
  resolveTopLevelProfile,
  pickEffectiveMaxIterations,
  resolveInvocationEnabledTools,
  hasApprover,
  mcpSessionDisabledTools,
  type ResolvedOrchestrationProfile,
} from './agentExecutor.orchestrationProfile';
import { executorAgentExtensions } from './agentExecutor.agentExtensions';
// Wire schemas live in their own side-effect-free module so unit tests can
// import them without dragging this file's Mongo/AWS/ReActAgent deps and the
// `registerLambdaErrorHandlers()` call into the test sandbox. See
// `agentExecutor.schemas.ts` for the schema docstrings.
import {
  StartExecutionSchema,
  ContinuationSchema,
  TaggedQueueMessageSchema,
  type StartExecutionPayload,
  type SubagentDispatchPayload,
} from './agentExecutor.schemas';
import { enforceCheckpointDepth } from './agentExecutor.checkpointDepth';
import { createInflightStepPersister } from './agentExecutor.inflightSteps';
import { MARK_FAILED_MIN_REMAINING_MS, markFailedWithRetry } from './agentExecutor.failureCleanup';
import { runIterationWithDeadlineGuard } from './agentExecutor.iterationDeadline';
import { Config } from '@bike4mind/server-utils/utils/config';
import { isGoneError } from '@bike4mind/server-utils/websocket/goneError';
import { createModelAdmission } from '@bike4mind/server-utils/billing/meterPlatformCompletion';
import { admitAgentDefinitions } from './agentExecutor.modelAdmission';
import {
  executedModelFields,
  recordShadowTokenUsage,
  reserveShadowTokenBudget,
  resolveShadowRouting,
} from '@bike4mind/services/llm/shadowTier';
import { applyOrgToolPolicy } from '@bike4mind/services/llm/orgToolPolicy';
import { PRODUCTION_TOOL_NAMES } from '@bike4mind/services/llm/tools';
import { Resource } from 'sst';
import { getFilesStorage, getGeneratedImageStorage } from '@bike4mind/server-utils/utils/storage/index';
import { emitMetric } from '@bike4mind/server-utils/utils/cloudwatch';
import { signingKey } from '@bike4mind/server-utils/security/signingKeys';
import { createSpendFreezeDenialReader, type SpendFreezeDenialDeps } from './agentExecutor.spendFreeze';
import { persistRunAsQuest } from '@bike4mind/server-utils/utils/persistRunAsQuest';
import { publishRunPendingAction } from './agentExecutor.pendingAction';
import { createAgentBriefTriggerDeps, withAgentBriefTrigger } from './agentExecutor.briefTrigger';
import {
  createAgentPushDeps,
  withAgentTerminalPush,
  publishAgentTerminalPush,
  endAgentLiveActivity,
  type AgentPushSender,
} from './agentExecutor.push';
import { publishPushNotification, sessionDeepLink } from '@bike4mind/server-utils/utils/pushNotifications';
import { createAgentToolEchoMarker, persistedExecutionSteps } from '@bike4mind/server-utils/utils/markAgentToolEchoes';
import { isHeadlessConnection } from '@bike4mind/server-utils/utils/headlessConnection';
import { extractFinalAnswer } from '@bike4mind/server-utils/utils/extractFinalAnswer';
import { resolveAndPublishMementoCompletion } from '@bike4mind/server-utils/utils/publishMementoCompletion';
import { resolveAndBuildMementosPreamble } from '@workers/utils/getFirstIterationMementosPreamble';
import { resolveExecutionMementoGates } from '@bike4mind/server-utils/utils/resolveExecutionMementoGates';
import { getFirstIterationSkillsPreamble } from '@workers/utils/getFirstIterationSkillsPreamble';
import { getMcpClientAdapter } from '@bike4mind/server-utils/utils/getMcpClientAdapter';
import { functionAndConnectorToolHost } from '@bike4mind/server-utils/callableFunctions/functionToolHost';
import { loadAgentMcpTools, withAutoApprovedCustomTools, type AgentMcpTools } from '@workers/utils/loadAgentMcpTools';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { ApiGatewayManagementApiClient, PostToConnectionCommand } from '@aws-sdk/client-apigatewaymanagementapi';
import type { Context, SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { registerOrgAlertObserver } from '@bike4mind/server-utils/organizations/registerOrgAlertObserver';

// Credits debited here can cross an org's alert thresholds; this entry does not load queueHandlers/utils.
registerOrgAlertObserver();

registerLambdaErrorHandlers();

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MAX_LAMBDA_HANDOFFS = 5;
const TIMEOUT_BUFFER_MS = 120_000; // 2-minute buffer before Lambda timeout

// Runtime defaults applied when an IAgent record lacks orchestration fields.
// Legacy IAgent records from before the unification have no
// `maxIterations` / `defaultThoroughness` - the executor still has to run
// them as subagents, so we fall back to reasonable values here rather than
// requiring a data migration.
const DEFAULT_MAX_ITERATIONS = { quick: 5, medium: 15, very_thorough: 30 } as const;
const DEFAULT_THOROUGHNESS = 'medium' as const;

/**
 * Cap for `awaiting_subagent -> continuing` self-dispatch cycles. Independent of
 * `MAX_LAMBDA_HANDOFFS` so subagent-induced handoffs don't consume the
 * runaway-iteration budget, but still bounded so a stuck dispatched child
 * can't burn through an unlimited chain of parent Lambdas. Sized generously
 * (10 handoffs x 15 min = up to ~2.5h of parent wall-clock waiting on a
 * pathologically slow child) since the legitimate case is rare.
 */
const MAX_SUBAGENT_HANDOFFS = 10;

/**
 * Number of prior quests (≈2x messages) to seed a new agent run with as conversation history, so
 * short follow-ups ("yes", "go ahead") resolve against earlier turns instead of starting amnesiac.
 * Bounded for the context window: seeded history is preserved across iterations (not trimmed), and
 * large sessions are further bounded by the context-summary boundary inside the loader. Tunable.
 */
const AGENT_HISTORY_QUEST_COUNT = 20;

// MAX_CHECKPOINT_DEPTH and CHECKPOINT_DEPTH_WARNING imported from agentExecutor.checkpointDepth
// (kept in a side-effect-free module so the thresholds can be unit-tested).

/**
 * Confidence-gate threshold for the web agent execution flow.
 * An iteration whose every non-failed tool call scores below this counts toward a
 * pause for human review (see `evaluateConfidenceGate`).
 * Shared default across autonomous agent flows - the value below
 * which a run is considered "not autonomous-safe". A persisted gate stalls
 * the execution in `paused` until the client responds via `gate_response`,
 * or until the stale-active sweep reaps it (`cleanupStaleActive` includes
 * `paused`).
 */
// Single source for the gate defaults: the schema defaults in common.
const CONFIDENCE_GATE_FALLBACK = OrchestrationDefaultsSchema.parse({});

// `persistRunAsQuest` lives in `@bike4mind/server-utils/utils/persistRunAsQuest` so the
// WebSocket `gate_response: stop` handler can share the same chat-history
// write contract - both code paths produce identical Quest docs.

/**
 * The run owner's followed lakes for ToolContext.followedLakeIds; undefined while EnableLakeFollow is
 * off or when the run's public lake scope is `all` (executionPublicLakeScope).
 */
export function resolveRunFollowedLakeIds(
  run: Parameters<typeof executionPublicLakeScope>[0] & { userId: string },
  logger: Logger
): Promise<string[] | undefined> {
  if (executionPublicLakeScope(run) === 'all') return Promise.resolve(undefined);
  return dataLakeService.resolveFollowedLakeIds(
    { adminSettings: adminSettingsRepository, lakeFollows: lakeFollowRepository },
    run.userId,
    logger
  );
}

/**
 * Convert a stored unified `IAgent` to the runtime `ServerAgentDefinition`
 * shape consumed by `ServerAgentStore` and `ServerSubagentOrchestrator`.
 *
 * Only IAgents with a non-empty `systemPrompt` are usable as subagents - chat
 * personas without a prompt are rejected upstream by `pickRunnableAgents()`.
 * Orchestration fields fall back to runtime defaults when absent so legacy
 * IAgent records (created before orchestration fields were unified) still run.
 */
function toServerAgentDefinition(agent: IAgent): ServerAgentDefinition {
  return {
    name: agent.name,
    description: agent.description,
    model: agent.preferredModel ?? '',
    systemPrompt: agent.systemPrompt ?? '',
    allowedTools: agent.allowedTools,
    deniedTools: agent.deniedTools,
    maxIterations: agent.maxIterations ?? DEFAULT_MAX_ITERATIONS,
    defaultThoroughness: agent.defaultThoroughness ?? DEFAULT_THOROUGHNESS,
    defaultVariables: agent.defaultVariables,
    exclusiveMcpServers: agent.exclusiveMcpServers,
    fallbackModels: agent.fallbackModels,
  };
}

/**
 * Filter to IAgents that have enough configuration to run as a subagent.
 * Requires `systemPrompt` AND `preferredModel` - chat-only personas (no
 * prompt) and agents without a model selection are not runnable as
 * subagents and would otherwise blow up `getLlmByModel` at execution time.
 */
function pickRunnableAgents(agents: IAgent[]): IAgent[] {
  return agents.filter(a => Boolean(a.systemPrompt) && Boolean(a.preferredModel));
}

// ---------------------------------------------------------------------------
// Cached resources (warm Lambda reuse)
// ---------------------------------------------------------------------------

let cachedDbConnection: typeof mongoose.connection | null = null;
const sqsClient = new SQSClient({});

// ---------------------------------------------------------------------------
// WebSocket streaming helpers
// ---------------------------------------------------------------------------

/** Viewer list cache lifetime (ms). Only these high-rate actions use the cache; every other frame
 * (steps, status changes) re-reads the list so a new viewer never misses one. */
const VIEWER_CACHE_MS = 2_000;
const VIEWER_CACHED_ACTIONS = new Set(['agent_text_delta', 'subagent_text_delta', 'progress', 'subagent_progress']);
/** An empty viewer read (most runs) is reused this long (ms) for every frame except VIEWER_FRESH_ACTIONS. A step a new
 * viewer misses meanwhile is repaired by the client's gap re-subscribe (useAgentExecution, `gapResubscribes`). */
const VIEWER_EMPTY_CACHE_MS = 5_000;
const VIEWER_FRESH_ACTIONS = new Set([
  'completed',
  'failed',
  'confidence_gate',
  'low_confidence_completion',
  'permission_request',
]);
/** Frames only the run's owner can act on: sent to the owner's own viewer connections, never to other viewers,
 * matching the subscribe snapshot (apps/client/server/websocket/agentExecute.ts, `withPermission`). */
const OWNER_ONLY_ACTIONS = new Set(['permission_request']);

/**
 * Exported for `agentExecutor.headless.test.ts` and `agentExecutor.viewers.test.ts`: the
 * headless short-circuit below is the only thing standing between a REST-started run and
 * a failed `PostToConnection` on every single step - which this sender swallows, so the
 * failure would be invisible.
 *
 * With `viewerExecutionId`, every frame is also sent to that execution's
 * `viewerConnectionIds` (the WS `subscribe` command in `apps/client/server/websocket/agentExecute.ts`),
 * even on a headless run. Viewers never change `connectionId` or `hasApprover`.
 * A desktop loop run's frames reach viewers through relayToViewers (packages/server-utils/src/utils/relayToViewers.ts)
 * instead: keep the frame shapes in sync.
 */
export function createWsSender(connectionId: string, logger: Logger, viewerExecutionId?: string) {
  // A REST-dispatched run has no WebSocket peer. Sending to the sentinel id would fail
  // on every single step - and this sender swallows send errors, so those failures
  // would be invisible noise rather than a signal. Short-circuit instead, with one log
  // line so "no events streamed" stays distinguishable from "events were sent and
  // dropped". See `headlessConnection.ts` for why a later reconnect does not promote
  // a headless run to a streaming one.
  const headless = isHeadlessConnection(connectionId);
  if (headless) {
    logger.info('[WS] Headless execution: streaming to viewers only; poll GET /api/v1/agent-executions/{id}');
    if (!viewerExecutionId) {
      // Same signature as the real sender, so a call site that starts passing a new
      // argument cannot silently type-check against a narrower no-op.
      return async (_action: string, _payload: Record<string, unknown> = {}) => {};
    }
  }

  const wsEndpoint = Resource.websocket.managementEndpoint;
  const client = new ApiGatewayManagementApiClient({ endpoint: wsEndpoint });

  const viewers: { ids: string[]; at: number; refresh?: Promise<void> } = { ids: [], at: 0 };
  const post = async (target: string, action: string, data: Buffer) => {
    try {
      await client.send(new PostToConnectionCommand({ ConnectionId: target, Data: data }));
    } catch (err) {
      if (viewerExecutionId && target !== connectionId && isGoneError(err)) {
        viewers.ids = viewers.ids.filter(id => id !== target);
        agentExecutionRepository.removeViewer(viewerExecutionId, target).catch(() => {});
        return;
      }
      // Connection may be stale - log but don't fail the execution
      logger.warn(`[WS] Failed to send ${action} to ${target}:`, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const viewerTargets = async (action: string): Promise<string[]> => {
    if (!viewerExecutionId) return [];
    const age = Date.now() - viewers.at;
    const cached = VIEWER_CACHED_ACTIONS.has(action)
      ? age <= VIEWER_CACHE_MS
      : viewers.ids.length === 0 && age <= VIEWER_EMPTY_CACHE_MS && !VIEWER_FRESH_ACTIONS.has(action);
    if (!cached) {
      // Single-flight: frames emitted in the same tick share one read and keep their emit order.
      // A step joining a read already in flight can miss a viewer added meanwhile; the client's
      // gap re-subscribe repairs that.
      viewers.refresh ??= agentExecutionRepository
        .findViewerConnectionIds(viewerExecutionId)
        .then(
          ids => {
            viewers.ids = ids;
          },
          err => {
            logger.warn('[WS] Failed to read viewers; keeping the last list', {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        )
        .finally(() => {
          viewers.at = Date.now();
          viewers.refresh = undefined;
        });
      // A headless run's quiet-period refresh runs behind the frame: nobody is waiting on its ordering.
      const backgroundRefresh =
        headless && viewers.at > 0 && viewers.ids.length === 0 && !VIEWER_FRESH_ACTIONS.has(action);
      if (!backgroundRefresh) await viewers.refresh;
    }
    // A tab viewing its own chat run already gets the frame as the owner connection.
    return viewers.ids.filter(id => id !== connectionId);
  };

  let ownerUserId: Promise<string | undefined> | undefined;
  /** The viewer connections opened by the run's owner; none when that cannot be read. */
  const ownerViewers = async (targets: string[]): Promise<string[]> => {
    if (targets.length === 0) return [];
    try {
      ownerUserId ??= agentExecutionRepository.findById(viewerExecutionId!).then(execution => execution?.userId);
      const userId = await ownerUserId;
      if (!userId) return [];
      const rows = await Connection.find({ connectionId: { $in: targets }, userId }, { connectionId: 1 }).lean();
      return rows.map(row => row.connectionId);
    } catch (err) {
      ownerUserId = undefined;
      logger.warn('[WS] Failed to read the owner viewers; sending owner-only frame to no viewer', {
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  };

  return async (action: string, payload: Record<string, unknown> = {}) => {
    const data = Buffer.from(JSON.stringify({ action, ...payload }));
    // The owner's send starts before the viewer read, so its frames keep today's timing and order.
    const ownerSend = headless ? undefined : post(connectionId, action, data);
    const viewing = await viewerTargets(action);
    const targets = OWNER_ONLY_ACTIONS.has(action) ? await ownerViewers(viewing) : viewing;
    await Promise.all([ownerSend, ...targets.map(target => post(target, action, data))]);
  };
}

// ---------------------------------------------------------------------------
// Constants shared across in-process and dispatched paths
// ---------------------------------------------------------------------------

/**
 * API Gateway WebSocket frames have a 128KB hard limit. Tool observations
 * (web search, file reads) can blow past that, and `createWsSender` swallows
 * send errors so oversized frames silently drop. Truncate at the same 2KB
 * ceiling `summarizeResult()` uses to keep behaviour predictable.
 */
const MAX_STEP_CONTENT = 2_000;

/** Polling cadence for dispatched-child status. Start fast, back off exponentially. */
const POLL_INITIAL_MS = 2_000;
const POLL_MAX_MS = 30_000;

/**
 * How often `processSubagentDispatch` checks whether the parent has aborted
 * the dispatched child. Short relative to thoroughness budgets so cascade-abort
 * has a bounded latency. Setting too low is wasteful (DB reads); too high
 * widens the window where an aborted child keeps running.
 */
export const SUBAGENT_ABORT_POLL_MS = 5_000;

// ---------------------------------------------------------------------------
// Subagent handoff helpers
// ---------------------------------------------------------------------------

/**
 * Every failure write in this handler goes through here: a socket-level retry within the Lambda
 * budget, and a status guard so a late write cannot overwrite a finished run or its original error.
 * Resolves to whether the write landed (false when the run was already terminal).
 */
async function failExecution(
  logger: Logger,
  executionId: string,
  error: Parameters<typeof agentExecutionRepository.markFailedIfActive>[1],
  context?: Context
): Promise<boolean> {
  const written = await markFailedWithRetry(
    () => agentExecutionRepository.markFailedIfActive(executionId, error),
    logger,
    {
      getRemainingMs: context ? () => context.getRemainingTimeInMillis() : undefined,
    }
  );
  if (!written) logger.info('[Fail] Execution already terminal, failure write skipped', { executionId });
  return written;
}

/** What a run has spent against its `creditCap`: its own credits plus those of its background subagents. */
async function readRunSpend(executionId: string): Promise<number> {
  const [own, background] = await Promise.all([
    agentExecutionRepository.findCreditsUsed(executionId),
    agentExecutionRepository.sumBackgroundChildCredits(executionId),
  ]);
  return cappedRunSpend(own?.totalCreditsUsed ?? 0, background);
}

/**
 * Stops the background subagents of a run its credit cap just stopped. They are only ever pending or running, and
 * both poll the flag. The user-abort cascade is apps/client/server/utils/abortAgentExecution.ts.
 */
async function abortBackgroundChildrenOf(executionId: string, logger: Logger): Promise<void> {
  try {
    const children = await agentExecutionRepository.findBackgroundChildrenOf(executionId);
    await Promise.all(children.map(child => agentExecutionRepository.setAbortFlag(child.id)));
  } catch (err) {
    logger.error('[Credits] Failed to stop background subagents of a capped run', { executionId, err });
  }
}

/**
 * Poll a child execution until it reaches a terminal state, then inject its result
 * into the parent agent's message history. If the parent's NEW Lambda also runs out
 * of time while the child is still running, the parent persists `awaiting_subagent`
 * again and self-dispatches - bounded by the soft `subagentHandoffCount` so a
 * never-finishing child can't burn through the parent's whole lifecycle silently.
 *
 * Returns `true` when the child result was successfully injected and the iteration
 * loop should proceed. Returns `false` when the helper has already terminated the
 * execution (self-dispatch, child failed unrecoverably) and the caller should exit.
 */
async function resumeAfterSubagentHandoff(args: {
  executionId: string;
  connectionId: string;
  waitingOnChild: {
    childExecutionId: string;
    agentName: string;
    toolUse: { id: string; name: string; arguments: string };
    dispatchedAt: Date;
  };
  agent: ReActAgent;
  sendWs: (action: string, payload?: Record<string, unknown>) => Promise<void>;
  context: Context;
  logger: Logger;
  checkpointDepth: number;
}): Promise<boolean> {
  const { executionId, connectionId, waitingOnChild, agent, sendWs, context, logger, checkpointDepth } = args;
  let delay = POLL_INITIAL_MS;

  await sendWs('progress', {
    executionId,
    status: `Resuming after subagent handoff (${waitingOnChild.agentName})…`,
  });

  while (true) {
    // Parent abort while waiting - cascade to child and fail.
    const aborted = await agentExecutionRepository.checkAbortFlag(executionId);
    if (aborted) {
      const child = await agentExecutionRepository.getPollableStatus(waitingOnChild.childExecutionId).catch(() => null);
      await abortChildExecution(waitingOnChild.childExecutionId, child?.status ?? 'running', logger);
      await agentExecutionRepository.markAborted(executionId);
      await sendWs('failed', { executionId, reason: 'aborted' });
      return false;
    }

    // Self-dispatch again if parent is about to run out of time.
    if (context.getRemainingTimeInMillis() < PARENT_DEADLINE_BUFFER_MS) {
      await agentExecutionRepository.updateStatus(executionId, 'awaiting_subagent');
      await sqsClient.send(
        new SendMessageCommand({
          QueueUrl: Resource.agentContinuationQueue.url,
          MessageBody: JSON.stringify({
            kind: 'continuation',
            executionId,
            connectionId,
            checkpointDepth: checkpointDepth + 1,
          }),
        })
      );
      await sendWs('resumed', { executionId, reason: 'subagent_handoff' });
      logger.info('[Handoff] Parent ran out of time during resume; re-handing off', {
        childExecutionId: waitingOnChild.childExecutionId,
      });
      return false;
    }

    // Lean projection - `result.answer` is what we inject; `checkpoint`,
    // `steps[]`, and `iterationBilling[]` aren't needed here and can be large.
    const child = await agentExecutionRepository.getPollableStatus(waitingOnChild.childExecutionId);
    if (!child) {
      await failExecution(
        logger,
        executionId,
        {
          message: `Subagent execution ${waitingOnChild.childExecutionId} disappeared while parent was waiting`,
        },
        context
      );
      await sendWs('failed', { executionId, reason: 'subagent_missing' });
      return false;
    }

    if (child.status === 'completed' || child.status === 'failed' || child.status === 'aborted') {
      const result = (child.result as { answer?: string } | undefined)?.answer;
      // Don't inject raw error messages into the LLM's context: they can carry
      // DB connection strings, internal paths, or stack fragments that the LLM
      // might surface in its final answer. The terminal status alone is enough
      // signal for the parent agent to course-correct. The full error is still
      // available on the child doc for server-side debugging.
      const observation =
        child.status === 'completed'
          ? (result ?? `Subagent "${waitingOnChild.agentName}" completed with no answer.`)
          : child.status === 'aborted'
            ? `Subagent "${waitingOnChild.agentName}" was aborted.`
            : `Subagent "${waitingOnChild.agentName}" failed. Consider an alternative approach or escalating.`;

      try {
        agent.replaceLastToolResultObservation(waitingOnChild.toolUse.id, observation);
      } catch (err) {
        // The backend may not support replaceLastToolResultObservation, or the
        // placeholder block may have been pruned. Fail loud so we don't silently
        // resume with stale tool history.
        const errMsg = err instanceof Error ? err.message : String(err);
        logger.error('[Handoff] replaceLastToolResultObservation failed', { error: errMsg });
        await failExecution(
          logger,
          executionId,
          {
            message: `Resume after subagent handoff failed: ${errMsg}`,
          },
          context
        );
        await sendWs('failed', { executionId, reason: 'subagent_resume_error' });
        return false;
      }

      // Conditional on the parent NOT being aborted - see clearWaitingOnChild
      // docstring for the race scenario. If a late abort landed while we were
      // polling, this returns false and we bail out cleanly.
      const cleared = await agentExecutionRepository.clearWaitingOnChild(executionId);
      if (!cleared) {
        logger.info('[Handoff] Parent was aborted during resume — bailing out');
        await sendWs('failed', { executionId, reason: 'aborted' });
        return false;
      }
      logger.info('[Handoff] Child terminal — injected observation and resuming iteration', {
        childExecutionId: waitingOnChild.childExecutionId,
        childStatus: child.status,
      });
      return true;
    }

    await new Promise(resolve => setTimeout(resolve, delay));
    delay = Math.min(delay * 2, POLL_MAX_MS);
  }
}

// ---------------------------------------------------------------------------
// Payload detection
// ---------------------------------------------------------------------------

function isStartPayload(event: Record<string, unknown>): boolean {
  return 'query' in event && 'sessionId' in event && 'model' in event;
}

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------

/**
 * Merges the tools a loop run called but did not have, or that threw, into its execution for the loop stats.
 * Taken per iteration, so a continuation (a new agent) adds to the same lists. Never fails the run.
 */
async function persistLoopToolFailures(executionId: string, agent: ReActAgent, logger: Logger): Promise<void> {
  const failures = agent.takeToolFailures();
  if (failures.unavailable.length === 0 && failures.errored.length === 0) return;
  await agentExecutionRepository
    .addLoopToolFailures(executionId, failures)
    .catch(error => logger.warn('[Loops] Could not record the run tool failures', { executionId, error }));
}

export const handler = async (event: Record<string, unknown> | SQSEvent, context: Context) => {
  const logger = new Logger({ metadata: { handler: 'agentExecutor' } });

  // Connect to MongoDB (reuse warm connection)
  if (!cachedDbConnection || mongoose.connection.readyState !== 1) {
    await connectDB(Config.MONGODB_URI.replace('%STAGE%', Config.STAGE), logger);
    cachedDbConnection = mongoose.connection;
  }

  // Determine invocation type: SQS (continuation), direct start, or direct continuation
  const isSqsEvent = 'Records' in event && Array.isArray(event.Records);

  let executionId: string;
  let connectionId: string;
  let isNewExecution: boolean;
  let resumedByUser = false;
  let startPayload: StartExecutionPayload | undefined;

  if (isSqsEvent) {
    // Process all SQS records, not just the first. The queue is subscribed with
    // batch.partialResponses: true, so a per-record failure is reported via
    // batchItemFailures instead of swallowed, letting SQS retry/DLQ just that record.
    const sqsEvent = event as SQSEvent;
    const batchItemFailures: SQSBatchResponse['batchItemFailures'] = [];
    for (const record of sqsEvent.Records) {
      // Per-record try/catch so a poison message (malformed JSON, schema
      // mismatch) doesn't take down the rest of the batch. SQS's own DLQ
      // mechanism takes over after `maxReceiveCount` retries (currently 3).
      try {
        const body = JSON.parse(record.body);
        // Route by discriminator when present (subagent_dispatch vs continuation),
        // with a legacy fallback for in-flight messages that pre-date the
        // discriminator.
        // TODO: drop the legacy fallback ~14 days after this ships (queue
        // messages age out at the 16-min visibility timeout; no in-flight
        // message lasts more than a few days even under DLQ retries).
        if (typeof body === 'object' && body !== null && 'kind' in body) {
          const tagged = TaggedQueueMessageSchema.parse(body);
          if (tagged.kind === 'subagent_dispatch' || tagged.kind === 'dag_node_dispatch') {
            // DAG nodes are mechanically identical to subagent dispatches -
            // they're stored as child docs with `subagentConfig` set. The
            // routing distinction only matters for the completion hook, which
            // `processSubagentDispatch` fires post-markComplete by checking
            // whether the child has a `dagNodeId`.
            await processSubagentDispatch(
              tagged.childExecutionId,
              tagged.connectionId,
              context,
              logger,
              'depth' in tagged ? tagged.depth : undefined
            );
          } else {
            await processExecution(
              tagged.executionId,
              tagged.connectionId,
              false,
              undefined,
              context,
              logger,
              tagged.checkpointDepth ?? 0
            );
          }
        } else {
          const continuation = ContinuationSchema.parse(body);
          await processExecution(
            continuation.executionId,
            continuation.connectionId,
            false,
            undefined,
            context,
            logger,
            continuation.checkpointDepth ?? 0
          );
        }
      } catch (recordErr) {
        logger.error('[SQS] Failed to process record — continuing batch', {
          messageId: record.messageId,
          error: recordErr instanceof Error ? recordErr.message : String(recordErr),
        });
        // Report this record as failed so SQS retries/DLQs it; keep processing the
        // rest. The continuation is CAS-guarded (processExecution claims the
        // execution before mutating it), so a retry-driven redelivery is safe.
        batchItemFailures.push({ itemIdentifier: record.messageId });
      }
    }
    return { batchItemFailures };
  } else if (isStartPayload(event as Record<string, unknown>)) {
    // Distinguish start vs continuation by payload shape
    startPayload = StartExecutionSchema.parse(event);
    executionId = startPayload.executionId;
    connectionId = startPayload.connectionId;
    isNewExecution = true;
  } else {
    // Continuation payload (from permission response re-invoke)
    const continuation = ContinuationSchema.parse(event);
    executionId = continuation.executionId;
    connectionId = continuation.connectionId;
    isNewExecution = false;
    resumedByUser = continuation.resumedBy === 'user';
  }

  await processExecution(executionId, connectionId, isNewExecution, startPayload, context, logger, 0, resumedByUser);
};

// ---------------------------------------------------------------------------
// Core execution logic
// ---------------------------------------------------------------------------

/**
 * Load the user's enabled MCP servers' tools, degrading to none on failure.
 * Shared by the top-level and re-dispatch handlers (each runs in its own Lambda
 * invocation). agent_executor never touched mcpServerRepository before this
 * wiring, so a transient DB error here must not take down runs that use no MCP
 * tools (mirrors the userAgents/orgAgents fallbacks in each caller).
 */
async function loadMcpToolsSafe(userId: string, logger: Logger): Promise<AgentMcpTools> {
  const enableMCPServer = (await adminSettingsRepository.getSettingsValue('EnableMCPServer')) ?? false;
  try {
    return await loadAgentMcpTools(
      {
        mcpServers: mcpServerRepository,
        getMcpClient: getMcpClientAdapter,
        customMcp: functionAndConnectorToolHost('agent'),
        logger,
      },
      { userId, enableMCPServer }
    );
  } catch (err) {
    logger.warn('[AgentExecutor][MCP] Failed to load MCP tools; continuing without MCP overlay', {
      userId,
      error: err instanceof Error ? err.message : String(err),
    });
    return {
      mcpToolsByServer: {},
      serverAgentConfig: {},
      autoApprovedCustomToolNames: [],
      approvalRequiredCustomToolNames: [],
      customToolNames: [],
    };
  }
}

/**
 * The session as this run sees it: a run started with `disableUserIntegrations` (an MCP-key run, see
 * startAgentExecution) is isolated even in a notebook that is not, so every session-keyed guard below holds.
 */
function withRunIsolation<TSession extends { disableUserIntegrations?: boolean | null }>(
  session: TSession,
  execution: { disableUserIntegrations?: boolean | null }
): TSession {
  return execution.disableUserIntegrations ? { ...session, disableUserIntegrations: true } : session;
}

/**
 * `loadMcpToolsSafe` gated on the session's integration-isolation contract.
 *
 * A session with `disableUserIntegrations` promises "no user MCP servers, no agent delegation";
 * the chat path keeps it by emptying `mcpServers`. EVERY agent-path entry point that loads MCP
 * tools must go through here, not `loadMcpToolsSafe` directly - the top level and the subagent
 * re-dispatch each run in their own Lambda and load independently, so a guard on only one of them
 * lets an isolated session regain every personal MCP server through the other.
 *
 * Skipping beats emptying afterwards: it also drops the settings read and the server round-trip.
 * The returned shape matches the failure path above, so downstream consumers are unchanged.
 */
async function loadMcpToolsForSession(
  session: { disableUserIntegrations?: boolean | null },
  userId: string,
  logger: Logger
): Promise<AgentMcpTools> {
  if (session.disableUserIntegrations) {
    logger.info('[AgentExecutor][MCP] Session suppresses user integrations - skipping MCP tool load', { userId });
    return {
      mcpToolsByServer: {},
      serverAgentConfig: {},
      autoApprovedCustomToolNames: [],
      approvalRequiredCustomToolNames: [],
      customToolNames: [],
    };
  }
  return loadMcpToolsSafe(userId, logger);
}

/**
 * Builds a `checkMemberCreditCap` hook that re-fetches the organization fresh on
 * every call rather than closing over the snapshot fetched once at the top of the
 * calling invocation - reusing that snapshot would make the hook unconditionally
 * false wherever an identical entry-gate check already refused whenever it would
 * have been true. What the fresh read actually buys differs by caller:
 * - The top-level execution's own iteration loop deducts to the org wallet per
 *   iteration (see `deductCreditsWithOrgSupport`), so here the re-fetch catches a
 *   member who crosses the cap mid-invocation, before ever reaching a delegate/
 *   coordinate call.
 * - A dispatched subagent deducts its spend only once its run ends
 *   (`chargeSubagentTokens`), so here the re-fetch cannot see this subagent's own
 *   in-flight spend; it picks up billing from the parent, finished delegations, or a
 *   concurrent execution for the same member since the entry-gate snapshot.
 * Extracted as a standalone function so this behavior is directly unit testable
 * without spinning up either handler.
 */
export function buildInProcessCreditCapCheck(
  organizations: Pick<typeof organizationRepository, 'findById'>,
  organizationId: string | undefined,
  userId: string
): () => Promise<boolean> {
  return async () => {
    if (!organizationId) return false;
    const freshOrg = await organizations.findById(organizationId);
    return Boolean(freshOrg && creditService.isMemberAtOrOverCap(freshOrg, userId));
  };
}

/** Strips the built-in tools the run's organization does not allow, after MCP tools are merged in. */
function withOrgToolPolicy<T extends { toolSchema: { name: string } }>(
  tools: T[],
  organization: { modelPolicy?: unknown } | null | undefined,
  logger: Pick<Logger, 'info'>
): T[] {
  const { tools: kept, stripped } = applyOrgToolPolicy(
    tools,
    readOrgModelPolicy(organization?.modelPolicy),
    premiumLlmToolNames
  );
  if (stripped.length > 0) {
    logger.info('[OrgToolPolicy] stripped tools the organization does not allow', { tools: stripped });
  }
  return kept;
}

/**
 * Live balance of whoever pays for a run, re-read per call so a gate never decides on a
 * snapshot. Shared by the iteration gate and in-process subagent admission.
 */
async function readPayerBalance(payer: { organizationId?: string | null; userId: string }): Promise<number> {
  return loadPayerBalance(payer, { organizations: organizationRepository, users: userRepository });
}

/** A fresh read of the run's user, so the per-iteration account gate never decides on the invocation's snapshot. */
async function readUserAccessDenial(userId: string): Promise<string | null> {
  const user = await userRepository.findById(userId);
  return user ? aiAccessDeniedMessage(user) : 'User not found';
}

/** Meters one iteration's credits against an active limit hold; the refusal message when the hold stops it. */
async function readInterventionSpendRefusal(userId: string, credits: number): Promise<string | null> {
  try {
    await creditService.assertInterventionSpendAllowed(
      { userId, credits },
      { users: userRepository, window: cacheRepository }
    );
    return null;
  } catch (error) {
    if (error instanceof ForbiddenError || error instanceof UnprocessableEntityError) return error.message;
    throw error;
  }
}

const spendFreezeReadDeps: SpendFreezeDenialDeps = {
  spendFreezes: spendFreezeRepository,
  keySpend: keySpendMeterDb,
};

/**
 * Flat token allowance set aside for instructions before the attachment share is computed.
 * Matches SYSTEM_PROMPT_RESERVE in ChatCompletionProcess so an agent turn and a chat turn size the
 * same attachment against the same window.
 */
const AGENT_SYSTEM_PROMPT_RESERVE = 4000;

/**
 * Every file attached to a run: message files, session files and session knowledge. Shared by
 * attachment materialization and the tool deps' attachedFileIds so the two cannot drift; mirrors
 * ChatCompletionProcess's attachedFileIds union for a chat turn.
 */
export function attachedFileIdsForRun(
  execution: { messageFileIds?: string[]; sessionFabFileIds?: string[] } | undefined,
  sessionKnowledgeIds: string[] | undefined
): string[] {
  return Array.from(
    new Set([
      ...(execution?.messageFileIds ?? []),
      ...(execution?.sessionFabFileIds ?? []),
      ...(sessionKnowledgeIds ?? []),
    ])
  );
}

/**
 * Resolve this run's attachment ids and extract their content, using the SAME extractor the chat
 * path uses so an agent turn gets the raw-content fallback, cosine excerpting, truncation notices
 * and image blocks that a chat turn gets.
 *
 * Never throws. Extraction is an enhancement over the metadata preamble - a failure here has to
 * leave the run behaving exactly as it did before, not kill the turn.
 *
 * Exported so the run-time wiring (which session id the stale-reference scrub is scoped to, and the
 * trim it reports back) is testable without driving the whole Lambda handler.
 */
export async function materializeAttachmentsForRun(args: {
  execution: {
    userId: string;
    sessionId?: string;
    query: string;
    messageFileIds?: string[];
    sessionFabFileIds?: string[];
    maxTokens?: number;
  };
  sessionKnowledgeIds: string[];
  scope: Record<string, unknown>;
  lakeAccess: AttachmentLakeAccess;
  modelInfo?: ModelInfo;
  apiKeyTable: EmbeddingKeyTable;
  logger: Logger;
  /** Told which pinned ids the stale-reference scrub detached, so the caller can trim its copy. */
  onKnowledgeIdsScrubbed?: (removed: string[]) => void;
}) {
  const { execution, sessionKnowledgeIds, scope, lakeAccess, modelInfo, apiKeyTable, logger } = args;

  const requestedIds = attachedFileIdsForRun(execution, sessionKnowledgeIds);
  if (requestedIds.length === 0) return undefined;

  // A model we cannot size gives no honest budget, and guessing one would inline against a window
  // that may not exist. Fall through to the metadata preamble instead.
  if (!modelInfo) {
    logger.warn('[AttachmentContent] No resolved modelInfo; skipping content materialization', {
      requested: requestedIds.length,
    });
    // Report-only: the turn still owes a record that these ids were asked for and none arrived,
    // or the quest is indistinguishable from one with no attachments at all.
    return unmaterializedAttachments(requestedIds);
  }

  try {
    const storage = getFilesStorage();
    const { files, missingIds } = await fetchAndConvertFabFiles(
      requestedIds,
      { scope, lakeAccess },
      { db: { fabfiles: fabFileRepository, caches: cacheRepository }, storage, logger }
    );

    // Routed through the same credential-table seam as the chat, ingest and search paths rather
    // than hand-spreading one provider's credential: the spread this replaced built an
    // OpenAI-shaped factory around an undefined key on a stage holding no OpenAI credential, and
    // only worked at all because an empty config also happens to fall through to Titan in
    // getDefaultEmbeddingModel. Getting this wrong is quiet rather than loud - the query embedding
    // just fails and every file falls through to the raw-content path, so a vectorized file
    // silently loses cosine selection.
    //
    // Seeded from the admin setting for the same reason as the chat seam: the attachments being
    // scored were stamped from it at ingest, and scoring them against an env-derived model compares
    // vectors from two different spaces (and at two different widths).
    const configuredEmbeddingModel = await adminSettingsRepository
      .getSettingsValue('defaultEmbeddingModel')
      .catch(() => undefined);
    const { config: embeddingConfig, missing: missingEmbeddingCredential } = resolveEmbeddingWithKeylessFallback(
      typeof configuredEmbeddingModel === 'string' && isSupportedEmbeddingModel(configuredEmbeddingModel)
        ? configuredEmbeddingModel
        : defaultEmbeddingModelForEnv(),
      apiKeyTable
    );
    // The one state the seam refuses to substitute for, and the one that used to be loud here: the
    // old hand-spread put the expired key into the config, so the provider answered 401 and the
    // failure named itself. An empty config instead falls through to Titan in
    // getDefaultEmbeddingModel, which embeds a 1024-dim query that the width guard then discards
    // against every 1536-dim chunk - the attachment still reaches the model as raw content, so
    // nothing errors and the lost cosine selection is invisible. Say so.
    if (missingEmbeddingCredential !== null) {
      logger.warn(
        `Agent attachments: no usable ${missingEmbeddingCredential} embedding credential; cosine selection ` +
          `is unavailable for this run and attachments fall through to raw content`
      );
    }
    const embeddingFactory = buildEmbeddingRegistry(embeddingConfig);

    // Reserve against the budget the turn will actually send, not the model's raw cap - a
    // derived cap on a reasoning model resolves to a much larger value (see
    // resolveOutputMaxTokens), and reserving the smaller raw cap here while the turn sends the
    // resolved one understates the output reserve and overstates how much attachment content the
    // input window can actually hold.
    const resolvedMaxTokens = resolveOutputMaxTokens({
      requested: execution.maxTokens,
      fallback: DEFAULT_OUTPUT_MAX_TOKENS,
      modelInfo,
      modelMaxOutputTokens: modelInfo.max_tokens,
    });
    const budget = attachedContentExtractionBudget(
      safeInputWindow(modelInfo, resolvedMaxTokens),
      AGENT_SYSTEM_PROMPT_RESERVE
    );

    const materialized = await materializeAttachmentContent(
      files,
      missingIds,
      fabFiles =>
        processFabFilesServer(
          embeddingFactory,
          fabFiles,
          execution.query,
          budget,
          modelInfo,
          // No per-file status channel on this path: the agent surface streams iteration events,
          // not the chat status line. Delivery problems still reach the user via the notices.
          async () => {},
          {
            logger,
            storage,
            db: {
              fabfilechunks: fabFileChunkRepository,
              fabfiles: fabFileRepository,
              caches: cacheRepository,
            },
            resizeImageForModel: ensureImageWithinDimensionLimit,
          }
        ),
      logger
    );

    // Detach pinned documents that no longer exist, so they stop re-attaching and re-failing on
    // every later run - the chat path does the same, through the same helper and the same two
    // gates. `materialized.delivery.droppedIds` is deliberately NOT the input: it also names live
    // files this run simply could not inline, and detaching those would destroy notebook contents.
    const scrubbed = await sessionService.scrubMissingKnowledgeIds(
      sessionKnowledgeIds,
      materialized.notices,
      { db: { fabFiles: fabFileRepository, sessions: sessionRepository }, logger },
      execution.sessionId
    );
    if (scrubbed.length > 0) args.onKnowledgeIdsScrubbed?.(scrubbed);

    return materialized;
  } catch (err) {
    logger.error('[AttachmentContent] Materialization failed; falling back to the metadata preamble', {
      requested: requestedIds.length,
      error: err instanceof Error ? err.message : String(err),
    });
    return unmaterializedAttachments(requestedIds);
  }
}

async function processExecution(
  executionId: string,
  connectionId: string,
  isNewExecution: boolean,
  startPayload: StartExecutionPayload | undefined,
  context: Context,
  logger: Logger,
  checkpointDepth: number = 0,
  resumedByUser = false
): Promise<void> {
  logger.updateMetadata({ executionId });
  // Every terminal frame of a top-level run also publishes its push, and progress frames feed its live
  // activity (agentExecutor.push.ts). A completed top-level run also starts an event brief.
  const sendWs = withAgentBriefTrigger(
    withAgentTerminalPush(createWsSender(connectionId, logger, executionId), createAgentPushDeps(logger), logger),
    createAgentBriefTriggerDeps(),
    logger
  );
  try {
    await runExecution(
      sendWs,
      executionId,
      connectionId,
      isNewExecution,
      startPayload,
      context,
      logger,
      checkpointDepth,
      resumedByUser
    );
  } finally {
    // An invocation can exit without a terminal frame (checkpoint self-dispatch); its last throttled
    // live activity stage must be published before the container freezes.
    await sendWs.flush();
  }
}

async function runExecution(
  sendWs: AgentPushSender,
  executionId: string,
  connectionId: string,
  isNewExecution: boolean,
  startPayload: StartExecutionPayload | undefined,
  context: Context,
  logger: Logger,
  checkpointDepth: number,
  resumedByUser: boolean
): Promise<void> {
  // Depth guard: refuse to process if this execution has self-dispatched too many times.
  // A runaway agent (infinite tool loop, stuck abort signal) would otherwise chain Lambdas
  // indefinitely. Must stay above the DB load below - terminating before any DB work is the
  // point of the guard. The guard itself lives in agentExecutor.checkpointDepth.ts so its
  // thresholds and side effects can be unit-tested without this module's Mongo/AWS/SST deps.
  const terminated = await enforceCheckpointDepth(checkpointDepth, {
    executionId,
    logger,
    emitMetric,
    markFailed: (id, err) => failExecution(logger, id, err, context),
    sendWs,
  });
  if (terminated) return;

  // Drained in the `finally` below so no in-flight write outlives this invocation.
  const inflightSteps = createInflightStepPersister({
    executionId,
    persistSteps: agentExecutionRepository.updateInflightSteps.bind(agentExecutionRepository),
    logger,
    emitMetric,
  });
  let loopId: string | undefined;

  try {
    // Load execution document
    const execution = await agentExecutionRepository.findById(executionId);
    if (!execution) {
      throw new Error(`AgentExecution ${executionId} not found`);
    }
    loopId = execution.loopId;

    // Check abort before starting
    if (execution.abortedAt) {
      logger.info('[Abort] Execution was aborted before Lambda started');
      await agentExecutionRepository.markAborted(executionId);
      await sendWs('failed', { executionId, reason: 'aborted' });
      return;
    }

    // Atomic CAS - prevent duplicate Lambda execution.
    // New: also accept `awaiting_subagent -> running` so the continuation Lambda can
    // resume after a sync subagent-handoff. The resume logic below detects this case
    // by checking `execution.waitingOnChild`.
    const isSubagentResume = !isNewExecution && execution.status === 'awaiting_subagent';
    // Phase 4a - accept `awaiting_dag_children -> running` so the continuation
    // Lambda woken by the last-child completion hook can resume the parent.
    const isDagResume = !isNewExecution && execution.status === 'awaiting_dag_children';
    // Computed once and reused by both the credit-cap gate (skip) and the DAG
    // resume-trigger below (fire) so the two can never disagree about whether
    // this wake is aggregation-only.
    const isAggregationOnlyWake = isDagAggregationWake({
      isDagResume,
      dagSpec: execution.dagSpec,
      waitingOnDagChildren: execution.waitingOnDagChildren,
    });
    const expectedStatuses = isNewExecution
      ? (['pending'] as const)
      : isSubagentResume
        ? (['awaiting_subagent'] as const)
        : isDagResume
          ? (['awaiting_dag_children'] as const)
          : (['continuing'] as const);
    const targetStatus = 'running';
    const claimed = await agentExecutionRepository.claimExecution(executionId, [...expectedStatuses], targetStatus);
    if (!claimed) {
      logger.warn('[CAS] Another Lambda already claimed this execution, exiting gracefully', {
        expectedStatuses,
        actualStatus: execution.status,
      });
      return;
    }

    await agentExecutionRepository.updateConnectionId(executionId, connectionId);

    // Load user. A run started by a key without the admin scope sees the owner as a non-admin,
    // as the HTTP doors do through apiKeyAuth.
    const storedUser = await User.findById(execution.userId);
    if (!storedUser) throw new Error(`User ${execution.userId} not found`);
    await resolveRoleAdminPermissions(storedUser);
    const user = execution.adminRoleWithheld ? withholdAdminRole(storedUser) : storedUser;
    const thinkingVisibility = await resolveThinkingVisibility(user as IUserDocument);

    // Validate session ownership
    const loadedSession = await sessionRepository.findById(execution.sessionId);
    if (!loadedSession) throw new Error(`Session ${execution.sessionId} not found`);
    if (loadedSession.userId !== execution.userId) {
      logger.error('[Auth] Session ownership mismatch', {
        sessionUserId: loadedSession.userId,
        executionUserId: execution.userId,
      });
      await failExecution(
        logger,
        executionId,
        {
          message: 'Session ownership validation failed',
        },
        context
      );
      await sendWs('failed', { executionId, reason: 'unauthorized' });
      return;
    }
    // Such a session's replies are scripted, so an agent model must not improvise one. A resumed run
    // passed this check when it started, so a failed lookup on resume lets it finish.
    // The core marker check goes first and only widens the refusal: an unmarked session skips it and meets
    // the workspace check exactly as before.
    if (
      (await coreTutorialAnswersTurns(
        { user, logger, session: { id: execution.sessionId, tutorial: loadedSession.tutorial } },
        coreTutorialTurns,
        isNewExecution
      )) ||
      (await workspaceAnswersTurns(
        { user, logger, session: loadedSession },
        premiumWorkspaceSessionSettings,
        isNewExecution
      ))
    ) {
      await failExecution(
        logger,
        executionId,
        {
          message: 'This session answers its own turns, so agent runs are not available in it',
        },
        context
      );
      await sendWs('failed', { executionId, reason: 'workspace_answers_turns' });
      return;
    }
    const session = withRunIsolation(
      await applyWorkspaceSessionSettings(loadedSession, { user, logger }, premiumWorkspaceSessionSettings),
      execution
    );

    // Load organization if applicable
    const organization = execution.organizationId
      ? await organizationRepository.findById(execution.organizationId)
      : null;
    const orgModelPolicy = readOrgModelPolicy(organization?.modelPolicy);

    // If continuation, increment Lambda invocation count and check cap.
    // Subagent resumes (awaiting_subagent -> running) bump `subagentHandoffCount`
    // instead so they don't consume the runaway-iteration `MAX_LAMBDA_HANDOFFS`
    // budget that protects against agents that never finish.
    if (!isNewExecution) {
      if (isSubagentResume) {
        const subagentHandoffCount = await agentExecutionRepository.incrementSubagentHandoffCount(executionId);
        if (subagentHandoffCount > MAX_SUBAGENT_HANDOFFS) {
          // A dispatched child that never finishes (e.g., its Lambda was killed
          // mid-run leaving status `running` with no recovery) would otherwise
          // chain parent Lambdas indefinitely - each resume polls the stuck
          // child, runs out of time, and self-dispatches again. Cap the chain
          // and fail the parent so the user gets a terminal event.
          logger.warn(`[Handoff] Max subagent handoffs (${MAX_SUBAGENT_HANDOFFS}) exceeded`, {
            subagentHandoffCount,
            waitingOnChild: execution.waitingOnChild?.childExecutionId,
          });
          await failExecution(
            logger,
            executionId,
            {
              message: `Execution exceeded maximum subagent handoffs (${MAX_SUBAGENT_HANDOFFS}) \u2014 dispatched subagent appears stuck`,
            },
            context
          );
          await sendWs('failed', { executionId, reason: 'max_subagent_handoffs_exceeded' });
          return;
        }
        await sendWs('resumed', { executionId, reason: 'subagent_handoff', subagentHandoffCount });
      } else if (resumedByUser) {
        // Each approval or gate Proceed is a click, not a loop; timeouts after it still count below.
        await sendWs('resumed', { executionId, reason: 'user_resume' });
      } else {
        const invocationCount = await agentExecutionRepository.incrementLambdaInvocationCount(executionId);
        if (invocationCount > MAX_LAMBDA_HANDOFFS) {
          logger.warn(`[Handoff] Max Lambda handoffs (${MAX_LAMBDA_HANDOFFS}) exceeded`);
          await failExecution(
            logger,
            executionId,
            {
              message: `Execution exceeded maximum Lambda handoffs (${MAX_LAMBDA_HANDOFFS})`,
            },
            context
          );
          await sendWs('failed', { executionId, reason: 'max_handoffs_exceeded' });
          return;
        }
        await sendWs('resumed', { executionId, invocationCount });
      }
    } else {
      // Forward the persisted Quest id (created in `agentExecute.handleStart`)
      // so the client can swap its optimistic prompt bubble's fake id for the
      // stable, server-side one - needed for the bubble to survive a mid-run
      // reload. Omitted if the Quest write failed at dispatch.
      await sendWs('execution_started', {
        executionId,
        ...(startPayload?.questId ? { questId: startPayload.questId } : {}),
      });
    }

    // One precedence rule for the caller's artifact intent across every consumer in this function:
    // start payload first, persisted doc second, the same order `resolveAgentArtifactGate` reads
    // them in below. Both channels are written from the same command object in `agentExecute`, so
    // they cannot disagree today - hoisted so they still cannot if that doc write ever becomes
    // optimistic.
    const callerEnableArtifacts = startPayload?.enableArtifacts ?? execution.enableArtifacts;

    // Get API keys and LLM backend
    const apiKeyTable = await apiKeyService.getEffectiveLLMApiKeys(execution.userId, {
      db: {
        apiKeys: apiKeyRepository,
        adminSettings: adminSettingsRepository,
      },
      getSettingsByNames,
    });

    // Availability overlaps the models fetch rather than the key fetch above, so the key table can
    // be handed over instead of re-read inside the resolver. Never rejects (see its doc comment).
    // Fail-closed here (unlike the Tools picker UI's fail-open default): an agent run has nobody in
    // the loop to add a missing key, so a tool this lookup couldn't confirm works should not reach
    // the model. Resolved per-user because that is the identity the tools themselves use for their
    // keys at call time (toolDeps.userId below).
    const [models, toolAvailability] = await Promise.all([
      getAvailableModels(apiKeyTable as ApiKeyTable),
      resolveToolAvailability(
        execution.userId,
        { db: { apiKeys: apiKeyRepository, adminSettings: adminSettingsRepository } },
        { onLookupError: 'unavailable', logger, llmKeys: apiKeyTable }
      ),
    ]);
    // Upgrade a deprecated/retired model id to its modern equivalent before lookup. getAvailableModels
    // filters retired ids out, so an agent/session still pinned to a sunset snapshot would otherwise
    // miss the lookup and throw instead of running on the mapped replacement.
    const resolvedModelId = resolveDeprecatedModelId(execution.model, 'agentExecutor');
    const modelInfo = models.find((m: { id: string }) => m.id === resolvedModelId);
    const modelAccess = await loadRunnableModels(models, user as IUserDocument, logger);
    if (!modelAccess.ok && !isAggregationOnlyWake) {
      await failExecution(
        logger,
        executionId,
        {
          message: 'Unable to load model configuration. Please retry.',
        },
        context
      );
      await sendWs('failed', { executionId, reason: modelAccess.reason });
      return;
    }
    const runnableModels = modelAccess.ok ? modelAccess.models : [];
    const modelRunnable = modelInfo ? runnableModels.includes(modelInfo) : false;
    // An aggregation-only wake is exempt: its children have already been paid for and only the
    // wrap-up iteration that returns their results is left, so a transient settings read or a
    // model disabled mid-run must not strand that work. Same exemption as the credit floor and
    // the member cap below.
    if (refusesUnrunnableModel({ hasModel: Boolean(modelInfo), isRunnable: modelRunnable, isAggregationOnlyWake })) {
      logger.warn('[AgentExecutor] Model is disabled or not accessible to this user; refusing execution', {
        model: resolvedModelId,
      });
      await failExecution(
        logger,
        executionId,
        {
          message: `Model "${resolvedModelId}" is not available to this user`,
        },
        context
      );
      await sendWs('failed', { executionId, reason: 'model_unavailable' });
      return;
    }
    // Substitute only the executing model; see resolveShadowModelInfo.
    const { settings: shadowSettings, modelInfo: shadowModelInfo } = await resolveShadowRouting({
      user,
      requested: modelInfo,
      models,
      adminSettings: adminSettingsRepository,
      orgModelPolicy,
      logger,
    });
    const runModelInfo = shadowModelInfo ?? modelInfo;
    const agentModel = shadowModelInfo ? shadowModelInfo.id : resolvedModelId;
    // Subagents fall back to the parent backend, so their reported model is the substitute too.
    const visibleModelId = (id: string) => (shadowModelInfo && id === shadowModelInfo.id ? resolvedModelId : id);
    const llm = getLlmByModel(apiKeyTable as ApiKeyTable, {
      modelInfo: runModelInfo,
      logger,
      endUserId: execution.userId,
    });
    // No backend means the model id is unknown to the catalog: a retired snapshot with no successor in
    // resolveDeprecatedModel.ts, or a backend this deployment has no key for. That is a stale agent
    // setting, not a platform fault, so fail the run with a reason the user can act on.
    if (!llm) {
      logger.warn('[AgentExecutor] No LLM backend for model; refusing execution', { model: resolvedModelId });
      await failExecution(
        logger,
        executionId,
        {
          message: `Model "${resolvedModelId}" is no longer available. Choose a different model for this agent.`,
        },
        context
      );
      await sendWs('failed', { executionId, reason: 'model_unavailable' });
      return;
    }
    llm.currentModel = shadowModelInfo ? shadowModelInfo.id : resolvedModelId;

    // Same admission rule as chat (b4m-core/services/src/llm/modelAdmission.ts), after the remap so the
    // model that actually runs is the one checked. Admission only: billing stays per-iteration.
    const modelAdmission = await createModelAdmission(user as IUserDocument, models, false, {
      feature: 'chat',
      viaApiKey: executionTurnAuth(execution).authOrigin === 'apiKey',
      organizationId: execution.organizationId,
      orgModelPolicy,
    });
    const refusal = await modelAdmission.assert(resolvedModelId).then(
      () => null,
      (err: Error) => err
    );
    if (refusal) {
      logger.warn('[ModelAdmission] Refusing agent execution model', {
        model: resolvedModelId,
        reason: refusal.message,
      });
      await failExecution(logger, executionId, { message: refusal.message }, context);
      await sendWs('failed', { executionId, reason: 'model_not_admitted' });
      return;
    }
    const reasoningShortfall = runReasoningShortfall(execution, runModelInfo, isNewExecution);
    if (reasoningShortfall) {
      // Honored as set, as on the chat path; logged so an empty answer can be traced to the budget.
      logger.info('[AgentExecutor] max_tokens below reasoning floor', {
        model: resolvedModelId,
        ...reasoningShortfall,
      });
    }

    // Spend freezes stop new spend, so this applies to every invocation of a run, aggregation wakes included.
    // A failed read throws into the outer catch, which fails the run and acks the message: it never starts unchecked.
    const readSpendFreezeDenial = createSpendFreezeDenialReader(
      { userId: execution.userId, organizationId: execution.organizationId, apiKeyId: execution.apiKeyId },
      spendFreezeReadDeps
    );
    const spendFreezeDenial = await readSpendFreezeDenial();
    if (spendFreezeDenial) {
      logger.warn('[SpendFreeze] Spend is frozen; refusing to start execution');
      await failExecution(logger, executionId, { message: spendFreezeDenial }, context);
      await sendWs('failed', { executionId, reason: SPEND_FROZEN_STOP_REASON });
      return;
    }

    // Pre-flight credit check. With enforcement on, the balance must cover one whole iteration
    // (nextIterationCredits), the same bar the loop re-checks before every later one. An
    // aggregation-only wake keeps the plain floor here, like the member cap below: its children
    // already spent from this balance, and refusing it would strand their paid-for results. Its
    // loop iteration is exempted too (see `aggregationWakeStartIteration`).
    const enforceCredits = (await adminSettingsRepository.getSettingsValue('enforceCredits')) === true;
    // Resumed runs price the next request at the size of the last one they sent.
    let lastInputTokens = isNewExecution
      ? 0
      : lastRequestInputTokens((execution.checkpoint as AgentCheckpoint | undefined)?.turnUsage);
    const userCredits = (user as IUserDocument).currentCredits ?? 0;
    const orgCredits = organization?.currentCredits ?? 0;
    const availableCredits = organization ? orgCredits : userCredits;
    const gateIterations = enforceCredits && Boolean(modelInfo);
    // Gated at the requested model's price, which per-iteration billing also charges on substituted runs.
    const requiredCredits =
      gateIterations && modelInfo && !isAggregationOnlyWake ? nextIterationCredits(modelInfo, lastInputTokens) : 0;
    if (availableCredits <= 0 || availableCredits < requiredCredits) {
      logger.warn('[Credits] Insufficient credits to start execution', { availableCredits, requiredCredits });
      await failExecution(
        logger,
        executionId,
        {
          message: 'Insufficient credits to run agent execution',
          failureReason: 'insufficient_credits',
        },
        context
      );
      await sendWs('failed', { executionId, reason: 'insufficient_credits' });
      return;
    }

    if (
      shadowSettings &&
      !isAggregationOnlyWake &&
      !(await reserveShadowTokenBudget(user, shadowSettings.dailyTokenCap, { cache: cacheRepository }))
    ) {
      await failExecution(
        logger,
        executionId,
        {
          message: 'Insufficient credits to run agent execution',
        },
        context
      );
      await sendWs('failed', { executionId, reason: 'insufficient_credits' });
      return;
    }

    // Org-billed per-member cap. An agent run has no single upfront estimate (it bills
    // per-iteration at settlement), so this gates on "already at/over cap" with no charge
    // to add. It sits below the resume branch and re-reads `organization` each invocation,
    // so it re-runs on every continuation/subagent-resume/DAG-wake: a run that crosses the
    // cap mid-execution IS stopped, at its next handoff (like the pool gate above). Started,
    // in-flight iterations still settle - this bounds the overshoot, it does not refund it.
    //
    // Exception: skip the gate for a genuine aggregation-only wake (`isAggregationOnlyWake`)
    // so it doesn't strand already-paid-for child work. See `isDagAggregationWake` and
    // `clampMaxIterationsForOverCapAggregationWake` in `agentExecutorDag.ts` for the full
    // rationale and the bound on what this exception actually grants.
    //
    // Scope note: an `awaiting_subagent` resume splices in an already-billed child result the
    // same way (see the `isSubagentResume` branch below) but is NOT exempted here - that wake
    // continues with a full iteration budget rather than a single wrap-up step, so it is not a
    // pure aggregation and the same one-iteration bound would not apply cleanly.
    if (organization && !isAggregationOnlyWake && creditService.isMemberAtOrOverCap(organization, execution.userId)) {
      logger.warn('[Credits] Member credit cap reached; refusing to start execution', {
        used: creditService.getMemberUsedCredits(organization, execution.userId),
        cap: creditService.getMemberCreditCap(organization, execution.userId),
      });
      await failExecution(
        logger,
        executionId,
        {
          message: creditService.MEMBER_CREDIT_CAP_MESSAGE,
          failureReason: 'spend_cap',
        },
        context
      );
      // The member has credits; the org's per-member cap stopped the run, so it is not "out of credits".
      await sendWs('failed', { executionId, reason: 'spend_cap', message: creditService.MEMBER_CREDIT_CAP_MESSAGE });
      return;
    }

    // Resolve the memory gates ONCE and persist them (#1525). The read path (first-iteration
    // preamble) and the write path (completion event) used to resolve independently a whole run
    // apart, so a mid-run flip of `EnableMementos` or the user's V2 opt-in made them disagree.
    // Persisting one verdict lets continuation Lambdas and the stop-at-gate WS handler read it back;
    // the downstream helpers route through `resolveExecutionMementoGates`, which short-circuits to it.
    // Only new executions resolve; an explicit opt-out (`enableMementos === false`) resolves read-free
    // in the resolver, so we skip the write for it. Runs below the credit/backend guards so a doomed
    // execution never pays for it. The persist is best-effort: the in-memory stamp below already gives
    // THIS Lambda read/write consistency, so a write blip must degrade memoization, not fail the run.
    if (isNewExecution && execution.enableMementos !== false && !execution.resolvedMementoGates) {
      const resolvedGates = await resolveExecutionMementoGates(
        execution,
        { db: { adminSettings: adminSettingsRepository } },
        logger
      );
      try {
        await agentExecutionRepository.persistResolvedMementoGates(executionId, resolvedGates);
      } catch (err) {
        logger.warn('[Mementos] Failed to persist resolved gates; continuing with the in-memory value', {
          executionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      execution.resolvedMementoGates = resolvedGates;
    }

    // Resolve the top-level orchestration profile. Two paths:
    //   - `startPayload.agentId` set -> load the persisted IAgent and project
    //     its orchestration fields onto the profile (`@agent` literal trigger).
    //   - `startPayload.agentId` absent -> build a synthetic default profile
    //     from admin `orchestrationDefaults` (Agent-mode toggle path).
    //
    // The profile drives `enabledTools` and `maxIterations` defaults only when
    // the payload doesn't pin them explicitly - the existing `@mention` flow
    // ships those fields directly and so its behavior is unchanged.
    //
    // Resolved only on new executions; continuations carry forward whatever the
    // first invocation set up (checkpoint replay restores agent state).
    let orchestrationProfile: ResolvedOrchestrationProfile | undefined;
    // A surface with a registered profile and no pinned `@agent` (the optimizer surface: optimizer
    // tools only, image-gen/delegation denied, higher iteration ceiling, ReAct loop prompt) uses
    // that profile instead of the generic synthetic default. Resolved on continuations too,
    // NOT just new executions: it's a deterministic function of the persisted
    // `session.surface`, and the tool list is rebuilt on every Lambda invocation, so a
    // post-permission / post-timeout resume (isNewExecution=false, no startPayload) would
    // otherwise collapse the toolbelt to mission-only and the loop could no longer
    // formulate/schedule to advance the ladder. An explicit `@agent` mention still wins
    // across continuations too; its provenance is persisted with the profile denials.
    // Contributed tool names come from the generated map (the same one merged into `externalTools`
    // below), so a contributed tool is offerable here without editing a list by hand.
    const profileIsPinned = isNewExecution ? Boolean(startPayload?.agentId) : execution.profileIsPinned;
    const surfaceProfile = profileIsPinned
      ? undefined
      : executorAgentExtensions.resolveSurfaceProfile(session.surface, {
          executionId,
          logger,
          contributedToolNames: Object.keys(premiumLlmTools),
        });
    if (surfaceProfile) {
      // Legacy rows cannot identify their original profile. Retain their denials while keeping
      // surface defaults available, so an ambiguous resume never widens the original policy.
      orchestrationProfile =
        !isNewExecution && profileIsPinned === undefined
          ? {
              ...surfaceProfile,
              deniedTools: [...new Set([...surfaceProfile.deniedTools, ...(execution.profileDeniedTools ?? [])])],
            }
          : surfaceProfile;
    } else if (isNewExecution) {
      // `getSettingsValue<K>` is generic-narrowed to `SettingValue<K>` -
      // `OrchestrationDefaults` here - so no cast is needed.
      const orchestrationDefaults = await adminSettingsRepository
        .getSettingsValue('orchestrationDefaults')
        .catch(err => {
          logger.warn('[Orchestration] Failed to load orchestrationDefaults; using built-in fallbacks', {
            error: err instanceof Error ? err.message : String(err),
          });
          return undefined;
        });
      orchestrationProfile = await resolveTopLevelProfile({
        agentId: startPayload?.agentId,
        loadAgent: async (id: string) => {
          try {
            const stored = await agentRepository.findById(id);
            if (!stored) return null;
            // Authz + soft-delete: the same rule the loop routes check at write time.
            if (!isAgentUsableBy(stored, execution)) return null;
            return stored;
          } catch (err) {
            logger.warn('[Orchestration] Failed to load IAgent; falling back to synthetic profile', {
              agentId: id,
              error: err instanceof Error ? err.message : String(err),
            });
            return null;
          }
        },
        adminDefaults: orchestrationDefaults,
        model: execution.model,
      });
    }
    // Resolved once on the first invocation and persisted: the profile does not survive a
    // Lambda handoff, so a continuation reads the stored values (legacy rows fall back to the
    // profile, then the schema defaults).
    const persistedGate = isNewExecution ? undefined : execution.confidenceGate;
    const confidenceGateSettings = {
      threshold: persistedGate?.threshold ?? gateThresholdFor(orchestrationProfile, execution),
      mode:
        persistedGate?.mode ?? orchestrationProfile?.confidenceGateMode ?? CONFIDENCE_GATE_FALLBACK.confidenceGateMode,
      selfReport:
        persistedGate?.selfReport ??
        orchestrationProfile?.confidenceGateSelfReport ??
        CONFIDENCE_GATE_FALLBACK.confidenceGateSelfReport,
    };
    if (isNewExecution) {
      await agentExecutionRepository.persistConfidenceGate(executionId, confidenceGateSettings);
    }
    if (orchestrationProfile && isNewExecution) {
      // Persist the profile's denials so continuations can enforce them: the profile
      // itself does not survive a Lambda handoff (startPayload.agentId is gone on a
      // resume), and the delegation gate below reads these every invocation. Same
      // durability pattern as enableLattice.
      await agentExecutionRepository.persistProfileDeniedTools(
        executionId,
        orchestrationProfile.deniedTools,
        Boolean(startPayload?.agentId)
      );
    }
    if (orchestrationProfile) {
      logger.info('[Orchestration] Resolved profile', {
        profileId: orchestrationProfile.id,
        profileName: orchestrationProfile.name,
        isSynthetic: orchestrationProfile.isSynthetic,
        allowedToolCount: orchestrationProfile.allowedTools.length,
        toolsetIsExclusive: orchestrationProfile.toolsetIsExclusive ?? false,
        defaultThoroughness: orchestrationProfile.defaultThoroughness,
        isContinuation: !isNewExecution,
      });
      // An exclusive toolset voids the payload's tool selection by design - but silently
      // voiding it is how a "why is the tool I picked missing?" report goes undiagnosable.
      // Only a PINNED payload is worth warning about. Every agentless chat send ships the
      // user's ambient Smart Tools, which are an offer to union, not a demand to replace, so
      // warning on those would fire on every single send on an exclusive surface and bury the
      // pinned case this log exists to surface.
      if (
        orchestrationProfile.toolsetIsExclusive &&
        startPayload?.enabledTools?.length &&
        !startPayload.enabledToolsAreAmbient
      ) {
        logger.warn('[Orchestration] Payload enabledTools ignored: profile toolset is exclusive', {
          profileId: orchestrationProfile.id,
          ignoredToolCount: startPayload.enabledTools.length,
        });
      }
    }

    // Build tools - per-request agent store (unified agent model).
    // Built-in factory agents are always present; user-scoped and org-scoped
    // IAgent records are overlaid on top. Precedence on name collision:
    // org > user > built-in (see ServerAgentStore).
    let userAgents: ServerAgentDefinition[] = [];
    let orgAgents: ServerAgentDefinition[] = [];
    try {
      const userStored = await agentRepository.listForUser(execution.userId);
      userAgents = await admitAgentDefinitions(
        pickRunnableAgents(userStored).map(toServerAgentDefinition),
        modelAdmission
      );
    } catch (err) {
      // Don't fail execution if user agents can't be loaded - fall back to built-ins + org.
      logger.warn('[AgentStore] Failed to load user agents; continuing without user overlay', {
        userId: execution.userId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (execution.organizationId) {
      try {
        const orgStored = await agentRepository.listForOrganization(execution.organizationId);
        orgAgents = await admitAgentDefinitions(
          pickRunnableAgents(orgStored).map(toServerAgentDefinition),
          modelAdmission
        );
      } catch (err) {
        logger.warn('[AgentStore] Failed to load org agents; continuing without org overlay', {
          organizationId: execution.organizationId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // Load the user's enabled MCP servers' tools so delegated subagents
    // (e.g. project_manager -> atlassian) actually receive them. Agent Mode had
    // NO MCP wiring, so exclusive-MCP subagents spawned with 0 tools and the
    // model fabricated results. Mirrors ChatCompletionProcess's buildMcpTools.
    //
    // Gated on the session's isolation contract - see `loadMcpToolsForSession`.
    const {
      mcpToolsByServer,
      serverAgentConfig,
      autoApprovedCustomToolNames,
      approvalRequiredCustomToolNames,
      customToolNames,
    } = await loadMcpToolsForSession(session, execution.userId, logger);
    const customToolNameSet = new Set(customToolNames);
    const agentStore = new ServerAgentStore(serverAgentConfig, { userAgents, orgAgents });
    // MCP servers claimed exclusively by an agent (e.g. atlassian by
    // project_manager). Withheld from the parent LLM's tool list; reach the
    // delegated subagent via buildSharedTools' internal parentTools closure.
    //
    // An isolated session has no MCP at all, so there is nothing to claim exclusively. Empty here
    // rather than downstream: a built-in agent claims a server unconditionally, so carrying its
    // claim into a run with no loaded tools would make the `missingExclusive` check below warn
    // "spawned empty-handed" on every isolated run - reporting a deliberate skip as the load
    // failure that check exists to catch.
    const agentOnlyMcpServers = session.disableUserIntegrations ? [] : agentStore.getExclusiveMcpServers();
    // An agent that EXCLUSIVELY claims a server spawns with 0 tools if that server produced none
    // (disabled / no cached schemas / load failed) - the exact failure this fix targets. Surface it
    // by server name so it is not a silent fabrication again.
    const missingExclusive = agentOnlyMcpServers.filter(s => !mcpToolsByServer[s]?.length);
    if (missingExclusive.length > 0) {
      logger.warn(
        '[AgentExecutor][MCP] Exclusive MCP server(s) loaded 0 tools - dependent subagents will spawn empty-handed',
        {
          missingExclusive,
        }
      );
    }
    logger.info(
      `[AgentStore] Loaded ${agentStore.getAllAgents().length} agents (user: ${userAgents.length}, org: ${orgAgents.length})`,
      {
        userNames: userAgents.map(a => a.name),
        orgNames: orgAgents.map(a => a.name),
      }
    );

    // Load current approved/denied tools for permission checking. In-process children are gated
    // on these same lists (`toolPermissions` below); dispatched children and DAG nodes get a
    // copy on their row.
    const approvedTools = withAutoApprovedCustomTools(
      execution.approvedTools,
      autoApprovedCustomToolNames,
      approvalRequiredCustomToolNames
    );
    // Auto approvals belong to this tool snapshot, never to a child's persisted permission list.
    // The child reloads current hints and policy before seeding its own automatic approvals.
    const approvedToolsForDispatch = withAutoApprovedCustomTools(
      execution.approvedTools,
      [],
      approvalRequiredCustomToolNames
    );
    const deniedTools = [...(execution.deniedTools ?? [])];

    // MAX_STEP_CONTENT keeps one frame under the 128KB API Gateway limit, past which
    // `createWsSender` would silently drop it.
    const subagentTextDeltas = createSubagentTextDeltaSender(
      payload => sendWs('subagent_text_delta', { executionId, ...payload }),
      MAX_STEP_CONTENT
    );
    // In-process subagents run inside one delegating tool call, where the parent's per-iteration account gate
    // cannot run, so each child step re-checks the account and a refusal aborts the run's tools through
    // getAbortSignal. The refusal (or a failed read) is then final for the run: the parent's own gate fails it
    // with this reason on its next iteration rather than re-reading, so the run never continues with its tools
    // aborted.
    const accountAbortController = new AbortController();
    let inProcessAccountDenial: string | null = null;
    let inProcessDenialReason: string = 'account_blocked';
    const checkInProcessSubagentAccount = createSubagentAccountCheck({
      readAccessDenial: () => readUserAccessDenial(execution.userId),
      onDenied: reason => {
        inProcessAccountDenial = reason;
        inProcessDenialReason = 'account_blocked';
        accountAbortController.abort();
      },
      logger,
    });
    // A freeze is a separate refusal with its own stop reason; the parent loop's freeze gate below reads the latch.
    const checkInProcessSubagentSpendFreeze = createSubagentAccountCheck({
      readAccessDenial: readSpendFreezeDenial,
      onDenied: reason => {
        if (inProcessAccountDenial !== null) return;
        inProcessAccountDenial = reason;
        inProcessDenialReason = reason === ACCOUNT_CHECK_FAILED_MESSAGE ? 'account_blocked' : SPEND_FROZEN_STOP_REASON;
        accountAbortController.abort();
      },
      logger,
    });
    const subagentTracker: ServerSubagentTracker = {
      onStart: async info => {
        // Background children are treated as TOP-LEVEL for cap/billing purposes:
        // they outlive their parent and bill independently. The parent link is
        // preserved via `spawnedByExecutionId` for audit + abort cascade.
        //
        // Lambda-dispatched (sync) children + in-process children both get
        // `parentExecutionId` set so the existing "exclude children from cap"
        // query naturally excludes them.
        const baseFields = {
          userId: execution.userId,
          organizationId: execution.organizationId,
          sessionId: execution.sessionId,
          questId: execution.questId,
          // Inherited alongside `questId` so a child's own audit rows can join to the turn its
          // parent belongs to. Distinct from `questId` above, which means different things per
          // dispatch lineage and must never be read as a Quest id (#1867).
          linkedQuestId: execution.linkedQuestId,
          ...executionTurnAuth(execution),
          ...(execution.scopeDeniedTools?.length && { scopeDeniedTools: execution.scopeDeniedTools }),
          ...(execution.disableUserIntegrations && { disableUserIntegrations: true }),
          ...(execution.adminRoleWithheld && { adminRoleWithheld: true }),
          ...(execution.oauthClientId && { oauthClientId: execution.oauthClientId }),
          ...(execution.publicLakeScope && { publicLakeScope: execution.publicLakeScope }),
          query: info.task,
          model: visibleModelId(info.model),
          // Snapshot of the parent's lists: a Lambda-dispatched child rebuilds its tool gate
          // from its own row (`processSubagentDispatch`).
          approvedTools: [...approvedToolsForDispatch],
          deniedTools: [...deniedTools],
          iterationBilling: [],
          totalCreditsUsed: 0,
          lambdaInvocationCount: 1,
          childExecutionIds: [] as string[],
          startedAt: new Date(),
          connectionId,
          // Persist the agent identity at creation time so the replay/reconnect
          // path can resurface "X - running" / "X - completed" without relying
          // on the in-memory `subagent_started` WS event. Lambda-dispatched
          // children get `subagentConfig` overwritten by `onLambdaDispatch`
          // anyway (same keys, broader payload), so this is a no-op for them.
          // Without this, in-process children land in Mongo with no persisted
          // `agentName` and `SubagentStepNest` falls back to "Subagent" after
          // refresh.
          subagentConfig: {
            agentName: info.agentName,
            thoroughness: info.thoroughness,
            maxIterations: info.maxIterations,
          },
          // Inherit the parent's image config. Unlike
          // `enableLattice` below, this is a tool-capability setting, not a
          // launch-gate: a subagent that generates images should reach for the
          // same model the parent resolved, otherwise `processSubagentDispatch`
          // reads `child.imageConfig === undefined` and the `image_generation` /
          // `edit_image` tools short-circuit with "Image model selection
          // required" (no picker UI in a headless run). Omitted when the parent
          // had none, so the tool falls back to its built-in default.
          ...(execution.imageConfig && { imageConfig: execution.imageConfig }),
          // Inherit the parent's audio config for the same reason as imageConfig:
          // a subagent that calls audio_generation should reach for the provider/
          // voice the parent resolved, not the tool's built-in OpenAI default.
          // Omitted when the parent had none.
          ...(execution.audioConfig && { audioConfig: execution.audioConfig }),
          // NOTE: `enableLattice` (and other parent-only launch-gate flags) is
          // intentionally omitted here - subagents / DAG children do NOT inherit
          // it. The parent's Lattice toolbelt is scoped to the parent run; a
          // child that needs Lattice must be granted it explicitly. A future PR
          // adding a sibling flag should make the same deliberate choice.
          //
          // `enableArtifacts` is the deliberate exception - see `inheritedArtifactFields` for why an
          // opt-OUT has to cross the dispatch boundary when a grant does not.
          ...inheritedArtifactFields(callerEnableArtifacts),
        };

        // Three execution modes mapped to schema state:
        //
        //   in-process (running, parentExecutionId set) - agent runs in THIS lambda
        //   sync Lambda dispatch (pending, parentExecutionId set) - dispatched lambda
        //     CAS-claims pending -> running
        //   background (pending, NO parentExecutionId, isBackgroundExecution: true,
        //     spawnedByExecutionId set) - counts independently in the cap, bills
        //     independently, and outlives the parent
        //
        // `info.willDispatchToLambda` is set by the orchestrator: true for both
        // `dispatchBackgroundAgent` and `dispatchAndPollSubagent`, false for the
        // in-process path. See `ServerSubagentOrchestrator.shouldDispatchToLambda`
        // for the heuristic that picks the path.
        const initialStatus = info.willDispatchToLambda ? 'pending' : 'running';

        const backgroundLoopFields =
          info.isBackground && (execution.loopId ?? execution.loopSpendId)
            ? backgroundChildLoopFields(execution, await readRunSpend(executionId))
            : {};
        const child = await agentExecutionRepository.create(
          info.isBackground
            ? {
                ...baseFields,
                ...backgroundLoopFields,
                status: initialStatus,
                isBackgroundExecution: true,
                spawnedByExecutionId: executionId,
              }
            : {
                ...baseFields,
                status: initialStatus,
                // Use the direct parent id when provided (grandchildren);
                // fall back to the closed-over top-level id for direct children.
                parentExecutionId: info.parentExecutionId ?? executionId,
              }
        );
        if (!info.isBackground) {
          await agentExecutionRepository.addChildExecution(info.parentExecutionId ?? executionId, child.id);
        }
        await sendWs('subagent_started', {
          executionId,
          parentExecutionId: info.parentExecutionId ?? executionId,
          childExecutionId: child.id,
          agentName: info.agentName,
          model: visibleModelId(info.model),
          thoroughness: info.thoroughness,
          maxIterations: info.maxIterations,
          isBackground: info.isBackground,
        });
        return child.id;
      },
      onStep: async ({ childExecutionId, agentName, step, iteration }) => {
        await subagentTextDeltas.flush(childExecutionId);
        const truncatedStep =
          step.content.length > MAX_STEP_CONTENT
            ? { ...step, content: step.content.slice(0, MAX_STEP_CONTENT) + '\n\n...(truncated)' }
            : step;
        await sendWs('subagent_iteration_step', {
          executionId,
          childExecutionId,
          agentName,
          iteration,
          step: truncatedStep,
        });
        await checkInProcessSubagentAccount(childExecutionId, iteration);
        await checkInProcessSubagentSpendFreeze(childExecutionId, iteration);
      },
      // Ordered, chunked forwarding lives in agentExecutor.subagentTextDelta.ts.
      onTextDelta: subagentTextDeltas.send,
      onChildProgress: async ({ childExecutionId, status }) => {
        await sendWs('subagent_progress', {
          executionId,
          childExecutionId,
          status,
        });
      },
      onComplete: async ({ childExecutionId, result }) => {
        // Only in-process subagents reach this hook - `dispatchAndPollSubagent` in
        // the orchestrator returns directly without calling `onComplete`, and
        // `dispatchBackgroundAgent` never runs to completion in this Lambda. So
        // here the child is always still `running` and we own the terminal write.
        const credits = result.completionInfo.totalCredits ?? 0;
        // In-process subagents are by definition NOT background (background always
        // dispatches), so the rollup applies - match PR 1's behaviour. A tracked result is
        // charged here and only here (`billedByTracker` keeps `onSubagentCredits` off it), and
        // before the terminal write: the orchestrator swallows a throw from this hook, so a
        // failed write must not skip the charge.
        await chargeSubagentTokens(
          {
            models,
            user: user as IUserDocument,
            organization,
            sessionId: execution.sessionId,
            questId: execution.questId,
            model: visibleModelId(result.model),
            completionInfo: result.completionInfo,
            apiKeyId: execution.apiKeyId,
            usage: subagentUsageMeta(models, result.model, result.completionInfo, logger),
          },
          logger
        );
        await agentExecutionRepository.markComplete(childExecutionId, {
          answer: result.finalAnswer,
          steps: result.steps,
          totalTokens: result.completionInfo.totalTokens,
          totalIterations: result.completionInfo.iterations,
          reachedMaxIterations: result.completionInfo.reachedMaxIterations,
          totalCredits: credits,
        });
        if (credits > 0) {
          await agentExecutionRepository.incrementCreditsUsed(executionId, credits);
        }
        await subagentTextDeltas.flush(childExecutionId);
        await sendWs('subagent_completed', {
          executionId,
          childExecutionId,
          agentName: result.agentName,
          totalCredits: credits,
          iterations: result.completionInfo.iterations ?? 0,
          finalAnswer: result.finalAnswer,
        });
      },
      onFailure: async ({ childExecutionId, error, isTimeout, partialResult }) => {
        // Symmetric with `onComplete`: only fires for in-process subagents.
        // Persist the raw error for server-side debugging, but never forward it to
        // the client - raw `Error.message` can leak internal paths, DB connection
        // info, or stack fragments. `timedOut` is a typed signal so downstream
        // consumers don't substring-match `message`.
        // A timed-out or failed subagent spent tokens until it ended; they are charged like a
        // completed run's, and before the terminal write for the same reason as `onComplete`.
        if (partialResult) {
          await chargeSubagentTokens(
            {
              models,
              user: user as IUserDocument,
              organization,
              sessionId: execution.sessionId,
              questId: execution.questId,
              model: visibleModelId(partialResult.model),
              completionInfo: partialResult.completionInfo,
              apiKeyId: execution.apiKeyId,
              usage: subagentUsageMeta(models, partialResult.model, partialResult.completionInfo, logger),
            },
            logger
          );
        }
        // Our own account abort surfaces from the orchestrator as a timeout; report it as the refusal it is.
        const accountDenial = inProcessAccountDenial;
        const timedOut = accountDenial === null && isTimeout;
        await failExecution(
          logger,
          childExecutionId,
          {
            message: accountDenial ?? error,
            timedOut,
          },
          context
        );
        const partialCredits = partialResult?.completionInfo.totalCredits ?? 0;
        if (partialCredits > 0) {
          await agentExecutionRepository.incrementCreditsUsed(executionId, partialCredits);
        }
        await subagentTextDeltas.flush(childExecutionId);
        await sendWs('subagent_failed', {
          executionId,
          childExecutionId,
          error:
            accountDenial !== null
              ? inProcessDenialReason
              : isTimeout
                ? 'Subagent timed out'
                : 'Subagent execution failed',
          isTimeout: timedOut,
          partialAnswer: timedOut ? partialResult?.finalAnswer : undefined,
        });
      },
      onLambdaDispatch: async ({ childExecutionId, subagentConfig, depth }) => {
        // Persist the agent config snapshot on the child doc - the dispatched
        // Lambda reads this to resolve the agent definition + reconstruct the agent.
        await agentExecutionRepository.setSubagentConfig(childExecutionId, subagentConfig);

        // Reuse the continuation queue with a discriminator. SQS visibility timeout
        // is 16min (> 15min Lambda) so the dispatched Lambda has a full budget. IAM
        // grant `sqs:SendMessage -> agentContinuationQueue.arn` already exists.
        await sqsClient.send(
          new SendMessageCommand({
            QueueUrl: Resource.agentContinuationQueue.url,
            MessageBody: JSON.stringify({
              kind: 'subagent_dispatch',
              childExecutionId,
              connectionId,
              // Thread delegation depth so the dispatched Lambda enforces MAX_SUBAGENT_DEPTH
              // correctly - without this the dispatched orchestrator defaults to depth=1
              // and the cap only fires 3 levels below it instead of at the right level.
              ...(depth !== undefined ? { depth } : {}),
            } satisfies SubagentDispatchPayload),
          })
        );
      },
      pollChildStatus: async childExecutionId => {
        // Lean projection - avoid loading the child's full checkpoint/steps/
        // iterationBilling on every poll tick (~15-20 ticks per very_thorough run).
        const doc = await agentExecutionRepository.getPollableStatus(childExecutionId);
        if (!doc) return null;
        const childStatus: ChildExecutionStatus = {
          status: doc.status,
          result: doc.result as ChildExecutionStatus['result'],
          error: doc.error?.message,
          abortedAt: doc.abortedAt,
        };
        return childStatus;
      },
      abortChild: async childExecutionId => {
        const child = await agentExecutionRepository.getPollableStatus(childExecutionId).catch(() => null);
        await abortChildExecution(childExecutionId, child?.status ?? 'running', logger);
      },
    };

    // Side-channel ref the orchestrator populates when the parent runs out of time
    // mid-poll on a sync Lambda-dispatched subagent. The iteration loop reads this
    // AFTER `runIteration()` returns and self-dispatches if set. NOT a thrown
    // exception: `ReActAgent.executeToolWithQueueFallback` swallows tool throws and
    // converts them to "Error: ..." observation strings.
    const handoffSignal: SubagentHandoffSignal = {};

    // Phase 4a - parallel side-channel for `coordinate_task` DAG handoff.
    const dagHandoffSignal: DagHandoffSignal = {};
    const dagDispatcher = makeDagDispatcher({
      connectionId,
      parentExecutionId: executionId,
      nodeDefaults: {
        userId: execution.userId,
        organizationId: execution.organizationId,
        sessionId: execution.sessionId,
        questId: execution.questId,
        // See baseFields above - inherited so DAG-node audit rows link to the parent's turn.
        linkedQuestId: execution.linkedQuestId,
        ...executionTurnAuth(execution),
        scopeDeniedTools: execution.scopeDeniedTools,
        disableUserIntegrations: execution.disableUserIntegrations,
        adminRoleWithheld: execution.adminRoleWithheld,
        oauthClientId: execution.oauthClientId,
        publicLakeScope: execution.publicLakeScope,
        approvedTools: approvedToolsForDispatch,
        deniedTools,
        spawnedByExecutionId: executionId,
        enableArtifacts: callerEnableArtifacts,
      },
      logger,
    });

    // Tool-internal LLM spend accrued since the last iteration was billed. Tools that
    // make their own llm.complete() call (deep_research, blog_draft, edit_file, ...)
    // report usage here via ToolContext.onToolLlmUsage; billIterationIfNeeded folds it
    // into the iteration's cost delta so nested generation isn't billed at zero (#630).
    // Priced at each tool's OWN model, so we accumulate USD directly rather than
    // re-pricing tokens at the agent model's rate. Tokens are kept for the analytics
    // usage event only - they must NOT enter `counters`/`iterationBilling`, which are
    // agent-only and summed on resume to rebuild cumulative agent cost.
    const pendingToolUsage: PendingToolUsage = {
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };

    // Whether this run may offer each delegation surface - decided from the profile's
    // denials and the session contract, and consumed below at the dependency level.
    // On a continuation the persisted-agent profile is not re-resolved (the surface-scoped
    // optimizer profile is), so fall back to the denials persisted at resolution time -
    // without this, a persisted agent's deniedTools stopped being enforced from the first
    // permission card or handoff.
    const delegation = delegationOffer({
      profileDeniedTools: orchestrationProfile?.deniedTools ?? execution.profileDeniedTools,
      session,
    });
    if (!delegation.offerDelegate || !delegation.offerDag) {
      logger.info('[Orchestration] Delegation surfaces withheld for this run', {
        offerDelegate: delegation.offerDelegate,
        offerDag: delegation.offerDag,
        profileId: orchestrationProfile?.id,
      });
    }
    // Filled in place by the materialization step below, which cannot run this early (it needs
    // `iterationIndex`). ToolBuilder stores this exact array on the ToolContext, and the knowledge
    // tools read it when INVOKED - always after materialization - so pushing into it here is what
    // lets `retrieve_knowledge_content` say "its content is already in the conversation, answer
    // from that" instead of the generic "indexing may still be in progress". Same shape as the
    // chat path's abortSignalHolder. Must be mutated in place: reassigning would not propagate.
    const inlinedAttachmentIds: string[] = [];
    const fullyInlinedAttachmentIds: string[] = [];

    const urlProvenance = new UrlProvenance();
    const toolDeps: ToolBuilderDeps = {
      urlProvenance,
      userId: execution.userId,
      user: user as IUserDocument,
      getEntitlements: () => getUserEntitlements(user),
      logger,
      thinkingVisibility,
      // The run's active account, already membership-checked at start; lake-creating tools scope to it.
      organizationId: execution.organizationId,
      // How the run was started; the key also attributes a lake write a tool drives, as on the chat doors.
      ...executionTurnAuth(execution),
      // Generic retrieval exclusion (opt-in per session) - thread it here so the agent's
      // knowledge tools honor the same exclusion as the chat path; absent it fails OPEN
      // (an excluded file leaks + gets cited). Session is resolved above at execution start.
      retrievalFilter: toRetrievalFilter(session),
      // Narrow the knowledge tools to the lake this session is FOR, same as the chat path. Without
      // it an agent delegated from a lake-scoped session searches every lake its owner can reach.
      sessionRetrievalTags: session.retrievalTags,
      // Reader opt-in consent, threaded unvetted like sessionPreauthorizedLakeIds below: the
      // ownership gate above already confirmed the session belongs to this run, so there is no
      // separate acting principal to vet against (unlike the chat path's ChatCompletionProcess,
      // which can run on someone else's session and needs vetReaderConsentDatalakeTags for that).
      sessionReaderConsentDatalakeTags: session.retrievalTags,
      // Its sidecar, and NOT optional to forward: without it an empty scope reads as "no lake
      // opinion" and the agent searches every lake its owner can reach - the opposite of what a
      // deliberate no-lake session asked for. See sessionGroundsOnNoLake.
      sessionLakeScopeExplicit: session.lakeScopeExplicit,
      sessionIncludeLibraryFiles: libraryFlagForScope(session),
      sessionKbMaxSearches: session.kbMaxSearches,
      sessionKbMaxRetrieves: session.kbMaxRetrieves,
      // Manage-but-not-member admission, threaded unvetted: the ownership gate above already
      // confirmed the session belongs to this run before this ToolBuilderDeps is built.
      sessionPreauthorizedLakeIds: session.preauthorizedLakeIds,
      followedLakeIds: await resolveRunFollowedLakeIds(execution, logger),
      // `suppressLakeArms` is deliberately NOT threaded, and the reason is worth stating because the
      // obvious one is wrong: it is not a session field. `personalCorpusOnly` is computed per TURN by
      // ChatCompletionProcess from an attachment read plus a lake-reachability probe, neither of which
      // this surface performs - so there is nothing here to forward. Giving a delegated agent the same
      // suppression means running that predicate on this surface, which is real work rather than a
      // passthrough. Until then an agent delegated from a personal-corpus session searches the
      // caller's lakes; it is bounded by that caller's own entitlements, never another tenant's.
      inlinedAttachmentIds,
      attachedFileIds: attachedFileIdsForRun(execution, runSessionKnowledgeIds(execution, session.knowledgeIds)),
      fullyInlinedAttachmentIds,
      onToolLlmUsage: usage => addToolUsage(pendingToolUsage, usage),
      // The `decide` tool's seam: same runner, hold and retry as the public route, attributed to
      // the agent surface, preserving the run's principal and active billing account.
      decide: params => runDecisionTool({ ...params, source: 'agent' }),
      db: {
        // usageEvents is deliberately absent: onToolLlmUsage already folds tool COGS into the
        // agent_execution event (billIteration), so wiring it would make
        // recordToolOperationalUsage also write an 'operations' event and double-count costUsd.
        // Side effect: search_knowledge_base's 'embedding' events (not folded) also no-op here.
        apiKeys: apiKeyRepository,
        adminSettings: adminSettingsRepository,
        fabfiles: fabFileRepository,
        fabfilechunks: fabFileChunkRepository,
        // A tool that re-reads the owner by id must see the role withheld above, not the stored one.
        users: execution.adminRoleWithheld ? ownerWithheldUsers(execution.userId, userRepository) : userRepository,
        projects: projectRepository,
        dataLakes: dataLakeRepository,
        dataLakeAccessGrants: dataLakeAccessGrantRepository,
        spaceMembership: lakeSpaceMembership,
        fallbackLakeSettings: fallbackLakeSettingsRepository,
        // Lattice tools persist models to Mongo and reload them by ObjectId on
        // subsequent calls (add_entity / set_value / query). Without this
        // adapter they fall back to an in-memory id that fails the ObjectId
        // guard, silently breaking the create->populate->query chain. Required
        // for the `enableLattice` tools registered below to actually work.
        latticeModels: latticeModelRepository,
        // Audit trail for images blocked by the image_generation/edit_image tools'
        // moderation gate. The gate itself is unconditional (constructed
        // inline in the tool) - this only wires the incident record, not the block.
        imageModerationIncidents,
        organizations: organizationRepository,
        lakeAccessEvents: lakeAccessEventRepository,
        scopedSettings: scopedSettingsRepository,
        ...lakeWriteToolDb,
        // Without this the image_generation/edit_image tools' recordGeneratedImages() silently
        // no-ops for every agent-mode run: context.db.sessions was undefined here, so an agent
        // session's imageCount never moved even though the tools ran and the images landed on
        // the Quest via persistRunAsQuest. `quests` + `findAllByIds` are edit_image's owner lookup for
        // generated-image keys (resolveOwnedGeneratedImageUrl); without them those keys are refused.
        sessions: {
          incrementImageCount: sessionRepository.incrementImageCount.bind(sessionRepository),
          findAllByIds: sessionRepository.findAllByIds.bind(sessionRepository),
        },
        quests: questRepository,
      },
      sessionRepository: sessionRepository,
      storage: getFilesStorage(),
      imageGenerateStorage: getGeneratedImageStorage(),
      imageProcessorLambdaName: Resource.ImageProcessor.name,
      llm,
      model: agentModel,
      // current_model_details reports the requested model, never the substitute, as on the chat path.
      servingModel: modelInfo ? { current: modelInfo } : undefined,
      // Tools that run on `model` (blog_draft, jupyter_notebook) record the requested id, as on the chat path.
      toLedgerModel: visibleModelId,
      precomputed: {
        adminSettingsEnforceCredits: false, // Agent executor handles billing per-iteration, not per-tool
        models,
      },
      subagentModels: shadowSettings && runModelInfo ? [runModelInfo] : runnableModels,
      substituteIdentity: shadowModelInfo
        ? {
            substituteId: shadowModelInfo.id,
            identityId: execution.model,
            displayName: modelInfo?.name,
            chargedModel: modelInfo,
          }
        : undefined,
      apiKeyTable: apiKeyTable as ApiKeyTable,
      // The delegation tools are injected as OBJECTS keyed on these two deps, never on
      // `enabledTools` names (issue #1829), so a profile that denies them - the optimizer
      // profile denies both to keep its loop single-agent - or a session whose
      // disableUserIntegrations promises no delegation, is enforced HERE or nowhere.
      // Observed before this gate: an optimizer run registered delegate_to_agent and
      // coordinate_task against its own profile's deniedTools. The `agentStore` local
      // stays intact above for exclusive-MCP resolution; only the injection key is
      // withheld - the same shape the chat path uses (`agentStore: undefined` in
      // ChatCompletionProcess) and `agentExecutor.latticeTools` uses for its pool.
      agentStore: delegation.offerDelegate ? agentStore : undefined,
      getRemainingTimeMs: () => context.getRemainingTimeInMillis(),
      handoffSignal,
      dagHandoffSignal,
      dagDispatcher: delegation.offerDag ? dagDispatcher : undefined,
      getCurrentExecutionId: () => executionId,
      // In-process delegate_to_agent/coordinate_task have no pre-flight reservation of
      // their own (unlike ChatCompletionProcess), so without this a member who crosses
      // the cap mid-invocation - after the entry gate above already passed for this
      // wake - could still delegate a subagent's full iteration budget in-process for
      // free. See `buildInProcessCreditCapCheck` for why this re-fetches rather than
      // reusing the `organization` snapshot captured at the top of this invocation.
      checkMemberCreditCap: buildInProcessCreditCapCheck(
        organizationRepository,
        execution.organizationId,
        execution.userId
      ),
      // In-process subagents skip `processSubagentDispatch`'s balance admission, and the loop's
      // per-iteration gate only runs between this run's own iterations.
      checkInsufficientCredits: buildInProcessBalanceCheck(enforceCredits, models, () =>
        readPayerBalance({ organizationId: organization?.id, userId: (user as IUserDocument).id })
      ),
      // In-process children are classified against this run's own lists.
      toolPermissions: { approvedTools, deniedTools },
      // In-process children admit their model like a dispatched child does (processSubagentDispatch).
      modelAdmission,
    };

    // Accumulate filenames of images generated by tools during the run. Unlike the
    // classic chat path - which mutates `quest.images` live via applyQuestStatusChanges -
    // the agent path never had a quest to accrete into, so generated images were dropped
    // entirely (prod session 6a41abae...: 4 images generated, 0 persisted, user saw none).
    // We collect them here and write them onto the Quest in persistRunAsQuest so the inline
    // "image 1 of N" grid renders just like classic chat after the run completes.
    const generatedImages: string[] = [];

    // Per-turn retrieval outcome, accumulated the same way generatedImages is above: the agent
    // path has no live quest to accrete onto during the run, so tool calls' retrieval writes are
    // merged here (same OR/worst-of policy as classic chat's applyQuestStatusChanges) and flushed
    // through persistRunAsQuest once the run completes (#1867).
    let retrievalSummary: RetrievalSummary | undefined;

    // UI side-effects a tool emitted (e.g. optimizer console populate). The chat path
    // collects these on quest.uiSideEffects via its onUiSideEffect callback; the agent
    // path never supplied one, so they were silently dropped. `pendingSideEffects` buffers
    // the current tool call's effects until the observation step streams (drain-on-observation
    // in streamStep, 1:1 with the tool result); `allSideEffects` accumulates the whole run for
    // persistRunAsQuest so a reload can replay them non-destructively.
    let pendingSideEffects: { type: string; payload: unknown }[] = [];
    const allSideEffects: { type: string; payload: unknown }[] = [];

    const runQuestId = resolveExecutionQuestId({
      startPayloadQuestId: startPayload?.questId,
      executionLinkedQuestId: execution.linkedQuestId,
    });

    const toolCallbacks: ToolBuilderCallbacks = {
      onStatusUpdate: async (changes, status) => {
        if (changes?.images?.length) {
          for (const img of changes.images) {
            if (!generatedImages.includes(img)) generatedImages.push(img);
          }
        }
        // In-process subagents share these callbacks, so their clips and songs land here too.
        await publishRunGenerationJobs({
          jobs: changes?.generationJobs,
          questId: runQuestId,
          executionId,
          questRepository,
          sendWs,
          logger,
        });
        if (changes?.promptMeta?.retrieval) {
          retrievalSummary = mergeRetrievalSummary(retrievalSummary, changes.promptMeta.retrieval);
        }
        if (status) {
          await sendWs('progress', { executionId, status });
        }
      },
      onToolStart: async (toolName, data) => {
        // Agent mode bills LLM tokens per-iteration; a generative tool's provider media
        // cost (image USD) is NOT LLM spend, so classic chat's per-tool
        // toolCreditsMap drain never runs here. Fold the media USD into the same
        // per-iteration bucket (`pendingToolUsage.costUsd`) that `onToolLlmUsage` feeds, so
        // `billIteration` charges it on the existing agent rail - otherwise agent-mode
        // generation is free. Images settle at finish (see onToolFinish), so a failed
        // call is never billed. The phase->tool routing + `usd > 0` guard live in the billing
        // module so they are covered by agentExecutor.billing.test.ts.
        // processSubagentDispatch folds the same way but settles once per run.
        foldGeneratedMediaUsd({
          phase: 'start',
          toolName,
          data,
          models,
          pending: pendingToolUsage,
          estimateUsd: estimateGeneratedMediaUsd,
          onError: err =>
            logger.warn(`[agentExecutor] failed to estimate ${toolName} media cost; not billed this iteration`, {
              err,
            }),
        });
      },
      onToolFinish: async (toolName, data) => {
        // Settle image media cost on delivery (see onToolStart for the rail rationale):
        // the tools' failure paths return before onFinish, so an undelivered image is
        // never billed. Charged into the current iteration's pendingToolUsage.
        foldGeneratedMediaUsd({
          phase: 'finish',
          toolName,
          data,
          models,
          pending: pendingToolUsage,
          estimateUsd: estimateGeneratedMediaUsd,
          onError: err =>
            logger.warn(`[agentExecutor] failed to estimate ${toolName} media cost; not billed this iteration`, {
              err,
            }),
        });
      },
      onUiSideEffect: async sideEffect => {
        // Fires inside the wrapped toolFn (sharedToolBuilder extraction), i.e. between the
        // action and observation emits for this tool call. Buffer here; streamStep drains it
        // onto the observation iteration_step so the effect streams live with its tool result.
        pendingSideEffects.push(sideEffect);
        allSideEffects.push(sideEffect);
      },
      onPendingAction: action =>
        publishRunPendingAction({
          executionId,
          questId: runQuestId,
          action,
          questRepository,
          sendWs,
          logger,
          approvalPush: {
            userId: execution.userId,
            sessionId: execution.sessionId,
            sessionDeepLink,
            publish: event => publishPushNotification(event, logger),
          },
        }),
      sessionId: execution.sessionId,
      questId: runQuestId,
      // Only spend no tracker bills reaches here: an in-process subagent whose `tracker.onStart`
      // failed, so it ran untracked, or such a run's failure (see `reportSubagentCredits`).
      onSubagentCredits: async (credits, meta) => {
        await chargeSubagentTokens(
          {
            models,
            user: user as IUserDocument,
            organization,
            sessionId: execution.sessionId,
            questId: execution.questId,
            model: meta?.model ? visibleModelId(meta.model) : resolvedModelId,
            completionInfo: {
              totalCredits: credits,
              totalInputTokens: meta?.inputTokens ?? 0,
              totalOutputTokens: meta?.outputTokens ?? 0,
              totalCacheReadTokens: meta?.cacheReadTokens,
              totalCacheWriteTokens: meta?.cacheWriteTokens,
            },
            apiKeyId: execution.apiKeyId,
            usage: meta,
          },
          logger
        );
        await agentExecutionRepository
          .incrementCreditsUsed(executionId, credits)
          .catch(err =>
            logger.warn('[Credits] failed to roll an untracked subagent spend into the run total', { err })
          );
      },
      onSubagentStatusUpdate: async status => {
        await sendWs('progress', { executionId, status });
      },
      subagentTracker,
    };

    // Chat-native missions: create_mission / mission_status are ALWAYS exposed
    // so "@Cerebo do X weekly" works in chat - including for agents with an
    // empty toolbelt. buildSharedTools only surfaces tools named in
    // enabledTools, so the mission names must be appended even when the agent
    // enabled none of its own (the old `?.length` guard silently dropped them).
    //
    // For new executions, the orchestration profile supplies the
    // default `enabledTools` when the payload doesn't pin them - that's how
    // the agentless path (Agent-mode toggle / `@agent` literal trigger) ends
    // up with a non-empty toolbelt instead of mission-tools only.
    //
    // A directed session (Studio Direct) gets the director tools on every turn, whatever the send picked.
    const directedSession = { productionCompositionId: session.productionCompositionId, apiKeyId: execution.apiKeyId };
    const profileEnabledTools = withDirectedSessionTools(
      resolveInvocationEnabledTools({
        isNewExecution,
        persistedEnabledTools: execution.resolvedEnabledTools,
        persistedProfileDeniedTools: execution.profileDeniedTools,
        payloadEnabledTools: startPayload?.enabledTools,
        payloadIsAmbient: startPayload?.enabledToolsAreAmbient,
        profile: orchestrationProfile,
        hasApprover: hasApprover(execution.connectionId),
      }),
      directedSession
    );
    if (isNewExecution) {
      await agentExecutionRepository.persistResolvedEnabledTools(executionId, profileEnabledTools);
    }

    // Lattice parity with chat_completion. Mirrors
    // `ChatCompletionProcess`'s `enableLattice` consumption: append the Lattice
    // tool names so the ReAct loop can offload structured data into a queryable
    // model instead of bloating the context window. The flag is read from the
    // start payload on new executions and from the persisted doc on
    // continuations - the tool list is rebuilt on every Lambda invocation, so
    // the flag must be re-resolved each time or Lattice would silently vanish
    // after the first handoff. Unlike `b4mTools`, Lattice definitions aren't in
    // the default resolvable map, so they're also merged into `externalTools`.
    // The resolution lives in `resolveLatticeTools` so it stays unit-tested.
    const { latticeEnabledTools, latticeExternalTools } = resolveLatticeTools({
      startPayloadEnableLattice: startPayload?.enableLattice,
      executionEnableLattice: execution.enableLattice,
    });
    // Loop runs get the loop_ticket_* and directive tools, appended like Lattice; see
    // agentExecutor.loopTicketTools.ts and agentExecutor.loopDirectiveTools.ts.
    const loopsEnabled = execution.loopId
      ? (await adminSettingsRepository.getSettingsValue('EnableLoops')) === true
      : false;
    const { loopTicketEnabledTools, loopTicketExternalTools } = await resolveLoopTicketTools({
      loopId: execution.loopId,
      loopsEnabled,
      userId: execution.userId,
      executionId,
    });
    const { loopDirectiveEnabledTools, loopDirectiveExternalTools } = await resolveLoopDirectiveTools({
      loopId: execution.loopId,
      loopsEnabled,
      userId: execution.userId,
      executionId,
    });

    // The production tools drive the same capped image, video and music jobs, so they need those configs even
    // when the toolbelt does not name the plain media tools (the media tools are offered only when named).
    const productionDeps = getAgentProductionToolConfigDeps(logger);
    const productionToolsEnabled = await productionToolsOpen(
      {
        user: user as IUserDocument,
        apiKeyId: execution.apiKeyId,
        questId: runQuestId,
        toolEnabled: PRODUCTION_TOOL_NAMES.some(name => profileEnabledTools.includes(name)),
      },
      productionDeps
    );
    const imageJobConfig = await buildAgentImageToolConfig(
      {
        userId: execution.userId,
        organizationId: execution.organizationId,
        apiKeyId: execution.apiKeyId,
        questId: runQuestId,
        selection: execution.imageConfig,
        toolEnabled:
          productionToolsEnabled ||
          profileEnabledTools.includes('image_generation') ||
          profileEnabledTools.includes('edit_image'),
      },
      getAgentImageToolConfigDeps(logger)
    );
    const videoConfig = await buildAgentVideoToolConfig(
      {
        userId: execution.userId,
        organizationId: execution.organizationId,
        apiKeyId: execution.apiKeyId,
        questId: runQuestId,
        toolEnabled: productionToolsEnabled || profileEnabledTools.includes('video_generation'),
      },
      getAgentVideoToolConfigDeps(logger)
    );
    const musicConfig = await buildAgentMusicToolConfig(
      {
        userId: execution.userId,
        organizationId: execution.organizationId,
        apiKeyId: execution.apiKeyId,
        questId: runQuestId,
        toolEnabled: productionToolsEnabled || profileEnabledTools.includes('music_generation'),
      },
      getAgentMusicToolConfigDeps(logger)
    );
    const audioJobs = await buildAgentAudioToolJobs(
      {
        userId: execution.userId,
        organizationId: execution.organizationId,
        apiKeyId: execution.apiKeyId,
        questId: runQuestId,
        toolEnabled: productionToolsEnabled || profileEnabledTools.includes('audio_generation'),
      },
      getAgentAudioToolJobsDeps(logger)
    );
    const productionConfig = await buildAgentProductionToolConfig(
      {
        user: user as IUserDocument,
        apiKeyId: execution.apiKeyId,
        questId: runQuestId,
        toolEnabled: productionToolsEnabled,
        image: imageJobConfig,
        video: videoConfig,
        music: musicConfig,
        imageSelection: execution.imageConfig,
        audioSettings: execution.audioConfig,
        audioJobs,
      },
      productionDeps
    );

    const subagentToolConfig = buildSubagentToolConfig({
      model: agentModel,
      // An OpenAI key swaps the analysis model; restricted users keep their own.
      apiKeyTable: shadowSettings ? undefined : (apiKeyTable as ApiKeyTable),
      imageConfig: execution.imageConfig,
      audioConfig: execution.audioConfig,
      audioJobs,
      imageJobConfig,
      videoConfig,
      musicConfig,
      productionConfig,
      imageUrlSigningSecret: signingKey('search-image-url'),
    });

    // Lattice opt-in pool for delegated subagents. Built UNCONDITIONALLY (unlike
    // the parent's own Lattice toolbelt above, which is gated on `enableLattice`)
    // and threaded to `delegate_to_agent` / `coordinate_task` via `optInTools`. A
    // subagent whose IAgent `allowedTools` names `lattice_*` then gets Lattice
    // even when the parent run didn't enable it — and Lattice never leaks into the
    // parent's own toolbelt because this pool is kept out of `tools`. See
    // `buildSubagentLatticeToolPool` and `ServerOrchestratorDeps.optInTools`.
    //
    // The pool is granted from a subagent's own `allowedTools`, so it never passes through this
    // run's `enabledTools` filter above - the session denials have to travel with it.
    const subagentLatticeTools = buildSubagentLatticeToolPool(
      toolDeps,
      toolCallbacks,
      subagentToolConfig,
      toolAvailability,
      sessionDeniedTools(session)
    );

    // Durable plan ledger: ONE state object, rehydrated from the persisted execution so contributed
    // tool-map guards keep their run state across a continuation Lambda. Seeded only from the persisted
    // ledger (see rehydrateOptiPlanState); ridden on the checkpoint writes below for continuation durability.
    const optiPlanState = rehydrateOptiPlanState(execution.optiPlanState);
    // Tool-map guards come only from contributions registered in agentExecutor.agentExtensions.ts;
    // they receive the one ledger above as runState.
    const guardedPremiumTools = executorAgentExtensions.applyToolMapGuards(premiumLlmTools, {
      executionId,
      logger,
      surface: session.surface,
      runState: optiPlanState,
    });

    // Dedupe: a caller may already have enabled create_mission/mission_status;
    // a raw append would make buildSharedTools wrap the same tool twice.
    // Named rather than inlined because the `[ATTACHED FILES]` preamble below has to know
    // whether this run can actually read a file - buildSharedTools only surfaces tools named
    // here, so this array IS the run's toolbelt.
    //
    // The session's tool contract is applied LAST so it wins over the profile, the start payload,
    // and the unconditional mission/lattice appends above - the same precedence
    // `chat_completion` gives it. See `agentExecutor.sessionToolPolicy.ts` for why
    // `session.enabledTools` is deliberately not unioned here.
    const resolvedToolNames = applySessionToolPolicy({
      toolNames: [
        ...new Set([
          ...profileEnabledTools,
          ...MISSION_CHAT_TOOL_NAMES,
          ...latticeEnabledTools,
          ...loopTicketEnabledTools,
          ...loopDirectiveEnabledTools,
        ]),
      ],
      session,
      profileDeniedTools: orchestrationProfile?.deniedTools ?? execution.profileDeniedTools,
      hasAttachments: runHasAttachments(execution, runSessionKnowledgeIds(execution, session.knowledgeIds)),
      scopeDeniedTools: execution.scopeDeniedTools,
      logger,
    });

    const builtTools = buildSharedTools({ ...toolDeps, optInTools: subagentLatticeTools }, toolCallbacks, {
      enabledTools: resolvedToolNames,
      getAbortSignal: () => accountAbortController.signal,
      // applySessionToolPolicy above subtracts these from the NATIVE names only; MCP tools are
      // merged inside buildSharedTools after that filter, so the denylist has to travel with them
      // to reach a `server__tool` id. The chat path gets this from its own post-build pass.
      //
      // The profile's own denials ride along for the same reason: applySessionToolPolicy applies
      // them to `toolNames`, which MCP tools never pass through, so a profile that denies
      // `atlassian__jira_create_issue` could not reach it either. Both sets are pure subtraction,
      // so unioning them cannot widen what this agent is offered.
      orgToolPolicy: orgModelPolicy,
      contributedToolNames: premiumLlmToolNames,
      sessionDisabledTools: mcpSessionDisabledTools(
        sessionDeniedTools(session),
        orchestrationProfile?.deniedTools,
        execution.profileDeniedTools
      ),
      externalTools: {
        ...guardedPremiumTools,
        ...missionChatTools,
        ...latticeExternalTools,
        ...loopTicketExternalTools,
        ...loopDirectiveExternalTools,
      },
      config: subagentToolConfig,
      mcpToolsByServer,
      agentOnlyMcpServers,
      // Additive to, not a replacement for, the profile's allowedTools gating: that already narrowed
      // `enabledTools` upstream (pickEffectiveEnabledTools -> resolvedToolNames), and this drops
      // whatever survived that has no working key. A tool must be both allowed AND offerable.
      toolAvailability,
    });
    if (!builtTools) throw new Error('Failed to build tools');
    const tools = withOrgToolPolicy(builtTools, organization, logger);

    // Log the tool list seen by the parent agent on each invocation. Cheap +
    // CloudWatch-greppable, lets ops verify which tools (e.g.
    // `coordinate_task`, `delegate_to_agent`) are actually registered without
    // adding runtime instrumentation. Skip if there are no tools (defensive).
    if (tools.length > 0) {
      logger.info('[AgentExecutor] Registered tools', {
        toolNames: tools.map(t => t.toolSchema?.name).filter(Boolean),
        count: tools.length,
        hasCoordinateTask: tools.some(t => t.toolSchema?.name === 'coordinate_task'),
        agentOnlyMcpServers,
      });
    }

    // Artifact-emission parity with chat completions. When the admin
    // `EnableArtifacts` setting is on, inject the SAME guidance chat injects
    // (`ArtifactEmissionPrompt`, falling back to the built-in
    // `ARTIFACT_EMISSION_PROMPT`) so the agent wraps chart/code/HTML/SVG/Mermaid
    // output in `<artifact>` tags in its final answer - which the existing client
    // machinery renders as a card and durably persists, no client change needed.
    //
    // Resolved only on NEW executions: continuations already carry the composed
    // system message in the checkpoint (messages[0]), same as `personaPrompt`.
    // The gate is re-resolved on every invocation (new + continuation) because
    // the DAG bubble-up at persist-time gates on it too, and reading it here
    // avoids a second settings round-trip further down.
    //
    // Admin setting AND the caller's request flag, via the same resolver the chat pipeline uses - so
    // an opt-out is honoured on an autonomous run too, where no human is reading each turn. See
    // `packages/server-utils/src/utils/artifactGate.ts` for the start-payload/doc precedence.
    const enableArtifacts = resolveAgentArtifactGate({
      adminEnableArtifacts: await adminSettingsRepository.getSettingsValue('EnableArtifacts'),
      startPayloadEnableArtifacts: startPayload?.enableArtifacts,
      executionEnableArtifacts: execution.enableArtifacts,
    });
    const artifactEmissionPrompt = await resolveAgentArtifactEmissionPrompt({
      artifactsEnabled: enableArtifacts,
      isNewExecution,
      ...agentArtifactPromptReaders(user, logger),
    });

    // Each agent round's output is capped at what the payer can afford; the loop below turns the
    // cap on for the iterations the credit gate checks.
    let roundCapActive = false;
    const capsRounds = await capsRoundOutput({
      enforceCredits: enforceCredits && Boolean(modelInfo),
      billedToOrganization: Boolean(organization),
      readHasPaidPlan: async () => (await getUserEntitlements(user)).includes(PAID_PLAN_ENTITLEMENT_KEY),
    });
    const agentLlm =
      capsRounds && modelInfo
        ? capAgentRoundOutput(llm, {
            modelInfo,
            readBalance: () => readPayerBalance({ userId: (user as IUserDocument).id }),
            lastInputTokens: () => lastInputTokens,
            isActive: () => roundCapActive,
            logger,
          })
        : llm;

    // Create or restore ReActAgent. Runtime knobs come from `buildReActAgentRuntimeConfig`,
    // which leaves unset values out so the agent's defaults apply.
    const agent = new ReActAgent({
      userId: execution.userId,
      logger,
      llm: agentLlm,
      model: agentModel,
      ...(shadowModelInfo ? { modelIdentityId: execution.model, modelDisplayName: modelInfo?.name } : {}),
      tools,
      // Persona injection. Prepended to the ReAct prompt
      // so an Agent-mode run speaks in the configured agent's personality.
      // Resolved only on new executions; on continuations the persona is already
      // baked into the checkpointed system message (messages[0]), so it carries
      // forward without re-resolving the profile.
      ...(orchestrationProfile?.systemPrompt && { personaPrompt: orchestrationProfile.systemPrompt }),
      // Appended after persona/base in getSystemPrompt(); undefined on
      // continuations (baked into the checkpoint) and when artifacts are off.
      ...(artifactEmissionPrompt && { artifactEmissionPrompt }),
      ...buildReActAgentRuntimeConfig(execution, runModelInfo),
      thinkingVisibility,
      modelBackend: modelInfo?.backend,
      modelAdapterFamily: modelInfo?.adapterFamily,
    });

    // Restore from checkpoint if continuing
    if (!isNewExecution && execution.checkpoint) {
      agent.fromCheckpoint(execution.checkpoint as AgentCheckpoint);
      urlProvenance.recordMessages((execution.checkpoint as AgentCheckpoint).messages ?? []);
      logger.info('[Checkpoint] Restored agent from checkpoint', {
        iteration: (execution.checkpoint as AgentCheckpoint).iteration,
      });
    }

    // Stream each step (thought / action / observation / final_answer) the
    // moment the agent emits it, instead of waiting for runIteration() to
    // return and sending only the trailing step. Without this, a long
    // tool call (e.g. delegate_to_agent) makes the UI look frozen until the
    // observation lands - the CLI subscribes to the same events for the same
    // reason (packages/cli/src/commands/headlessCommand.ts). EventEmitter dispatch
    // is synchronous; fire-and-forget the WS send so a slow socket can't stall
    // the iteration loop.
    const streamStep = (step: AgentStep) => {
      // Attach any UI side-effects the just-finished tool call emitted. Extraction
      // fires between the action and observation emits, so at observation-emit time
      // the buffer holds exactly this tool call's effects. Drain on observation to
      // keep a 1:1 association and empty the buffer for the next call.
      const drainedSideEffects = step.type === 'observation' ? pendingSideEffects : [];
      if (drainedSideEffects.length) pendingSideEffects = [];
      void sendWs('iteration_step', {
        executionId,
        // `getIteration()` reflects the agent's internal counter, which is
        // incremented at the start of each `runIteration()` call - so for steps
        // emitted during iteration N (1-indexed), this reports N. We subtract 1
        // to match the existing 0-indexed `iteration` field on the wire.
        iteration: Math.max(0, agent.getIteration() - 1),
        step,
        isComplete: false,
        ...(drainedSideEffects.length ? { uiSideEffects: drainedSideEffects } : {}),
      });
      // Persist in-flight steps so a mid-iteration refresh sees them on
      // reconnect. Without this, `checkpoint.steps` is only written when
      // `runIteration()` returns (the boundary `updateCheckpoint` below) -
      // for long tool calls (notably `delegate_to_agent` to an in-process
      // subagent that runs for minutes), a hard refresh in that window left
      // the persisted state empty and `handleReconnect` shipped no steps,
      // stranding the post-refresh UI on the rotating "Considering
      // approaches..." placeholder for the duration.
      //
      // Fire-and-forget for the same reason the WS send is: a slow DB write
      // must not stall the iteration loop. The boundary `updateCheckpoint`
      // remains the source of truth for Lambda continuation (it re-
      // serializes `messages` + token counters atomically); this in-flight
      // write only touches `checkpoint.steps` via dot-path `$set`.
      //
      // Skip `final_answer` - `runIteration()` returns almost immediately
      // after emitting it, so the boundary `updateCheckpoint` covers the
      // same step data. Firing here would be redundant and opens a narrow
      // race window where a delayed in-flight write could land *after* the
      // boundary write and overwrite `checkpoint.steps` with a stale
      // snapshot.
      if (step.type !== 'final_answer') {
        inflightSteps.persist(agent.getSteps());
      }
    };
    agent.on('thought', streamStep);
    agent.on('action', streamStep);
    agent.on('observation', streamStep);
    agent.on('final_answer', streamStep);
    // Forward the top-level agent's streaming token deltas so the console renders the
    // agent's reasoning/narration and final answer live within each iteration, instead of
    // the whole step landing at once after a long generation (a decompose turn is ~40s).
    // Mirrors the subagent `onTextDelta` path. Chunk to stay under the API Gateway frame
    // limit; fire-and-forget so a slow WS send can't stall the loop. The emitted
    // `iteration` matches the `iteration_step` wire index, so the client clears its
    // per-iteration buffer when the terminal step lands.
    // Serialize the delta sends through a promise chain. `sendWs` -> API Gateway
    // postToConnection is a separate async call per frame; firing them concurrently
    // (fire-and-forget) lets frames arrive out of order and scramble the live text.
    // Chaining makes each frame await the previous, preserving token order, while the
    // listener stays non-blocking to the agent loop (we never await the chain here).
    let textDeltaSendChain: Promise<unknown> = Promise.resolve();
    agent.on('text_delta', ({ delta, iteration }: { delta: string; iteration: number }) => {
      for (let offset = 0; offset < delta.length; offset += MAX_STEP_CONTENT) {
        const chunk = delta.slice(offset, offset + MAX_STEP_CONTENT);
        textDeltaSendChain = textDeltaSendChain
          .then(() => sendWs('agent_text_delta', { executionId, iteration, delta: chunk }))
          .catch(() => {});
      }
    });

    // Set up timeout watchdog
    const deadlineMs = context.getRemainingTimeInMillis() - TIMEOUT_BUFFER_MS;
    const startTime = Date.now();
    // The orchestration profile supplies the iteration ceiling default
    // when the payload doesn't pin one - agentless dispatches (Agent-mode
    // toggle path) land on the profile's `defaultThoroughness` ceiling rather
    // than the legacy 25-iteration fallback.
    let maxIterations = orchestrationProfile
      ? pickEffectiveMaxIterations(startPayload?.maxIterations, orchestrationProfile)
      : (startPayload?.maxIterations ?? 25);
    // Preserved before the aggregation-wake clamp below can shrink `maxIterations` for
    // this invocation - the truncation message must report the run's real configured
    // ceiling, not the one-iteration grace grant, or the number and the "send a
    // follow-up" advice are both wrong (a follow-up hits the same cap gate again).
    const configuredMaxIterations = maxIterations;

    // Track cumulative usage for delta-based billing.
    // Token counts in iterationBilling are stored as per-iteration deltas, so
    // summing them gives the cumulative-since-start figure. `cumulativeCost`
    // must be in USD to match what `billIteration` prices - re-price it from the
    // persisted per-iteration tokens (reseedCounters) rather than summing `billing.credits`
    // (which is in credits, not USD; a prior bug had the loop summing credits
    // into a USD-typed counter, which made every iteration after a Lambda
    // re-invoke compute a negative costDelta and silently skip billing).
    //
    // Bundled into a single `counters` object so the in-place mutation
    // performed by `billIterationIfNeeded` is visible at the call site
    // (you pass `counters`, the helper mutates its fields). Five loose
    // `let` variables would have the same semantics but the contract
    // would be invisible to a reader.
    const counters = reseedCounters(isNewExecution ? [] : execution.iterationBilling, runModelInfo);

    // Bill the iteration that just ran. Centralised so all code paths
    // downstream of `runIteration` see a consistent "iteration N has been
    // billed" invariant - see the call site at the top of the loop body
    // for the ordering rationale.
    //
    // Both `iterationIndex` and `counters` are passed explicitly rather
    // than captured via closure so the helper's I/O contract is visible
    // at the call site (it reads `counters` and mutates them in place as
    // billing advances). The closure still captures immutable references
    // (`modelInfo`, `executionId`, `execution`, `user`, etc.) since those
    // are fixed for the lifetime of the Lambda invocation.
    const billIterationIfNeeded = async (
      iterationIndex: number,
      checkpoint: BillingCheckpoint,
      counters: BillingCounters
    ) => {
      if (!modelInfo || !runModelInfo) return;
      // Capture the narrowed value so the effect closures below carry a
      // non-undefined `ModelInfo` type (control-flow narrowing of the outer
      // `const` doesn't always survive into nested closures).
      const resolvedModelInfo = runModelInfo;
      const requestedBackend = modelInfo.backend;
      // Summed from the usage events billIteration emits, then added to the daily counter once it returns.
      let iterationTokens = 0;
      // Snapshot-and-clear the tool-internal LLM spend accrued this iteration (#630) so a
      // repeat call can't double-count it. The agent cost delta and this are both >= 0, so
      // any iteration carrying tool spend is always billable; `billIteration` folds the USD
      // into the charge + analytics event while the resume-critical iterationBilling record
      // stays agent-only.
      const toolUsage = takeToolUsage(pendingToolUsage);
      // The fixed billing context (user, org, session, db wiring, WS wire
      // convention) is bound into each effect closure; `billIteration` only
      // decides the amounts and advances `counters` in place. See
      // `agentExecutor.billing.ts` for the delta math + #657 guard.
      await billIteration({
        iterationIndex,
        checkpoint,
        counters,
        modelInfo: resolvedModelInfo,
        chargedModelInfo: shadowModelInfo ? modelInfo : undefined,
        toolUsage,
        model: execution.model,
        startTime,
        effects: {
          usdToCredits: usdToCreditsStochastic,
          now: () => Date.now(),
          logGuardTrip: ({ requestInputTokens, contextWindow }) =>
            logger.error(
              "[agentExecutor] a request's input tokens exceed the model context window; skipping charge to avoid over-billing (#657)",
              {
                executionId,
                sessionId: execution.sessionId,
                model: execution.model,
                requestInputTokens,
                contextWindow,
              }
            ),
          logNegativeDelta: details =>
            logger.warn('[agentExecutor] negative agent iteration cost delta', {
              executionId,
              sessionId: execution.sessionId,
              model: execution.model,
              iterationIndex,
              ...details,
            }),
          logTurnsFallback: details =>
            logger.warn(
              '[agentExecutor] checkpoint turns do not reconcile with its totals; pricing the delta as one request',
              {
                executionId,
                sessionId: execution.sessionId,
                model: execution.model,
                iterationIndex,
                ...details,
              }
            ),
          deductCredits: async ({ credits, inputTokens, outputTokens }) => {
            await creditService.deductCreditsWithOrgSupport(
              {
                type: 'text_generation_usage',
                user: user as IUserDocument,
                organization,
                credits,
                sessionId: execution.sessionId,
                questId: execution.questId,
                model: execution.model,
                inputTokens,
                outputTokens,
                apiKeyId: execution.apiKeyId,
              },
              {
                db: {
                  creditTransactions: creditTransactionRepository,
                  users: userRepository,
                  organizations: organizationRepository,
                },
              }
            );
            await recordKeySpendSafely(execution.apiKeyId, credits, keySpendMeterDb, logger);
          },
          recordUsageEvent: event => {
            usageEventRepository
              .record({
                requestId: execution.questId || executionId,
                userId: execution.userId,
                ownerId: organization ? organization.id : (user as IUserDocument).id,
                ownerType: organization ? CreditHolderType.Organization : CreditHolderType.User,
                sessionId: execution.sessionId,
                feature: 'agent_execution',
                provider: requestedBackend,
                model: execution.model,
                ...executedModelFields({ id: execution.model, backend: requestedBackend }, shadowModelInfo),
                ...event,
              })
              .catch(err => logger.warn('Failed to record usage event', { err }));
            iterationTokens +=
              event.inputTokens + event.outputTokens + event.cachedInputTokens + event.cacheWriteTokens;
          },
          addIterationBilling: billing => agentExecutionRepository.addIterationBilling(executionId, billing),
          sendProgress: async (creditsUsed, iterIndex) => {
            await sendWs('progress', {
              executionId,
              creditsUsed,
              // 0-indexed wire convention (matches `permission_request` and the
              // per-step listener). DB `addIterationBilling.iteration` keeps the
              // 1-indexed value since billing records are persisted.
              iteration: Math.max(0, iterIndex - 1),
            });
          },
        },
      });
      await recordShadowTokenUsage(user as IUserDocument, iterationTokens, { cache: cacheRepository });
    };

    // --- Resume after subagent handoff ---
    // If we're resuming an `awaiting_subagent` execution, the parent was mid-poll on a
    // Lambda-dispatched child when it ran out of time. Fetch the child's terminal
    // status (poll-with-backoff in case the child is still finishing in its own
    // Lambda), inject the result into the agent's tool history by surgically replacing
    // the placeholder observation, and clear `waitingOnChild` before entering the
    // iteration loop.
    if (isSubagentResume && execution.waitingOnChild) {
      const childInjected = await resumeAfterSubagentHandoff({
        executionId,
        connectionId,
        waitingOnChild: execution.waitingOnChild,
        agent,
        sendWs,
        context,
        logger,
        checkpointDepth,
      });
      if (!childInjected) {
        // Either the child is still running and parent ran out of time again (we
        // self-dispatched inside the helper), or the child failed unrecoverably and
        // we already marked the parent failed. Either way, exit.
        return;
      }
    }

    // Fallback reply if the grace iteration below (a capped-out member's one-iteration
    // aggregation grant) hits its own ceiling without producing a final_answer step -
    // `extractFinalAnswer` would then find nothing, silently dropping the very
    // already-paid-for child work this PR exists to return. See its use at
    // `displayAnswer` below.
    let dagAggregationFallbackSummary: string | undefined;

    // Phase 4a - resume from `awaiting_dag_children`. The completion hook for
    // the last terminal DAG child enqueued this continuation; load all child
    // results, build the aggregated markdown via shared `buildPipelineResult`,
    // and surgically replace the `coordinate_task` placeholder observation.
    if (isAggregationOnlyWake && execution.dagSpec && execution.waitingOnDagChildren) {
      // NOTE (merge): combined with main's first-iteration CASL scope below -
      // these are independent additions in the same spot; both are kept.
      const children = await agentExecutionRepository.findDagChildrenLean(executionId);
      const { summary, success, failedNodes } = buildDagResumeReport({
        dagSpec: execution.dagSpec,
        children,
      });
      dagAggregationFallbackSummary = summary;
      try {
        agent.replaceLastToolResultObservation(execution.waitingOnDagChildren.toolUseId, summary);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        logger.error('[DAG] replaceLastToolResultObservation failed on DAG resume', { error: errMsg });
        await failExecution(
          logger,
          executionId,
          {
            message: `DAG resume failed: ${errMsg}`,
          },
          context
        );
        await sendWs('failed', { executionId, reason: 'dag_resume_error' });
        return;
      }
      const cleared = await agentExecutionRepository.clearWaitingOnDagChildren(executionId);
      if (!cleared) {
        logger.info('[DAG] Parent was aborted during DAG resume — bailing out');
        await sendWs('failed', { executionId, reason: 'aborted' });
        return;
      }
      logger.info('[DAG] Aggregated DAG result injected — resuming parent iteration', {
        executionId,
        success,
        failedNodes,
      });
      // Roll up child credits to the parent's totalCreditsUsed counter.
      // Sums ALL children regardless of terminal status (completed, failed,
      // aborted) because the LLM tokens behind the cost were already
      // consumed - failed/aborted runs still hit Bedrock. This keeps cap
      // and billing math honest even when the user sees a partial result.
      const childCreditSum = children.reduce((sum, c) => sum + (c.totalCreditsUsed ?? 0), 0);
      if (childCreditSum > 0) {
        await agentExecutionRepository.incrementCreditsUsed(executionId, childCreditSum);
      }
      await sendWs('resumed', {
        executionId,
        reason: 'dag_completed',
        nodeCount: execution.dagSpec.tasks.length,
        failedNodes,
      });
    }

    // CASL read scope used to surface org/group/shared files in the first-
    // iteration `[ATTACHED FILES]` preamble. Hoisted out of the loop because
    // the preamble is only built on iteration 0 of a new execution and the
    // scope doesn't depend on iteration state - evaluating it once avoids
    // rebuilding the ability set every iteration.
    const fabFileReadScope = accessibleBy(defineAbilitiesFor(user as IUserDocument), Permission.read).ofType(FabFile);

    // The attachment door's lake arms, parity with the chat door's `attachmentLakeAccess`. Built
    // per invocation and kept a thunk on purpose - see `createAttachmentLakeAccess` for why the
    // memo must not be hoisted and why its catch is load-bearing.
    const attachmentLakeAccess = createAttachmentLakeAccess(user as IUserDocument, logger);

    // --- Iteration loop ---
    let iterationResult: IterationResult | undefined;
    let iterationIndex = isNewExecution ? 0 : ((execution.checkpoint as AgentCheckpoint)?.iteration ?? 0);
    // An aggregation-only wake gets one ungated wrap-up iteration to return its children's
    // already-paid-for results. Anything past that is gated like any other iteration, so a parent
    // with a low balance cannot keep running on unconditional debits in the same Lambda.
    const aggregationWakeStartIteration = wakeStartIterationOf(isAggregationOnlyWake, iterationIndex);

    // Captured once and reused below at `displayAnswer` - the truncation message needs to know
    // whether a later `reachedMaxIterations` was caused by THIS clamp specifically (where a
    // "send a follow-up" suggestion is a dead end) rather than the run's own real ceiling.
    const isOverCapForAggregationClamp = Boolean(
      organization && creditService.isMemberAtOrOverCap(organization, execution.userId)
    );
    maxIterations = clampMaxIterationsForOverCapAggregationWake({
      isAggregationOnlyWake,
      isOverCap: isOverCapForAggregationClamp,
      maxIterations,
      iterationIndex,
    });
    // A wake whose model stopped being runnable gets the same one-iteration bound: the exempt
    // wrap-up returns the children's results, and nothing re-checks the model inside the loop.
    maxIterations = clampMaxIterationsForUnrunnableAggregationWake({
      isAggregationOnlyWake,
      isRunnable: !modelInfo || (modelAccess.ok && modelRunnable),
      maxIterations,
      iterationIndex,
    });

    // Confidence-gate plumbing. The agent calls this callback after
    // tool execution with the iteration's average tool-result confidence;
    // we capture it via a getter+setter pair so the post-iteration check
    // below can read the last value, and always return `proceed` so the
    // agent doesn't short-circuit with a synthetic "[Paused for review]"
    // final_answer step (we want full control over the pause flow + WS
    // event shape).
    //
    // The getter shape (rather than a plain `let foo: T | null`) is here
    // for TypeScript's benefit: TS narrows a let-binding re-assigned via
    // closure callback back to `null` along the local control-flow path -
    // the reassignment inside the callback is invisible to the analyzer,
    // so a direct read after `runIteration` would type as `null`. Reading
    // through a function call defeats that narrowing without resorting to
    // a cast.
    //
    // Reset to `null` before every `runIteration` call so a no-tool
    // iteration doesn't reuse a stale value from the previous loop turn
    // (the agent skips the gate callback when no tools ran).
    type IterationConfidence = { iteration: number; confidence: number };
    let lastIterationConfidenceState: IterationConfidence | null = null;
    const readLastIterationConfidence = (): IterationConfidence | null => lastIterationConfidenceState;
    const resetLastIterationConfidence = () => {
      lastIterationConfidenceState = null;
    };
    const {
      threshold: confidenceGateThreshold,
      mode: gateMode,
      selfReport: selfReportEnabled,
    } = confidenceGateSettings;
    const iterationGateEnabled = gateMode === 'iteration' || gateMode === 'both';
    const confidenceGate = !selfReportEnabled
      ? undefined
      : (iterationConfidence: number, agentIterationIndex: number) => {
          lastIterationConfidenceState = { iteration: agentIterationIndex, confidence: iterationConfidence };
          // Always proceed - the actual gate decision is made post-iteration by
          // the block below. `confidence` and `reason` are echoed back only to
          // satisfy the `ConfidenceGateDecision` type; the agent ignores both
          // when `action === 'proceed'`.
          return {
            action: 'proceed' as const,
            confidence: iterationConfidence,
            reason: '',
          };
        };

    // See `toolGate` below for why these two are exempt from the pre-execution gate.
    // Reuses `DELEGATION_TOOLS` so the exemption cannot drift from the tools it names.
    const HANDOFF_DISPATCH_TOOLS = new Set<string>(DELEGATION_TOOLS);

    // Pre-execution permission gate (the callback the agent consults BEFORE invoking a
    // tool). Withholding here is what makes a denied or unapproved call cost nothing: the
    // tool function never runs, so no provider is called, no side effect lands, and no
    // media USD folds into `pendingToolUsage`. The withheld calls come back on
    // `IterationResult.gatedToolCalls`, and the branch below turns them into a pause.
    //
    // `HANDOFF_DISPATCH_TOOLS` is exempt. Those two set `handoffSignal` /
    // `dagHandoffSignal` and hand the run to a child Lambda; withholding them would
    // strand the signal for an iteration and hard-fail every headless delegation at
    // `no_approver`. The permission check below still runs BEFORE the branches that act
    // on those signals - a gated tool called in the same turn fails the run explicitly
    // rather than silently discarding the handoff (see the comment at that check). Their
    // own denial is enforced earlier, at toolbelt construction, via `profileDeniedTools` /
    // `delegationOffer`.
    const toolGate = (call: GatedToolCall) =>
      !HANDOFF_DISPATCH_TOOLS.has(call.name) && shouldWithholdToolCall(call.name, approvedTools, deniedTools);

    // Act on a withheld call: fail the run, or park it in `awaiting_permission` and ask
    // the client. Thin wiring over `settleGatedCallImpl` in `toolPermissions.ts`, which
    // owns the actual state machine and is unit-tested there for all four dispositions
    // (`denied`, `no_approver`, `unsupported`, `ask`). `withheld` carries the whole
    // iteration's withheld set so a second gated tool raises its own card once this one
    // is settled.
    const settleGatedCall = (gated: GatedAction, withheld: GatedToolCall[]): Promise<void> =>
      settleGatedCallImpl(
        { executionId, connectionId, gated, withheld, iterationIndex },
        {
          supportsGatedReplay: () => agent.supportsGatedReplay(),
          updateStatus: (id, status) => agentExecutionRepository.updateStatus(id, status),
          updatePermissionState: (id, update) => agentExecutionRepository.updatePermissionState(id, update),
          markFailed: (id, err) => failExecution(logger, id, err, context),
          sendWs,
          persistRunAsQuest: message => persistRunAsQuest(executionId, message, logger),
          logger,
        }
      ).then(() => undefined);

    // --- Resume after an approved permission pause ---
    // The approval handler leaves `pendingPermission` in place with `approved: true`
    // precisely so this runs: the withheld calls are replayed HERE, which is the first
    // moment their providers are invoked. A one-time approval covers only the tool it
    // named; anything else the same iteration withheld raises its own card below.
    // See `resumeApprovedPauseAndGateConfidence` for the state machine itself - this is
    // only the wiring.
    const approvedPause = execution.pendingPermission?.approved ? execution.pendingPermission : undefined;
    // Calls the resume below replays, checked against the next iteration only: a model that
    // re-issues the identical custom connector write right after it ran gets an observation
    // instead of a second card, which would ask the user to approve a duplicate.
    let justReplayedCalls: GatedToolCall[] = [];
    if (approvedPause) {
      const { proceed } = await resumeApprovedPauseAndGateConfidence(
        {
          executionId,
          iterationIndex,
          withheld: approvedPause.gatedToolCalls ?? [],
          approvedToolCallId: approvedPause.toolCallId,
          approvedTools,
          deniedTools,
          confidenceGateThreshold,
          pauseEnabled: iterationGateEnabled,
          confidenceOverrides: execution.confidenceOverrides,
          guardedToolNames: customToolNameSet,
        },
        {
          answerRepeatedCall: call =>
            agent.replaceLastToolResultObservation(call.id, REPEATED_APPROVED_CALL_OBSERVATION),
          executeGatedToolCall: async call => {
            const observation = await agent.executeGatedToolCall(call);
            justReplayedCalls.push(call);
            return observation;
          },
          toCheckpoint: () => agent.toCheckpoint(),
          updatePermissionState: id => agentExecutionRepository.updatePermissionState(id, { pendingPermission: null }),
          updateCheckpoint: (id, checkpoint) =>
            agentExecutionRepository.updateCheckpoint(id, checkpoint, ledgerForWrite(optiPlanState)),
          billIterationIfNeeded: (idx, checkpoint) => billIterationIfNeeded(idx, checkpoint, counters),
          settleGatedCall,
          markFailed: (id, err) => failExecution(logger, id, err, context),
          sendWs,
          persistRunAsQuest: message => persistRunAsQuest(executionId, message, logger),
          logger,
          // The replayed calls' confidence never flows through the ordinary
          // post-iteration gate check below: they ran outside any `runIteration()`
          // call, and the next one clears `iterationConfidences` at its own start
          // regardless - see `ReActAgent.takeIterationConfidence`.
          takeIterationConfidence: () => {
            const confidence = agent.takeIterationConfidence();
            return selfReportEnabled ? confidence : null;
          },
          recordIterationConfidence: (id, confidence, options) =>
            agentExecutionRepository.recordIterationConfidence(id, confidence, options),
          setPendingGate: (id, gate) => agentExecutionRepository.setPendingGate(id, gate),
          recordGateEmitted: id => agentExecutionRepository.recordGateEmitted(id),
        }
      );
      if (!proceed) return;
    }

    // Checkpoints the agent's current state as `continuing` and hands the run to a fresh
    // Lambda via `agentContinuationQueue`. Shared by the between-iteration watchdog below and
    // the in-flight iteration deadline abort - both are "we're out of time, hand off" and must
    // reach the same continuation state rather than one of them failing the run outright.
    const selfDispatchContinuation = async () => {
      const checkpoint = agent.toCheckpoint();
      // Atomic write: persisting checkpoint + status separately could leave the
      // doc in `running` with a fresh checkpoint if Lambda is killed between
      // calls, which would fail the continuation Lambda's CAS and orphan the
      // execution. The plan ledger rides the SAME write so the continuation Lambda
      // rehydrates the latest plan state, not a stale one.
      await agentExecutionRepository.updateCheckpointAndStatus(
        executionId,
        checkpoint,
        'continuing',
        ledgerForWrite(optiPlanState)
      );

      // Publish to continuation queue
      await sqsClient.send(
        new SendMessageCommand({
          QueueUrl: Resource.agentContinuationQueue.url,
          MessageBody: JSON.stringify({
            kind: 'continuation',
            executionId,
            connectionId,
            checkpointDepth: checkpointDepth + 1,
          }),
        })
      );

      await sendWs('resumed', { executionId, reason: 'timeout_handoff' });
    };

    // Records a user abort: the partial result, the 'failed' WS event, and the chat-history Quest.
    const finalizeAbort = async (): Promise<void> => {
      const checkpoint = agent.toCheckpoint();
      const partialAnswer = extractFinalAnswer(checkpoint.steps);
      await agentExecutionRepository.markAborted(executionId, {
        steps: checkpoint.steps,
        partialAnswer,
      });
      await sendWs('failed', {
        executionId,
        reason: 'aborted',
        partialResult: checkpoint.steps,
      });
      // Persist the user-initiated abort in chat history so the user still
      // sees the conversation after refresh. Include the partial answer if
      // the agent had started forming one before the abort landed.
      await persistRunAsQuest(
        executionId,
        partialAnswer ? `Stopped by user. Partial response:\n\n${partialAnswer}` : 'Stopped by user.',
        logger,
        generatedImages,
        undefined,
        allSideEffects,
        retrievalSummary
      );
    };

    // A child created by this iteration's delegate_to_agent / coordinate_task may already be
    // running or queued; abort it too, since the parent will never wait on it.
    const cascadeHandoffAbort = async (): Promise<void> => {
      const childExecutionId = handoffSignal.awaitingSubagent?.childExecutionId;
      if (childExecutionId) {
        const child = await agentExecutionRepository.getPollableStatus(childExecutionId).catch(err => {
          logger.warn('[Abort] Failed to read handed-off subagent child', {
            childExecutionId,
            error: err instanceof Error ? err.message : String(err),
          });
          return null;
        });
        // An unreadable child still gets the flag, so a running one stops at its next check.
        await abortChildExecution(childExecutionId, child?.status ?? 'running', logger);
      }
      if (dagHandoffSignal.awaitingDagChildren) {
        await abortDagChildren(executionId, logger).catch(err => {
          logger.warn('[Abort] Failed to cascade abort to DAG children', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    };

    while (iterationIndex < maxIterations) {
      // Check abort flag
      const isAborted = await agentExecutionRepository.checkAbortFlag(executionId);
      if (isAborted) {
        logger.info('[Abort] Abort flag detected during iteration loop');
        await finalizeAbort();
        return;
      }

      // Check timeout watchdog
      if (Date.now() - startTime > deadlineMs) {
        logger.info('[Timeout] Approaching Lambda timeout, triggering self-dispatch');
        await selfDispatchContinuation();
        logger.info('[Timeout] Self-dispatched to continuation queue');
        return;
      }

      // A run outlives the message that admitted it, so a freeze landing mid-run stops it at the next iteration.
      // A refusal latched by an in-process subagent's check is final, like the account one below.
      const frozen = await stopSpendFrozenIteration(
        {
          executionId,
          readFreezeDenial: latchedAccountDenial(
            () => (inProcessDenialReason === SPEND_FROZEN_STOP_REASON ? inProcessAccountDenial : null),
            readSpendFreezeDenial
          ),
          snapshot: () => {
            const checkpoint = agent.toCheckpoint();
            return { steps: checkpoint.steps, partialAnswer: extractFinalAnswer(checkpoint.steps) };
          },
        },
        {
          markFailed: async (id, error) => {
            await failExecution(logger, id, error, context);
          },
          sendWs,
          persistRunAsQuest: (id, message) =>
            persistRunAsQuest(id, message, logger, generatedImages, undefined, allSideEffects, retrievalSummary),
          logger,
        }
      );
      if (frozen) return;

      // A run outlives the message that admitted it, so an account blocked mid-run stops at the next iteration.
      const blocked = await stopBlockedAccountIteration(
        {
          executionId,
          readAccessDenial: latchedAccountDenial(
            () => inProcessAccountDenial,
            () => readUserAccessDenial((user as IUserDocument).id)
          ),
          snapshot: () => {
            const checkpoint = agent.toCheckpoint();
            return { steps: checkpoint.steps, partialAnswer: extractFinalAnswer(checkpoint.steps) };
          },
        },
        {
          markFailed: async (id, error) => {
            await failExecution(logger, id, error, context);
          },
          sendWs,
          persistRunAsQuest: (id, message) =>
            persistRunAsQuest(id, message, logger, generatedImages, undefined, allSideEffects, retrievalSummary),
          logger,
        }
      );
      if (blocked) return;

      // Each iteration settles with an unconditional debit, so stop before one the payer's live
      // balance cannot cover rather than letting the run carry the balance below zero. The one
      // aggregation-only wake extension is exempt for its first iteration only.
      const gateThisIteration = shouldGateIteration({
        enforceCredits,
        hasModel: Boolean(modelInfo),
        iterationIndex,
        wakeStartIteration: aggregationWakeStartIteration,
      });
      roundCapActive = gateThisIteration;
      if (gateThisIteration && modelInfo) {
        const stopped = await stopUnfundedIteration(
          {
            executionId,
            iterationIndex,
            modelInfo,
            lastInputTokens,
            readBalance: () =>
              readPayerBalance({ organizationId: organization?.id, userId: (user as IUserDocument).id }),
            checkSpendCap: async requiredCredits =>
              (await creditService.checkNewAccountSpendCap(
                {
                  user: user as IUserDocument,
                  requestedCredits: requiredCredits,
                  billedToOrganization: Boolean(organization),
                  logger,
                },
                newAccountSpendCapAdaptersWithAlert
              )) ?? readInterventionSpendRefusal((user as IUserDocument).id, requiredCredits),
            snapshot: () => {
              const checkpoint = agent.toCheckpoint();
              return { steps: checkpoint.steps, partialAnswer: extractFinalAnswer(checkpoint.steps) };
            },
          },
          {
            markFailed: async (id, error) => {
              await failExecution(logger, id, error, context);
            },
            sendWs,
            persistRunAsQuest: (id, message) =>
              persistRunAsQuest(id, message, logger, generatedImages, undefined, allSideEffects, retrievalSummary),
            logger,
          }
        );
        if (stopped) return;
      }

      // A loop run's own spend ceiling (set by the loop scheduler), checked whether or not credits are enforced.
      // Synchronous subagents run uncapped and roll their credits up on resume, so a run can end over its cap by
      // what they spent (each bounded by its own maxIterations); the next check stops it. Background subagents
      // share the cap and check it themselves (processSubagentDispatch).
      if (execution.creditCap != null && iterationIndex !== aggregationWakeStartIteration) {
        const stopped = await stopCappedIteration(
          {
            executionId,
            iterationIndex,
            modelInfo,
            lastInputTokens,
            creditCap: execution.creditCap,
            readSpent: () => readRunSpend(executionId),
            snapshot: () => {
              const checkpoint = agent.toCheckpoint();
              return { steps: checkpoint.steps, partialAnswer: extractFinalAnswer(checkpoint.steps) };
            },
          },
          {
            markFailed: async (id, error) => {
              await failExecution(logger, id, error, context);
            },
            sendWs,
            persistRunAsQuest: (id, message) =>
              persistRunAsQuest(id, message, logger, generatedImages, undefined, allSideEffects, retrievalSummary),
            logger,
          }
        );
        if (stopped) {
          await abortBackgroundChildrenOf(executionId, logger);
          return;
        }
      }

      // Run one iteration. The `[ATTACHED FILES]` preamble is gated to
      // iteration 0 of a new execution - continuation Lambdas replay the
      // checkpoint, which already embeds the preamble in the first user
      // message. The gate is wrapped in a helper so it's unit-testable.
      // Extract attachment CONTENT before the metadata preamble is built, so the preamble knows
      // which files are already in front of the agent and does not mark an inlined-but-chunkless
      // file unreadable. Gated to the same iteration-0-of-a-new-execution window as the preamble:
      // the content is baked into the checkpointed first message, and continuation Lambdas replay
      // it rather than re-extracting.
      const materialized =
        isNewExecution && iterationIndex === 0
          ? await materializeAttachmentsForRun({
              execution,
              sessionKnowledgeIds: runSessionKnowledgeIds(execution, session.knowledgeIds),
              // Keeps the first-iteration preamble below from listing a file just detached.
              onKnowledgeIdsScrubbed: removed => {
                const dropped = new Set(removed);
                session.knowledgeIds = (session.knowledgeIds ?? []).filter(id => !dropped.has(id));
              },
              scope: fabFileReadScope,
              lakeAccess: await attachmentLakeAccess(),
              modelInfo,
              apiKeyTable,
              logger,
            })
          : undefined;

      if (materialized) {
        // In place - see the declaration. Populated before `runIteration`, so no tool can observe
        // the empty array.
        inlinedAttachmentIds.push(...materialized.inlinedFileIds);
        fullyInlinedAttachmentIds.push(...materialized.fullyInlinedFileIds);

        // Parity with the chat door, which persists the same two values on its quest before the
        // completion runs. Best-effort on purpose: content materialization is an enhancement over
        // the metadata preamble, so failing to RECORD its outcome must not take the run down.
        await questRepository
          .recordAttachmentOutcomeByAgentExecutionId(executionId, {
            notices: attachmentNoticeStrings(materialized.notices),
            delivery: materialized.delivery,
          })
          .catch(err =>
            logger.warn('[AttachmentContent] Could not record the attachment outcome on the quest', {
              executionId,
              error: err instanceof Error ? err.message : String(err),
            })
          );
      }

      let firstIterationQuery = await maybeBuildFirstIterationQuery(
        {
          isNewExecution,
          iterationIndex,
          baseQuery: execution.query,
          execution,
          sessionKnowledgeIds: runSessionKnowledgeIds(execution, session.knowledgeIds),
          scope: fabFileReadScope,
          lakeAccess: attachmentLakeAccess,
          availableToolNames: resolvedToolNames,
          inlinedFileIds: materialized?.inlinedFileIds ?? [],
          fullyInlinedFileIds: materialized?.fullyInlinedFileIds ?? [],
        },
        logger,
        fabFileRepository
      );
      // Memento retrieval parity with chat_completion. Appends the
      // `[KNOWN FACTS ABOUT THE USER ...]` preamble to the same iteration-0 user
      // message the file preamble lands in, so both survive into the checkpoint and
      // inherit through continuation/gate/DAG resumes. Gates come from the resolver,
      // which returns the verdict resolved once at execution start (#1525).
      if (firstIterationQuery !== undefined) {
        const { preamble: mementoPreamble, mementoIds } = await resolveAndBuildMementosPreamble(
          execution,
          {
            db: {
              mementos: mementoRepository,
              apiKeys: apiKeyRepository,
              adminSettings: adminSettingsRepository,
            },
          },
          logger
        );
        if (mementoPreamble) firstIterationQuery = `${firstIterationQuery}${mementoPreamble}`;
        if (mementoIds.length > 0) {
          // Persist to AgentExecution so every terminal path (continuation Lambda,
          // gate-stop, abort) can read the IDs from the DB rather than relying on
          // this Lambda's in-memory variable.
          await agentExecutionRepository.persistMementoIds(executionId, mementoIds);
        }

        // Skill-invocation expansion parity with chat_completion's SkillsFeature.
        // Resolve `/skill-name args` mentions in the raw query and append
        // the expanded body so an agent-mode turn runs the skill instead of
        // sending the literal slash text to the LLM. Detect against the original
        // query (not the augmented string) so the preambles above never confuse
        // the mention parser. Gated to iteration 0 by the enclosing block, so the
        // expansion is baked into the checkpointed first message for continuations.
        // Not for loop runs: their query already holds the stage's rendered skills (whose headers and bodies hold
        // `/name` text) plus ticket text, and a mention there must not pull in another skill.
        const skillsPreamble = execution.loopId
          ? undefined
          : await getFirstIterationSkillsPreamble(execution.query, execution.userId, skillRepository, logger);
        if (skillsPreamble) firstIterationQuery = `${firstIterationQuery}${skillsPreamble}`;

        // Attachment problems ride the query as text, like every other preamble. Chat says the
        // same thing in a system message; both exist so the model cannot answer as though a
        // missing file were present.
        if (materialized && materialized.notices.length > 0) {
          firstIterationQuery = `${firstIterationQuery}${attachmentNoticeBlock(materialized.notices)}`;
        }
      }
      // Seed the run with recent session history so short follow-ups ("yes", "go ahead") resolve
      // against prior turns. Only on iteration 0 of a new execution - continuation Lambdas restore
      // previousMessages from the checkpoint. The current user message is not yet persisted as a
      // Quest, so the loader keeps the most-recent stored turn (the one with the follow-up
      // question) rather than dropping it. A history-load failure must not fail the run.
      let previousMessages: Awaited<ReturnType<typeof fetchAgentConversationHistory>> = [];
      if (isNewExecution && iterationIndex === 0) {
        try {
          previousMessages = await fetchAgentConversationHistory(session, AGENT_HISTORY_QUEST_COUNT, {
            db: { quests: questRepository },
          });
        } catch (historyErr) {
          logger.error('[History] Failed to load agent conversation history; proceeding without it', {
            error: historyErr instanceof Error ? historyErr.message : String(historyErr),
          });
        }
      }
      // Same iteration-0 window: the note rides on `context`, which the checkpoint carries in messages[0].
      let recentImagesNote: string | undefined;
      if (isNewExecution && iterationIndex === 0) {
        try {
          recentImagesNote = await buildAgentRecentImagesNote({
            session,
            callerId: execution.userId,
            toolNames: tools.map(tool => tool.toolSchema?.name).filter((name): name is string => Boolean(name)),
            questCount: AGENT_HISTORY_QUEST_COUNT,
            questHistory: questRepository,
            resolveImageJobFiles,
            logger,
          });
        } catch (noteErr) {
          logger.warn('[History] Failed to build the recent-images note; proceeding without it', {
            error: noteErr instanceof Error ? noteErr.message : String(noteErr),
          });
        }
      }
      const systemContext = withRecentImagesNote(
        withDirectedSystemContext(startPayload?.systemContext, {
          ...directedSession,
          productionToolsReady: productionConfig !== null,
          briefing: await loadDirectorBriefing(directedSession, productionConfig?.compositions, logger),
        }),
        recentImagesNote
      );

      // Fold extracted content in last, so it sits after every preamble. Stays a plain string
      // unless an image was inlined - only then does the message become a MessageContent array,
      // which `runIteration` accepts and the checkpoint stores as-is.
      const firstIterationMessage =
        materialized && firstIterationQuery !== undefined
          ? composeFirstIterationMessage(firstIterationQuery, materialized)
          : firstIterationQuery;

      urlProvenance.recordMessages(previousMessages);
      urlProvenance.recordText([firstIterationMessage, systemContext]);
      resetLastIterationConfidence();
      // The watchdog above only checks BETWEEN iterations, so a single iteration whose LLM
      // call runs longer than the remaining Lambda time would otherwise be hard-killed
      // mid-flight - skipping every catch block below and leaving the quest silently stuck
      // in 'running' forever (#3223). runIterationWithDeadlineGuard arms an abort at the same
      // buffer the watchdog uses, so a deadline hit mid-iteration hands off to a continuation
      // Lambda the same way the watchdog does, instead of hard-killing or failing the run.
      const deadlineOutcome = await runIterationWithDeadlineGuard(
        {
          remainingMs: context.getRemainingTimeInMillis(),
          timeoutBufferMs: TIMEOUT_BUFFER_MS,
          runIteration: signal =>
            agent.runIteration(firstIterationMessage, {
              maxIterations,
              confidenceGate,
              previousMessages,
              // The caller's per-send system context plus the recent-images note. Read by ReActAgent only when it builds
              // the initial messages, where it is appended to the system message (messages[0])
              // that the checkpoint carries - so a continuation (no start payload) keeps it.
              ...(systemContext ? { context: systemContext } : {}),
              // Cache the (large, static) system prompt + tool schemas across iterations. An
              // agent run is always multi-iteration, and previously this was omitted - so the
              // full system prompt + tools were re-sent at full input price EVERY iteration
              // (the chat path already caches via ChatCompletionProcess). Enabling it is the
              // single biggest cost reduction for multi-iteration runs; cache-read tokens are
              // priced at ~0.1x (see billIterationIfNeeded passing the cache-token counts).
              enableCaching: true,
              // Pre-execution permission gate - see `toolGate` above. The agent withholds a
              // gated call instead of running it, so nothing is spent on a call the user has
              // not approved yet.
              toolGate,
              drainFeedback: directedFinalCheck(
                { ...directedSession, productionToolsReady: productionConfig !== null },
                iterationIndex
              ),
              signal,
            }),
        },
        { selfDispatchContinuation }
      ).catch(outOfCreditsOutcome);
      if (deadlineOutcome.kind === 'out-of-credits') {
        logger.warn('[Credits] Balance cannot pay for even a short answer this round; stopping execution', {
          balance: deadlineOutcome.error.balance,
          requiredCredits: deadlineOutcome.error.minimumCredits,
          iterationIndex,
        });
        await stopOutOfCredits(
          {
            executionId,
            snapshot: () => {
              const checkpoint = agent.toCheckpoint();
              return { steps: checkpoint.steps, partialAnswer: extractFinalAnswer(checkpoint.steps) };
            },
          },
          {
            markFailed: async (id, error) => {
              await failExecution(logger, id, error, context);
            },
            sendWs,
            persistRunAsQuest: (id, message) =>
              persistRunAsQuest(id, message, logger, generatedImages, undefined, allSideEffects, retrievalSummary),
            logger,
          }
        );
        return;
      }
      if (deadlineOutcome.kind === 'handed-off') {
        logger.info('[Timeout] Iteration deadline hit mid-call, self-dispatched to continuation queue');
        return;
      }
      iterationResult = deadlineOutcome.result;

      const { repeats: repeatedApprovedCalls, remaining: withheldAfterRepeatGuard } = partitionRepeatedApprovedCalls(
        iterationResult.gatedToolCalls ?? [],
        justReplayedCalls,
        customToolNameSet
      );
      justReplayedCalls = [];
      if (repeatedApprovedCalls.length > 0) {
        for (const call of repeatedApprovedCalls) {
          agent.replaceLastToolResultObservation(call.id, REPEATED_APPROVED_CALL_OBSERVATION);
        }
        logger.warn('[Permission] Answered an exact repeat of a just-approved call without a second card', {
          executionId,
          tools: repeatedApprovedCalls.map(call => call.name),
        });
        // The checkpoint below must carry the replaced observation, not the "awaiting approval" placeholder.
        iterationResult = {
          ...iterationResult,
          checkpoint: agent.toCheckpoint(),
          gatedToolCalls: withheldAfterRepeatGuard,
        };
      }

      iterationIndex = iterationResult.checkpoint.iteration;

      // Persist checkpoint + bill the iteration before ANY branching.
      // Centralised here so:
      //   1. Every code path that follows (subagent handoff, denied,
      //      needs_approval, completion, continue-loop) sees a consistent
      //      "iteration N has been billed" invariant.
      //   2. If `billIterationIfNeeded` throws (credit service failure, DB
      //      contention, etc.), the outer catch at the bottom of
      //      processExecution converts it to a clean failure WITHOUT any
      //      prior WS event (permission_request, subagent_handoff, etc.)
      //      having been emitted that the client would then have to
      //      reconcile with the terminal state.
      //   3. The subagent-handoff path now bills the parent's deciding
      //      iteration, which previously slipped through unbilled.
      // The opti plan ledger (#680) rides this awaited checkpoint write in one atomic updateOne, so
      // it is persisted with the checkpoint's durability at every iteration boundary -- covering all
      // continuation paths (each resumes from a checkpoint) without a separate write to race or lose.
      await agentExecutionRepository.updateCheckpoint(
        executionId,
        iterationResult.checkpoint,
        ledgerForWrite(optiPlanState)
      );
      if (execution.loopId) await persistLoopToolFailures(executionId, agent, logger);
      await billIterationIfNeeded(iterationIndex, iterationResult.checkpoint, counters);
      lastInputTokens = lastRequestInputTokens(iterationResult.checkpoint.turnUsage) || lastInputTokens;

      // Permission check. The calls listed here were withheld BEFORE execution by
      // `toolGate`, so nothing has run and nothing has been billed for them yet -
      // denying costs the user nothing, and approving is what finally invokes the
      // provider (see the resume block above the loop).
      //
      // This MUST run before the handoff/DAG branches below: `toolGate` only exempts
      // `HANDOFF_DISPATCH_TOOLS` themselves, not the rest of the turn, so a turn that
      // calls `coordinate_task`/`delegate_to_agent` alongside another gated tool sets
      // both `handoffSignal`/`dagHandoffSignal` AND `iterationResult.gatedToolCalls`.
      // Handing off first would strand the withheld call - the handoff branches
      // `return`, so it would never reach a permission card, and the continuation
      // Lambda would later restore its `GATED_TOOL_OBSERVATION` placeholder as if it
      // were a real result.
      // A permission pause cannot coexist with a handoff signal from the SAME turn -
      // see `resolveHandoffConflict` (inside `handleWithheldToolCalls`) for why.
      // `delegate_to_agent`/`coordinate_task` already ran (they are exempt from
      // `toolGate`) and set `handoffSignal`/`dagHandoffSignal`, but nothing durable
      // about that handoff exists yet - `setWaitingOnChild`/`setDagSpec`/
      // `setWaitingOnDagChildren` all live in the branches below, which a pause here
      // would skip. Approval resumes with status `continuing`, not
      // `awaiting_subagent`/`awaiting_dag_children`, so the signal is NOT re-derived
      // on resume - continuing would strand the handoff while its already-dispatched
      // children finish into a parent that never learns about them. Fail loudly
      // instead of silently discarding it.
      const withheldCalls = iterationResult.gatedToolCalls ?? [];
      const hasHandoffSignal = Boolean(handoffSignal.awaitingSubagent || dagHandoffSignal.awaitingDagChildren);
      // An abort that landed during this iteration wins over the handoff (and over the
      // withheld-call failure below): the parent must not go on to wait for its children.
      if (hasHandoffSignal && (await agentExecutionRepository.checkAbortFlag(executionId))) {
        logger.info('[Abort] Abort flag detected before subagent/DAG handoff');
        await cascadeHandoffAbort();
        await finalizeAbort();
        return;
      }
      const withheldOutcome = await handleWithheldToolCalls(
        { executionId, withheldCalls, approvedTools, deniedTools, hasHandoffSignal },
        {
          settleGatedCall,
          markFailed: (id, err) => failExecution(logger, id, err, context),
          sendWs,
          persistRunAsQuest: message => persistRunAsQuest(executionId, message, logger),
          logger,
        }
      );
      if (withheldOutcome.status !== 'none') return;

      // Handoff signal: orchestrator-side polling on a sync Lambda-dispatched
      // subagent ran out of time. The placeholder observation has been appended
      // to the agent's messages by `appendToolMessages` during this iteration -
      // we capture its tool_use id from the latest assistant message (last
      // tool_use block) so the continuation Lambda can surgically replace the
      // observation with the real result when the child finishes.
      if (handoffSignal.awaitingSubagent) {
        const toolUseId = agent.getLatestToolCallId('delegate_to_agent');
        if (!toolUseId) {
          // Couldn't recover the tool_use id - fail the parent cleanly rather than
          // self-dispatch into a state we can't resume from.
          logger.error('[Handoff] handoffSignal set but no tool_use id found in messages');
          await failExecution(
            logger,
            executionId,
            {
              message: 'Subagent dispatch state inconsistency: unable to locate tool_use id for resume',
            },
            context
          );
          await sendWs('failed', {
            executionId,
            reason: 'subagent_handoff_error',
          });
          return;
        }

        const checkpoint = agent.toCheckpoint();
        const waiting = await agentExecutionRepository.setWaitingOnChild(
          executionId,
          {
            childExecutionId: handoffSignal.awaitingSubagent.childExecutionId,
            agentName: handoffSignal.awaitingSubagent.agentName,
            toolUse: {
              id: toolUseId,
              name: 'delegate_to_agent',
              arguments: JSON.stringify(iterationResult.step.metadata?.toolInput ?? {}),
            },
            dispatchedAt: new Date(),
          },
          checkpoint
        );
        if (!waiting) {
          logger.info('[Abort] Abort landed before awaiting_subagent was written');
          await cascadeHandoffAbort();
          await finalizeAbort();
          return;
        }

        // Self-dispatch via continuation queue. The continuation Lambda will see
        // status `awaiting_subagent` and route into the resume-after-handoff path.
        await sqsClient.send(
          new SendMessageCommand({
            QueueUrl: Resource.agentContinuationQueue.url,
            MessageBody: JSON.stringify({
              kind: 'continuation',
              executionId,
              connectionId,
              checkpointDepth: checkpointDepth + 1,
            }),
          })
        );

        await sendWs('resumed', { executionId, reason: 'subagent_handoff' });
        logger.info('[Handoff] Self-dispatched while awaiting subagent', {
          childExecutionId: handoffSignal.awaitingSubagent.childExecutionId,
        });
        return;
      }

      // Phase 4a - coordinate_task DAG handoff. The tool created the children
      // and dispatched roots; we persist the spec (with the tool_use id we look
      // up from the agent's history) and transition to awaiting_dag_children.
      // The completion hook on the last terminal child will self-dispatch this
      // parent back via `kind: 'continuation'` -> `resumeAfterDagChildren`.
      if (dagHandoffSignal.awaitingDagChildren) {
        const toolUseId = agent.getLatestToolCallId('coordinate_task');
        if (!toolUseId) {
          logger.error('[DAG] dagHandoffSignal set but no coordinate_task tool_use id found');
          await failExecution(
            logger,
            executionId,
            {
              message: 'DAG handoff inconsistency: unable to locate tool_use id for resume',
            },
            context
          );
          await sendWs('failed', { executionId, reason: 'dag_handoff_error' });
          return;
        }
        const checkpoint = agent.toCheckpoint();
        const { spec, pendingNodeIds } = dagHandoffSignal.awaitingDagChildren;
        await agentExecutionRepository.setDagSpec(executionId, {
          toolUseId,
          tasks: spec.tasks.map(t => ({
            id: t.id,
            description: t.description,
            agentType: t.agentType,
            dependsOn: t.dependsOn,
            onFailure: t.onFailure,
          })),
        });
        const waiting = await agentExecutionRepository.setWaitingOnDagChildren(
          executionId,
          {
            pendingNodeIds,
            toolUseId,
            dispatchedAt: new Date(),
          },
          checkpoint
        );
        if (!waiting) {
          logger.info('[Abort] Abort landed before awaiting_dag_children was written');
          await cascadeHandoffAbort();
          await finalizeAbort();
          return;
        }
        await sendWs('resumed', { executionId, reason: 'dag_handoff', pendingNodeCount: pendingNodeIds.length });
        logger.info('[DAG] Parent transitioned to awaiting_dag_children', {
          executionId,
          pendingNodes: pendingNodeIds,
        });
        return;
      }

      // Checkpoint persistence + iteration billing happened immediately
      // after `runIteration` returned, before any branching. Per-step WS
      // streaming happens via the `streamStep` listener attached above -
      // each step (thought / action / observation / final_answer) already
      // reached the client mid-iteration.

      // Confidence gate - pause low-confidence runs for human review. Evaluated AFTER
      // the permission gate so a tool that needs approval pauses for that more specific
      // signal first, and only on non-terminal iterations (a final_answer iteration is
      // complete by definition; pausing it would discard the answer). Failed tool calls
      // do not count toward it - see `evaluateConfidenceGate`. It pauses on a streak of
      // low iterations (`LOW_CONFIDENCE_STREAK_TO_PAUSE`) persisted on the execution doc
      // so it survives continuations. A profile threshold of 0 disables it (confidence is
      // never < 0), except on loop runs (`gateThresholdFor`).
      // Always evaluate + record, whatever the mode: the streak must advance even when
      // only the answer-site gate is active, otherwise gateMode 'answer' is dead.
      // `gateMode` controls which site actually pauses.
      const gate = evaluateConfidenceGate({
        gate: readLastIterationConfidence(),
        isComplete: iterationResult.isComplete,
        reachedMaxIterations: iterationResult.reachedMaxIterations,
        threshold: confidenceGateThreshold,
        iterationSteps: iterationResult.allSteps,
        confidenceOverrides: execution.confidenceOverrides,
      });
      // Telemetry: every evaluated iteration is recorded (including ones that complete this
      // turn or clear the threshold), so `evaluatedCount` is the true denominator for fire
      // rate; `recordGateEmitted` below increments the numerator only on a real pause. A
      // scripted (`overridden`) iteration advances the streak but skips the counters.
      const decision = await decideIterationConfidencePause(gate, (confidence, options) =>
        agentExecutionRepository.recordIterationConfidence(executionId, confidence, options)
      );
      if (iterationGateEnabled && gate !== null && decision?.pause) {
        // 0-indexed wire convention: the agent reports 1-indexed
        // `this.iterations`, but the client's `IterationStream` and
        // `permission_request` use 0-indexed (see the matching subtraction
        // in the permission_request emit above). Keep both pause events
        // consistent so the eventual gate UI doesn't render an off-by-one
        // iteration label relative to the permission card.
        const wireIteration = Math.max(0, gate.iteration - 1);
        const reason = formatConfidenceGateReason(
          gate.confidence,
          confidenceGateThreshold,
          decision.lowConfidenceStreak
        );
        const gatePayload = { iteration: wireIteration, confidence: gate.confidence, reason };
        logger.info('[ConfidenceGate] Pausing execution for human review', { executionId, ...gatePayload });
        // `updateCheckpoint` above already persisted the current iteration's
        // checkpoint, so `setPendingGate` only needs to flip status + write
        // the gate marker atomically. Returns `false` if a concurrent
        // `handleAbort` set `abortedAt` between the loop-top abort check and
        // here - bail without overwriting the aborted doc.
        const paused = await agentExecutionRepository.setPendingGate(executionId, {
          ...gatePayload,
          requestedAt: new Date(),
        });
        if (!paused) {
          logger.info('[ConfidenceGate] Aborted concurrently — bailing without pausing');
          await sendWs('failed', { executionId, reason: 'aborted' });
          return;
        }
        // Telemetry (#56 M1.1): count this real pause only after `setPendingGate`
        // confirms it landed (i.e. not raced by a concurrent abort). A scripted pause is not
        // counted, matching the telemetry `recordIterationConfidence` skipped above.
        if (!gate.overridden) await agentExecutionRepository.recordGateEmitted(executionId);
        await sendWs('confidence_gate', { executionId, ...gatePayload });
        // Emit a `progress` event with the paused status so the client's
        // existing `progress` subscriber flips the client store's status to
        // `paused` without waiting for a refresh + `reconnect_result`.
        // The DB-side status is the source of truth; this just keeps the
        // in-memory store in sync without adding a new client subscriber.
        await sendWs('progress', { executionId, status: 'paused' });
        // Lambda exits - client sends `gate_response` via WebSocket,
        // which clears `pendingGate`, transitions `paused -> continuing`,
        // and re-invokes this Lambda with ContinuationSchema.
        return;
      }

      // Check if agent is done
      if (iterationResult.isComplete || iterationResult.reachedMaxIterations) {
        break;
      }
    }

    // Execution complete - re-read totalCreditsUsed from DB for accurate value
    const updatedExecution = await agentExecutionRepository.findById(executionId);
    const finalCheckpoint = agent.toCheckpoint();

    // A final-answer iteration runs no tools, so the per-iteration gate never scores it; `block`
    // parks the run paused with the finished result snapshotted on `pendingCompletion`. Stop
    // finalizes that snapshot; Continue reopens the answer with a verify nudge (handleGateResponse in
    // packages/server-utils/src/agentExecution/gateResponse.ts).
    const completedOnAnswer =
      iterationResult?.isComplete && !iterationResult.reachedMaxIterations && !iterationResult.reachedMaxTotalTokens;
    const answerGateEnabled = gateMode === 'answer' || gateMode === 'both';
    const lowConfidenceCompletion =
      answerGateEnabled && completedOnAnswer && (updatedExecution?.lowConfidenceStreak ?? 0) > 0
        ? evaluateLowConfidenceCompletion({
            mode:
              orchestrationProfile?.lowConfidenceCompletion ??
              (
                await adminSettingsRepository.getSettingsValue('orchestrationDefaults').catch(err => {
                  logger.warn('[ConfidenceGate] Failed to load orchestrationDefaults; using built-in default', {
                    error: err instanceof Error ? err.message : String(err),
                  });
                  return undefined;
                })
              )?.lowConfidenceCompletion ??
              DEFAULT_LOW_CONFIDENCE_COMPLETION,
            lowConfidenceStreak: updatedExecution?.lowConfidenceStreak,
            lastConfidence: updatedExecution?.lastConfidence,
            threshold: confidenceGateThreshold,
          })
        : null;
    if (lowConfidenceCompletion) {
      const { mode, confidence, reason } = lowConfidenceCompletion;
      logger.info('[ConfidenceGate] Low-confidence completion', { executionId, mode, confidence });
      await sendWs('low_confidence_completion', { executionId, confidence, reason, mode });
    }

    const finalAnswer = extractFinalAnswer(finalCheckpoint.steps);
    // A run that stopped on the iteration ceiling (not model completion) leaves `finalAnswer` as
    // a mid-sentence fragment; wrap it in a deterministic truncation notice so the user sees an
    // honest "partial, hit the limit" reply instead of a trailed-off thought. See #674.
    // See `resolveDisplayAnswer` for the capped-out-member grace-iteration case this
    // must also handle: `finalAnswer` can be undefined entirely, and falling back to
    // `dagAggregationFallbackSummary` there is what keeps the aggregated child report
    // from being silently dropped on exactly the path this PR exists to protect.
    const reachedMaxIterations = iterationResult?.reachedMaxIterations ?? false;
    const displayAnswer = resolveDisplayAnswer({
      reachedMaxIterations,
      ranAnyIteration: iterationResult !== undefined,
      finalAnswer,
      dagAggregationFallbackSummary,
      configuredMaxIterations,
      aggregationGraceReason: aggregationGraceReasonOf({
        modelAccessOk: modelAccess.ok,
        isAggregationOnlyWake,
        hasModel: Boolean(modelInfo),
        isRunnable: modelRunnable,
        isOverCap: isOverCapForAggregationClamp,
      }),
    });

    const buildReplyText = async (): Promise<string> => {
      let replyText = displayAnswer ?? 'Agent execution completed without a final answer.';

      // DAG subagent artifact bubble-up. The parent re-summarizes the aggregated
      // child report and may drop the raw `<artifact>` blocks the workers emitted,
      // so append the ones the parent didn't reproduce to the reply text - the
      // client renders cards from the text (see collectDagChildArtifactBlocks).
      // Re-read children here (rather than carrying from the DAG-resume block)
      // so it survives a parent self-dispatch after resume; gated on the same
      // `EnableArtifacts` flag as emission. Best-effort - never fails the run.
      if (enableArtifacts && execution.dagSpec) {
        try {
          const dagChildren = await agentExecutionRepository.findDagChildrenLean(executionId);
          const completedChildren = dagChildren.filter(c => c.status === 'completed');
          const childAnswers = completedChildren.map(c => (c.result as { answer?: string } | undefined)?.answer ?? '');
          const childSteps = completedChildren.map(c => persistedExecutionSteps(c));
          // The parent may reproduce what a child quoted from the web, so its own reply is
          // checked against every child's tool output too (its own steps are checked at persist).
          replyText = createAgentToolEchoMarker(childSteps.flat())(replyText);
          const extraBlocks = collectDagChildArtifactBlocks({ parentAnswer: replyText, childAnswers, childSteps });
          if (extraBlocks.length > 0) {
            replyText = `${replyText}\n\n${extraBlocks.join('\n\n')}`;
            logger.info('[Artifacts] Surfaced DAG subagent artifacts on parent completion', {
              executionId,
              count: extraBlocks.length,
            });
          }
        } catch (bubbleErr) {
          logger.warn('[Artifacts] Failed to bubble up DAG subagent artifacts - continuing', {
            executionId,
            error: bubbleErr instanceof Error ? bubbleErr.message : String(bubbleErr),
          });
        }
      }
      return replyText;
    };

    if (lowConfidenceCompletion?.mode === 'block') {
      const { confidence, reason } = lowConfidenceCompletion;
      const gateIteration = Math.max(0, finalCheckpoint.iteration - 1);
      const paused = await agentExecutionRepository.setPendingGate(
        executionId,
        { iteration: gateIteration, confidence, reason, requestedAt: new Date() },
        {
          checkpoint: finalCheckpoint,
          completion: {
            answer: displayAnswer,
            replyText: await buildReplyText(),
            totalTokens: finalCheckpoint.totalTokens,
            totalIterations: finalCheckpoint.iteration,
            reachedMaxIterations,
            canReconsider: finalCheckpoint.iteration < maxIterations,
            lowConfidence: { confidence, reason },
            generatedImages,
            finishReason: finalCheckpoint.finishReason,
            allSideEffects,
            retrievalSummary,
          },
        }
      );
      if (!paused) {
        logger.info('[ConfidenceGate] Aborted concurrently - bailing without pausing');
        await sendWs('failed', { executionId, reason: 'aborted' });
        return;
      }
      await sendWs('confidence_gate', { executionId, iteration: gateIteration, confidence, reason });
      await sendWs('progress', { executionId, status: 'paused' });
      return;
    }

    if (execution.loopId) {
      await reflectLoopRun(
        { executionId, outcome: 'completed', answer: displayAnswer ?? '', steps: finalCheckpoint.steps },
        logger
      );
    }

    await agentExecutionRepository.markComplete(executionId, {
      answer: displayAnswer,
      steps: finalCheckpoint.steps,
      totalTokens: finalCheckpoint.totalTokens,
      totalIterations: finalCheckpoint.iteration,
      reachedMaxIterations,
      ...(lowConfidenceCompletion && {
        lowConfidence: { confidence: lowConfidenceCompletion.confidence, reason: lowConfidenceCompletion.reason },
      }),
    });

    await sendWs('completed', {
      executionId,
      answer: displayAnswer,
      totalIterations: finalCheckpoint.iteration,
      totalCreditsUsed: updatedExecution?.totalCreditsUsed ?? 0,
      // Surface memento IDs in the WS event so the client can populate the
      // badge immediately - without this, the badge only appears after the
      // change-stream subscriber delivers the updated Quest (seconds later,
      // and silently dropped when the client-clock-set updatedAt is ahead).
      mementoIds: updatedExecution?.usedMementoIds ?? [],
    });

    // Persist a Quest so the run survives page refresh - see persistRunAsQuest
    // docstring. Best-effort; failures are logged but don't fail the run.
    const replyText = await buildReplyText();
    await persistRunAsQuest(
      executionId,
      replyText,
      logger,
      generatedImages,
      finalCheckpoint.finishReason,
      allSideEffects,
      retrievalSummary
    );

    // Memento parity with chat_completion, write side. Gates come from the resolver's verdict
    // resolved once at execution start (#1525), so this write agrees with the read-path preamble
    // even across a mid-run flip. The publisher's own guards skip subagent/DAG children.
    await resolveAndPublishMementoCompletion(execution, { db: { adminSettings: adminSettingsRepository } }, logger);

    logger.info('[Complete] Agent execution finished', {
      iterations: finalCheckpoint.iteration,
      totalTokens: finalCheckpoint.totalTokens,
      hasAnswer: !!finalAnswer,
    });
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    const errorStack = err instanceof Error ? err.stack : undefined;

    logger.error('[Error] Agent execution failed', { error: errorMessage, stack: errorStack });

    // The reflection can take LOOP_REFLECT_TIMEOUT_MS, and the failure write after it must still fit in the Lambda.
    if (loopId && context.getRemainingTimeInMillis() > LOOP_REFLECT_TIMEOUT_MS + MARK_FAILED_MIN_REMAINING_MS) {
      await reflectLoopRun(
        {
          executionId,
          outcome: 'failed',
          answer: '',
          failureReason: toUserFacingFailureMessage(errorMessage, err),
          error: err,
        },
        logger
      );
    }

    try {
      const markedFailed = await markFailedWithRetry(
        () => agentExecutionRepository.markFailedIfActive(executionId, { message: errorMessage, stack: errorStack }),
        logger,
        { getRemainingMs: () => context.getRemainingTimeInMillis() }
      );
      if (!markedFailed) {
        logger.info('[Error] Execution already terminal, skipping failure notification');
        return;
      }
      // Don't leak internal error details to client. Recognized, non-sensitive failure
      // categories (billing/rate-limit/timeout/auth) get a specific message; everything else stays
      // generic. Full details remain in the logs above.
      const userFacingMessage = toUserFacingFailureMessage(errorMessage, err);
      await sendWs('failed', { executionId, reason: 'error', message: userFacingMessage });
      // Persist the failed run in chat history so the user still sees their
      // prompt after refresh, with the (sanitized) reason as the reply. Pre-existing 3-arg call
      // (matches origin/main): generatedImages/finishReason/allSideEffects/retrievalSummary are
      // all omitted here already, not something this PR changed - a hard-error path deliberately
      // does not claim partial content or partial retrieval signal alongside the failure.
      await persistRunAsQuest(executionId, `${userFacingMessage}.`, logger);
    } catch (cleanupErr) {
      logger.error('[Error] Failed to update execution status on error', {
        error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
      });
    }
  } finally {
    await inflightSteps.drain();
    // A loop run ended, paused or handed off: ask for the loop's fold and next run now rather than on the
    // scheduler tick. A hand-off or a run still going makes the dispatch a no-op (its claim fails).
    if (loopId) await requestLoopDispatch(loopId, logger);
  }
}

// ---------------------------------------------------------------------------
// Dispatched subagent handler
// ---------------------------------------------------------------------------

/**
 * Fires the DAG completion hook for a dispatched child on every terminal outcome
 * (success, refusal, failure, or abort), guarded on `dagNodeId` (a no-op for a
 * plain delegated subagent, which has no siblings to unblock). `onDagNodeTerminal`
 * is the ONLY thing that unblocks siblings or wakes a DAG parent - every terminal
 * exit in `processSubagentDispatch` that skips it can wedge the parent in
 * `awaiting_dag_children` forever (`cleanupStaleActive` deliberately excludes that
 * status, so there is no reaper), and the wake only needs the LAST sibling to reach
 * a terminal state to take a hook-less exit, not every sibling. If the hook itself
 * throws, mark the parent failed so the session unwedges instead of hanging.
 *
 * Deliberately NOT called from the `!claimed` CAS-loss exit: that means another
 * Lambda already owns this child and will complete it (and fire this hook) through
 * its own normal path. Firing here too would not double-unblock anything - the hook
 * is idempotent - but it would report a false terminal status for a child that may
 * still succeed: a CAS loss means someone else has it, not that it failed. `status`
 * itself is not load-bearing for `onDagNodeTerminal` (it re-reads every sibling
 * fresh from the DB), only for logging.
 *
 * Narrow gap this does NOT close: if `agentExecutionRepository.findById` throws or
 * returns null, or `child.subagentConfig` is missing, the function throws before
 * `dagNodeId`/`dagParentExecutionId` are ever assigned, so the outer catch's call to
 * this helper no-ops (both hoisted vars stay `undefined`). Not cheaply fixable - the
 * dispatch message carries `dagNodeId` but not `parentExecutionId`
 * (`agentExecutorDag.ts` `DagNodeDispatchSchema`), and `onDagNodeTerminal` requires
 * both. A genuinely rare window (the dispatcher always sets `subagentConfig`; this
 * needs a `findById` read blip immediately after create).
 */
async function fireDagNodeTerminalOnRefusal(args: {
  dagNodeId: string | undefined;
  parentExecutionId: string | undefined;
  childExecutionId: string;
  connectionId: string;
  logger: Logger;
  context: Context;
  sendWs: ReturnType<typeof createWsSender>;
  status?: 'completed' | 'failed' | 'aborted';
}): Promise<void> {
  const {
    dagNodeId,
    parentExecutionId,
    childExecutionId,
    connectionId,
    logger,
    context,
    sendWs,
    status = 'failed',
  } = args;
  if (!dagNodeId) return;
  try {
    await onDagNodeTerminal({
      child: { id: childExecutionId, parentExecutionId, dagNodeId, status },
      connectionId,
      logger,
    });
  } catch (hookErr) {
    const msg = hookErr instanceof Error ? hookErr.message : String(hookErr);
    logger.error('[DAG] onDagNodeTerminal failed - marking parent failed', {
      parentId: parentExecutionId,
      childExecutionId,
      error: msg,
    });
    if (parentExecutionId) {
      // A failed write leaves the outcome unknown, so it still notifies; only a declined write (parent already terminal) skips.
      const parentMarkedFailed = await failExecution(
        logger,
        parentExecutionId,
        { message: `DAG completion hook failed: ${msg}` },
        context
      ).catch(markErr => {
        logger.error('[DAG] markFailed on parent also failed', {
          parentId: parentExecutionId,
          error: markErr instanceof Error ? markErr.message : String(markErr),
        });
        return true;
      });
      if (!parentMarkedFailed) {
        logger.info('[DAG] Parent already terminal, skipping failure notification', { parentId: parentExecutionId });
        return;
      }
      await sendWs('failed', { executionId: parentExecutionId, reason: 'dag_hook_error' });
      // This sender belongs to the child's dispatch, so the parent's push is published explicitly.
      await publishAgentTerminalPush(
        { executionId: parentExecutionId, outcome: 'failed' },
        createAgentPushDeps(logger),
        logger
      );
      await endAgentLiveActivity(
        { executionId: parentExecutionId, outcome: 'failed' },
        createAgentPushDeps(logger),
        logger
      );
    }
  }
}

type RunnableModelAccess = { ok: true; models: ModelInfo[] } | { ok: false; reason: 'model_configuration_unavailable' };

/**
 * The catalog models this user may run: the admission rule a chat turn applies to its
 * model (`ChatCompletionInvoke`), via `filterRunnableModels`. Runs and subagents are
 * refused, or fall back to the parent's model, rather than run on anything else.
 */
async function loadRunnableModels(
  models: ModelInfo[],
  user: IUserDocument,
  logger: Logger
): Promise<RunnableModelAccess> {
  let setting: Awaited<ReturnType<typeof adminSettingsRepository.findOne>>;
  try {
    setting = await adminSettingsRepository.findOne({ settingName: 'llmModelConfigurations' });
  } catch (err) {
    // Fail closed, like the entitlement read below: an unread configuration could be the one
    // disabling or gating this model.
    logger.warn('[AgentExecutor] failed to read model configurations; treating every model as unavailable', {
      err,
    });
    return { ok: false, reason: 'model_configuration_unavailable' };
  }
  const configurations = Array.isArray(setting?.settingValue) ? (setting.settingValue as LLMModelConfig[]) : [];
  const isAdmin = user.isAdmin ?? false;
  const needsEntitlements = !isAdmin && configurations.some(config => (config.allowedEntitlements?.length ?? 0) > 0);
  const entitlementKeys = needsEntitlements
    ? await getUserEntitlements(user).catch(err => {
        logger.warn('[AgentExecutor] entitlement lookup failed; treating the user as holding none', { err });
        return [];
      })
    : [];
  return { ok: true, models: filterRunnableModels(models, configurations, user.tags ?? [], isAdmin, entitlementKeys) };
}

function subagentUsageMeta(
  models: ModelInfo[],
  model: string,
  completionInfo: AgentResult['completionInfo'],
  logger: Logger
): SubagentUsageMeta | undefined {
  const modelInfo = models.find(m => m.id === model);
  if (!modelInfo) return undefined;
  try {
    return buildSubagentUsageMeta(modelInfo, model, completionInfo);
  } catch (err) {
    logger.warn('[AgentExecutor] failed to price subagent usage; usage event skipped', { model, err });
    return undefined;
  }
}

/**
 * Debits a subagent's own LLM spend from the run's payer (the org pool when org-billed),
 * the same wallet the parent's iterations settle against, and records the usage event the
 * in-chat delegation path records (ToolBuilder's onSubagentCredits). Logged rather than
 * thrown, so a billing failure never replaces the subagent's terminal status.
 */
async function chargeSubagentTokens(
  args: {
    user: IUserDocument;
    organization: Parameters<typeof creditService.deductCreditsWithOrgSupport>[0]['organization'];
    sessionId: string;
    questId: string;
    model: string;
    completionInfo: Pick<
      AgentResult['completionInfo'],
      'totalCredits' | 'totalInputTokens' | 'totalOutputTokens' | 'totalCacheReadTokens' | 'totalCacheWriteTokens'
    >;
    apiKeyId?: string;
    /** Absent when the model can't be resolved; no event is fabricated from zeros then. */
    usage: SubagentUsageMeta | undefined;
    /** Resolves `model` when a restricted run's usage priced the substitute instead. */
    models: ModelInfo[];
  },
  logger: Logger
): Promise<void> {
  const { completionInfo } = args;
  // Same basis as the chat and iteration counters: input, cache reads and writes, and output.
  await recordShadowTokenUsage(
    args.user,
    (completionInfo.totalInputTokens ?? 0) +
      (completionInfo.totalCacheReadTokens ?? 0) +
      (completionInfo.totalCacheWriteTokens ?? 0) +
      (completionInfo.totalOutputTokens ?? 0),
    { cache: cacheRepository }
  );
  const credits = args.completionInfo.totalCredits ?? 0;
  if (credits > 0) {
    await creditService
      .deductCreditsWithOrgSupport(
        {
          type: 'text_generation_usage',
          user: args.user,
          organization: args.organization,
          credits,
          sessionId: args.sessionId,
          questId: args.questId,
          model: args.model,
          inputTokens: args.completionInfo.totalInputTokens ?? 0,
          outputTokens: args.completionInfo.totalOutputTokens ?? 0,
          cacheReadTokens: args.usage?.cacheReadTokens || undefined,
          cacheWriteTokens: args.usage?.cacheWriteTokens || undefined,
          apiKeyId: args.apiKeyId,
        },
        {
          db: {
            creditTransactions: creditTransactionRepository,
            users: userRepository,
            organizations: organizationRepository,
          },
        }
      )
      .then(() => recordKeySpendSafely(args.apiKeyId, credits, keySpendMeterDb, logger))
      .catch(err =>
        logger.error('[AgentExecutor] failed to charge subagent usage', {
          credits,
          model: args.model,
          error: err instanceof Error ? err.message : String(err),
        })
      );
  }
  const { usage } = args;
  // A run that stopped before its first model call reports no tokens; there is nothing to record.
  const reportedTokens = usage
    ? usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
    : 0;
  if (usage && reportedTokens > 0) {
    // The row names the model the user asked for; executedModel keeps the substitute for cost.
    const recorded = (usage.model !== args.model && args.models.find(m => m.id === args.model)) || {
      id: usage.model,
      backend: usage.provider,
    };
    await recordToolUsageEvent(
      { usageEvents: usageEventRepository },
      logger,
      'delegate_to_agent',
      buildToolUsageEvent({
        quest: { id: args.questId, sessionId: args.sessionId },
        user: args.user,
        organization: args.organization,
        provider: recorded.backend,
        model: recorded.id,
        ...executedModelFields(recorded, { id: usage.model, backend: usage.provider }),
        costUsd: usage.usdCost,
        creditsCharged: credits,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cachedInputTokens: usage.cacheReadTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
        finishReason: usage.finishReason,
        priceStamp: usage.priceStamp,
      })
    );
  }
}

const ROOT_EXECUTION_IDS_CACHED = 1_000;
const rootExecutionIds = new Map<string, string>();
/** A child's top-level run, which never changes: walked once per child per warm container, not per invocation. */
async function rootExecutionIdOf(childExecutionId: string): Promise<string> {
  const known = rootExecutionIds.get(childExecutionId);
  if (known) return known;
  const root = await agentExecutionRepository.findRootExecutionId(childExecutionId);
  const oldest = rootExecutionIds.keys().next().value;
  if (oldest !== undefined && rootExecutionIds.size >= ROOT_EXECUTION_IDS_CACHED) rootExecutionIds.delete(oldest);
  rootExecutionIds.set(childExecutionId, root);
  return root;
}

/**
 * Runs a subagent that was dispatched to its own Lambda (either via `background: true`
 * or via the parent's mid-poll handoff when running out of time). The child doc
 * already has `subagentConfig` populated by the orchestrator; we resolve the agent
 * definition via `ServerAgentStore`, construct an in-process orchestrator (no
 * tracker - this Lambda IS the lifecycle owner), and run the agent to completion.
 *
 * All progress events flow to the parent's WebSocket connection as `subagent_*`
 * events, identical to the in-process subagent path. The parent's resume-after-
 * handoff path (in `processExecution`) polls this execution's terminal status
 * and injects the result into the parent's tool history.
 *
 * Credit billing: the child's token spend (`chargeSubagentTokens`) and generated
 * media (`settleSubagentMediaUsage`) are deducted from the payer's wallet, and the
 * child's own `totalCreditsUsed` audit counter is updated via `incrementCreditsUsed`.
 * A DAG parent rolls that counter up when the DAG hook wakes it (see the DAG resume
 * path in `processExecution`); the rollup is audit only, never a second charge.
 *
 * KNOWN LIMITATION - no per-iteration checkpointing or self-dispatch.
 * Unlike the top-level `processExecution`, this handler runs `agent.run()` to
 * completion in a single Lambda invocation. There's no checkpoint loop and no
 * SQS self-dispatch on Lambda timeout. The realistic failure mode is a
 * `very_thorough` (10-min budget) subagent whose cold start + slow MCP tools
 * push past Lambda's 15-min budget - the child doc would be left in `running`
 * status with no recovery. Bounded in practice by `SUBAGENT_TIMEOUT_BY_THOROUGHNESS`
 * in the orchestrator (2/5/10min < 15min budget) plus the abort poller below.
 *
 * TODO (Phase 2 follow-up): port the top-level iteration loop here so dispatched
 * children also checkpoint + self-dispatch.
 */
async function processSubagentDispatch(
  childExecutionId: string,
  connectionId: string,
  context: Context,
  logger: Logger,
  depth?: number
): Promise<void> {
  logger.updateMetadata({ executionId: childExecutionId, role: 'subagent_dispatch' });
  // Viewers subscribe to the top-level run, so child frames fan out to the root's viewers.
  const rootExecutionId = await rootExecutionIdOf(childExecutionId).catch(() => undefined);
  const sendWs = createWsSender(connectionId, logger, rootExecutionId);

  let parentId: string | undefined;
  let agentName: string | undefined;
  // Hoisted so the outer catch (which has no access to `child`) can still fire the
  // DAG completion hook on a fatal error - see `fireDagNodeTerminalOnRefusal`.
  let dagNodeId: string | undefined;
  let dagParentExecutionId: string | undefined;

  try {
    const child = await agentExecutionRepository.findById(childExecutionId);
    if (!child) throw new Error(`Subagent execution ${childExecutionId} not found`);
    if (!child.subagentConfig) {
      throw new Error(`Subagent execution ${childExecutionId} is missing subagentConfig`);
    }

    parentId = child.parentExecutionId ?? child.spawnedByExecutionId ?? childExecutionId;
    agentName = child.subagentConfig.agentName;
    dagNodeId = child.dagNodeId;
    dagParentExecutionId = child.parentExecutionId;

    // Check abort flag before claiming.
    if (child.abortedAt) {
      await agentExecutionRepository.markAborted(childExecutionId);
      await sendWs('subagent_failed', {
        executionId: parentId,
        childExecutionId,
        agentName,
        error: 'Subagent was aborted before start',
        isTimeout: false,
      });
      await fireDagNodeTerminalOnRefusal({
        context,
        dagNodeId,
        parentExecutionId: dagParentExecutionId,
        childExecutionId,
        connectionId,
        logger,
        sendWs,
        status: 'aborted',
      });
      return;
    }

    // Atomic CAS: only the first dispatched Lambda claims the child. Deliberately
    // does NOT fire the DAG completion hook on a lost race: the winning Lambda owns
    // this child and will complete it (success or failure) through its own normal
    // path, firing the hook itself then. Firing it here too would report a false
    // terminal status for a child that may still succeed.
    const claimed = await agentExecutionRepository.claimExecution(childExecutionId, ['pending'], 'running');
    if (!claimed) {
      logger.warn('[CAS] Another Lambda already claimed this subagent, exiting gracefully', {
        actualStatus: child.status,
      });
      return;
    }
    await agentExecutionRepository.updateConnectionId(childExecutionId, connectionId);

    // Auth + ownership checks (mirror processExecution).
    const storedUser = await User.findById(child.userId);
    if (!storedUser) throw new Error(`User ${child.userId} not found`);
    // A child queued before its account was blocked must not start: refuse before any setup or provider call.
    const entryAccountDenial = aiAccessDeniedMessage(storedUser as IUserDocument);
    if (entryAccountDenial) {
      logger.warn('[SubagentDispatch] Account can no longer use AI; refusing to start subagent');
      await failExecution(logger, childExecutionId, { message: entryAccountDenial }, context);
      await sendWs('subagent_failed', {
        executionId: parentId,
        childExecutionId,
        agentName,
        error: 'account_blocked',
        isTimeout: false,
      });
      await fireDagNodeTerminalOnRefusal({
        context,
        dagNodeId,
        parentExecutionId: dagParentExecutionId,
        childExecutionId,
        connectionId,
        logger,
        sendWs,
      });
      return;
    }
    await resolveRoleAdminPermissions(storedUser);
    const user = child.adminRoleWithheld ? withholdAdminRole(storedUser) : storedUser;
    const thinkingVisibility = await resolveThinkingVisibility(user as IUserDocument);
    const loadedSession = await sessionRepository.findById(child.sessionId);
    if (!loadedSession) throw new Error(`Session ${child.sessionId} not found`);
    if (loadedSession.userId !== child.userId) {
      await failExecution(logger, childExecutionId, { message: 'Session ownership validation failed' }, context);
      await sendWs('subagent_failed', {
        executionId: parentId,
        childExecutionId,
        agentName,
        error: 'unauthorized',
        isTimeout: false,
      });
      await fireDagNodeTerminalOnRefusal({
        context,
        dagNodeId,
        parentExecutionId: dagParentExecutionId,
        childExecutionId,
        connectionId,
        logger,
        sendWs,
      });
      return;
    }
    const session = withRunIsolation(
      await applyWorkspaceSessionSettings(loadedSession, { user, logger }, premiumWorkspaceSessionSettings),
      child
    );
    const organization = child.organizationId ? await organizationRepository.findById(child.organizationId) : null;
    const orgModelPolicy = readOrgModelPolicy(organization?.modelPolicy);

    // Pre-flight credit check.
    const availableCredits = organization
      ? (organization.currentCredits ?? 0)
      : ((user as IUserDocument).currentCredits ?? 0);
    if (availableCredits <= 0) {
      await failExecution(
        logger,
        childExecutionId,
        {
          message: 'Insufficient credits to run subagent',
        },
        context
      );
      await sendWs('subagent_failed', {
        executionId: parentId,
        childExecutionId,
        agentName,
        error: 'insufficient_credits',
        isTimeout: false,
      });
      await fireDagNodeTerminalOnRefusal({
        context,
        dagNodeId,
        parentExecutionId: dagParentExecutionId,
        childExecutionId,
        connectionId,
        logger,
        sendWs,
      });
      return;
    }

    // Org-billed per-member cap, mirroring the parent gate in processExecution. Every
    // DAG node and every delegated subagent lands here as a fresh execution (never an
    // aggregation-only wake, since only the top-level parent can be resumed from
    // `awaiting_dag_children`), so this always applies - no exemption needed. Without
    // it, a capped-out member could dispatch unlimited child work through the
    // org-pool-only check above, which does not see the per-member limit at all.
    if (organization && creditService.isMemberAtOrOverCap(organization, child.userId)) {
      logger.warn('[Credits] Member credit cap reached; refusing to start subagent', {
        used: creditService.getMemberUsedCredits(organization, child.userId),
        cap: creditService.getMemberCreditCap(organization, child.userId),
      });
      await failExecution(
        logger,
        childExecutionId,
        {
          message: creditService.MEMBER_CREDIT_CAP_MESSAGE,
        },
        context
      );
      await sendWs('subagent_failed', {
        executionId: parentId,
        childExecutionId,
        agentName,
        error: 'insufficient_credits',
        isTimeout: false,
      });
      await fireDagNodeTerminalOnRefusal({
        context,
        dagNodeId,
        parentExecutionId: dagParentExecutionId,
        childExecutionId,
        connectionId,
        logger,
        sendWs,
      });
      return;
    }

    // Resolve LLM + models.
    const apiKeyTable = await apiKeyService.getEffectiveLLMApiKeys(child.userId, {
      db: { apiKeys: apiKeyRepository, adminSettings: adminSettingsRepository },
      getSettingsByNames,
    });
    // Resolved for the CHILD's user, the identity its tools use for their own keys at call time
    // (toolDeps.userId below), and handed the key table above so it is not read twice. Fail-closed
    // for the same reason as the parent path: nobody is in the loop to add a missing key mid-run.
    const [models, toolAvailability] = await Promise.all([
      getAvailableModels(apiKeyTable as ApiKeyTable),
      resolveToolAvailability(
        child.userId,
        { db: { apiKeys: apiKeyRepository, adminSettings: adminSettingsRepository } },
        { onLookupError: 'unavailable', logger, llmKeys: apiKeyTable }
      ),
    ]);
    const childModel = resolveDeprecatedModelId(child.model, 'agentExecutorChild');
    const modelInfo = models.find((m: { id: string }) => m.id === childModel);
    // Substitute only the executing model; see resolveShadowModelInfo.
    const { settings: shadowSettings, modelInfo: shadowModelInfo } = await resolveShadowRouting({
      user,
      requested: modelInfo,
      models,
      adminSettings: adminSettingsRepository,
      orgModelPolicy,
      logger,
    });
    const runModel = shadowModelInfo ? shadowModelInfo.id : childModel;
    const overTokenCap = shadowSettings
      ? !(await reserveShadowTokenBudget(user, shadowSettings.dailyTokenCap, { cache: cacheRepository }))
      : false;

    // The parent's admission rules, applied to this child's own model and balance: the model
    // must be runnable by this user, and with enforcement on the balance must cover the first
    // iteration (see `nextIterationCredits`), not merely be above zero.
    const modelAccess = await loadRunnableModels(models, user as IUserDocument, logger);
    const runnableModels = modelAccess.ok ? modelAccess.models : [];
    const enforceCredits =
      modelAccess.ok && (await adminSettingsRepository.getSettingsValue('enforceCredits')) === true;
    const refusal = !modelAccess.ok
      ? { message: 'Unable to load model configuration. Please retry.', error: modelAccess.reason }
      : modelInfo && !runnableModels.includes(modelInfo)
        ? { message: `Model "${childModel}" is not available to this user`, error: 'model_unavailable' }
        : overTokenCap ||
            (enforceCredits && modelInfo && uncoveredIterationCredits(availableCredits, modelInfo, 0) !== undefined)
          ? { message: 'Insufficient credits to run subagent', error: 'insufficient_credits' }
          : null;
    // Every pre-start refusal fails the child the same way: mark it failed, tell the parent, and
    // terminate its DAG node so the parent's wake is not left waiting on it.
    const refuseSubagent = async ({
      message,
      error,
      failureReason,
    }: {
      message: string;
      error: string;
      failureReason?: 'credit_cap';
    }) => {
      logger.warn('[SubagentDispatch] Refusing to start subagent', { model: childModel, reason: error });
      await failExecution(logger, childExecutionId, { message, ...(failureReason && { failureReason }) }, context);
      await sendWs('subagent_failed', { executionId: parentId, childExecutionId, agentName, error, isTimeout: false });
      await fireDagNodeTerminalOnRefusal({
        context,
        dagNodeId,
        parentExecutionId: dagParentExecutionId,
        childExecutionId,
        connectionId,
        logger,
        sendWs,
      });
    };
    // The child's own subject: its key, its billed org and, unless an org-billed key spends, its user. A failed
    // read throws into the outer catch, which fails the child: it never runs unchecked.
    const readSpendFreezeDenial = createSpendFreezeDenialReader(
      { userId: child.userId, organizationId: child.organizationId, apiKeyId: child.apiKeyId },
      spendFreezeReadDeps
    );
    const spendFreezeDenial = await readSpendFreezeDenial();
    if (spendFreezeDenial) {
      await refuseSubagent({ message: spendFreezeDenial, error: SPEND_FROZEN_STOP_REASON });
      return;
    }
    if (refusal) {
      await refuseSubagent(refusal);
      return;
    }
    // A background subagent of a capped loop run spends from that run's cap, not from its own `creditCap`: that is
    // only what was left when it was spawned, and its siblings were given the same remainder.
    const spawnerId = child.loopSpendId && child.creditCap != null ? child.spawnedByExecutionId?.toString() : undefined;
    const readSharedCapDenial = spawnerId
      ? createSharedCapReader({
          creditCap: (await agentExecutionRepository.findById(spawnerId))?.creditCap ?? child.creditCap!,
          modelInfo,
          readPoolSpent: () => readRunSpend(spawnerId),
          logger,
        })
      : undefined;
    const sharedCapDenial = await readSharedCapDenial?.(0);
    if (sharedCapDenial) {
      await refuseSubagent({ message: sharedCapDenial, error: 'credit_cap', failureReason: 'credit_cap' });
      return;
    }

    const llm = getLlmByModel(apiKeyTable as ApiKeyTable, {
      modelInfo: shadowModelInfo ?? modelInfo,
      logger,
      endUserId: child.userId,
    });
    // Same as the parent run: an id the catalog no longer carries fails this child cleanly.
    if (!llm) {
      await refuseSubagent({ message: `Model "${childModel}" is no longer available`, error: 'model_unavailable' });
      return;
    }
    llm.currentModel = runModel;
    const childRunnableModels = shadowSettings
      ? [shadowModelInfo ?? modelInfo].filter((m): m is NonNullable<typeof m> => !!m)
      : runnableModels;

    const modelAdmission = await createModelAdmission(user as IUserDocument, models, false, {
      feature: 'chat',
      viaApiKey: executionTurnAuth(child).authOrigin === 'apiKey',
      organizationId: child.organizationId,
      orgModelPolicy,
    });
    const admissionRefusal = await modelAdmission.assert(childModel).then(
      () => null,
      (err: Error) => err
    );
    if (admissionRefusal) {
      await refuseSubagent({ message: admissionRefusal.message, error: 'model_not_admitted' });
      return;
    }

    // Resolve agent definition (built-in + user/org-scoped overlays).
    let userAgents: ServerAgentDefinition[] = [];
    let orgAgents: ServerAgentDefinition[] = [];
    try {
      const userStored = await agentRepository.listForUser(child.userId);
      userAgents = await admitAgentDefinitions(
        pickRunnableAgents(userStored).map(toServerAgentDefinition),
        modelAdmission
      );
    } catch (err) {
      logger.warn('[AgentStore] Failed to load user agents for subagent dispatch', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (child.organizationId) {
      try {
        const orgStored = await agentRepository.listForOrganization(child.organizationId);
        orgAgents = await admitAgentDefinitions(
          pickRunnableAgents(orgStored).map(toServerAgentDefinition),
          modelAdmission
        );
      } catch (err) {
        logger.warn('[AgentStore] Failed to load org agents for subagent dispatch', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // Rebuild MCP tools on THIS invocation - a re-dispatched subagent runs in its
    // own Lambda, so the top-level path's load does not carry over. See Task 3.
    // Gated on the same session isolation contract as the top-level load: this dispatch runs in
    // its own Lambda, so an unguarded load here would hand a subagent every personal MCP server
    // in a session whose whole point is not having them.
    const { mcpToolsByServer, serverAgentConfig, autoApprovedCustomToolNames, approvalRequiredCustomToolNames } =
      await loadMcpToolsForSession(session, child.userId, logger);
    const agentStore = new ServerAgentStore(serverAgentConfig, { userAgents, orgAgents });
    const agentDef = agentStore.getAgent(agentName);
    if (!agentDef) {
      await failExecution(
        logger,
        childExecutionId,
        {
          message: `Unknown agent: ${agentName}`,
        },
        context
      );
      await sendWs('subagent_failed', {
        executionId: parentId,
        childExecutionId,
        agentName,
        error: `Unknown agent: ${agentName}`,
        isTimeout: false,
      });
      await fireDagNodeTerminalOnRefusal({
        context,
        dagNodeId,
        parentExecutionId: dagParentExecutionId,
        childExecutionId,
        connectionId,
        logger,
        sendWs,
      });
      return;
    }

    // Build the full tool set - same as the top-level path. The orchestrator filters
    // these per agentDef.allowedTools/deniedTools.
    // The parent run's message and workbench files; the child row carries none of its own.
    const parentRun = child.parentExecutionId
      ? await agentExecutionRepository.findById(child.parentExecutionId)
      : undefined;
    const mediaRoot = await resolveMediaRoot(child, id => agentExecutionRepository.findById(id));
    const mediaQuestId = mediaRoot?.linkedQuestId;
    const mediaToolNames =
      mediaRoot && mediaQuestId
        ? applySessionToolPolicy({
            toolNames: (mediaRoot.resolvedEnabledTools ?? []).filter(
              name =>
                ['image_generation', 'edit_image', 'audio_generation', 'video_generation', 'music_generation'].includes(
                  name
                ) && !mediaRoot.profileDeniedTools?.includes(name)
            ),
            session,
            profileDeniedTools: mediaRoot.profileDeniedTools,
            scopeDeniedTools: child.scopeDeniedTools,
            hasAttachments: false,
            logger,
          })
        : [];
    const mediaCaller = {
      userId: child.userId,
      organizationId: child.organizationId,
      apiKeyId: mediaRoot?.apiKeyId ?? child.apiKeyId,
      questId: mediaQuestId,
    };
    // A dispatched child (subagent or DAG node) cannot pause for approval, so its tool calls
    // are refused unless the parent's lists, copied onto its row at creation, allow them.
    const childToolPermissions = {
      approvedTools: withAutoApprovedCustomTools(
        child.approvedTools,
        autoApprovedCustomToolNames,
        approvalRequiredCustomToolNames
      ),
      deniedTools: child.deniedTools ?? [],
    };
    // A subagent's task is written by its parent model, so its URLs are the root run's.
    const urlProvenance = new UrlProvenance();
    urlProvenance.recordMessages((mediaRoot?.checkpoint as AgentCheckpoint | undefined)?.messages ?? []);
    const toolDeps: ToolBuilderDeps = {
      urlProvenance,
      userId: child.userId,
      user: user as IUserDocument,
      getEntitlements: () => getUserEntitlements(user),
      logger,
      thinkingVisibility,
      organizationId: child.organizationId,
      ...executionTurnAuth(child),
      // Delegated subagent: thread retrieval exclusion here too (same fail-open risk as the
      // parent toolbelt). Session is resolved above from the child's sessionId.
      retrievalFilter: toRetrievalFilter(session),
      // Narrow the knowledge tools to the lake this session is FOR, same as the chat path. Without
      // it an agent delegated from a lake-scoped session searches every lake its owner can reach.
      sessionRetrievalTags: session.retrievalTags,
      // Reader opt-in consent, threaded unvetted like sessionPreauthorizedLakeIds below: the
      // ownership gate above already confirmed the session belongs to this run, so there is no
      // separate acting principal to vet against (unlike the chat path's ChatCompletionProcess,
      // which can run on someone else's session and needs vetReaderConsentDatalakeTags for that).
      sessionReaderConsentDatalakeTags: session.retrievalTags,
      // Its sidecar, and NOT optional to forward: without it an empty scope reads as "no lake
      // opinion" and the agent searches every lake its owner can reach - the opposite of what a
      // deliberate no-lake session asked for. See sessionGroundsOnNoLake.
      sessionLakeScopeExplicit: session.lakeScopeExplicit,
      sessionIncludeLibraryFiles: libraryFlagForScope(session),
      sessionKbMaxSearches: session.kbMaxSearches,
      sessionKbMaxRetrieves: session.kbMaxRetrieves,
      // Without it a library-off session's delegated agent cannot open the files attached to it.
      attachedFileIds: attachedFileIdsForRun(
        parentRun ?? undefined,
        runSessionKnowledgeIds(child, session.knowledgeIds)
      ),
      // Same seam as the parent run: a subagent's decision bills through the shared runner.
      decide: params => runDecisionTool({ ...params, source: 'agent' }),
      // Manage-but-not-member admission, threaded unvetted: the ownership gate above already
      // confirmed the session belongs to this run before this ToolBuilderDeps is built.
      sessionPreauthorizedLakeIds: session.preauthorizedLakeIds,
      followedLakeIds: await resolveRunFollowedLakeIds(child, logger),
      // `suppressLakeArms` is deliberately NOT threaded, and the reason is worth stating because the
      // obvious one is wrong: it is not a session field. `personalCorpusOnly` is computed per TURN by
      // ChatCompletionProcess from an attachment read plus a lake-reachability probe, neither of which
      // this surface performs - so there is nothing here to forward. Giving a delegated agent the same
      // suppression means running that predicate on this surface, which is real work rather than a
      // passthrough. Until then an agent delegated from a personal-corpus session searches the
      // caller's lakes; it is bounded by that caller's own entitlements, never another tenant's.
      db: {
        apiKeys: apiKeyRepository,
        adminSettings: adminSettingsRepository,
        fabfiles: fabFileRepository,
        fabfilechunks: fabFileChunkRepository,
        // A tool that re-reads the owner by id must see the role withheld above, not the stored one.
        users: child.adminRoleWithheld ? ownerWithheldUsers(child.userId, userRepository) : userRepository,
        projects: projectRepository,
        dataLakes: dataLakeRepository,
        dataLakeAccessGrants: dataLakeAccessGrantRepository,
        spaceMembership: lakeSpaceMembership,
        fallbackLakeSettings: fallbackLakeSettingsRepository,
        // Required for the Lattice opt-in pool below to actually work: the
        // Lattice tools persist models to Mongo and reload them by ObjectId on
        // subsequent calls. Without this adapter they fall back to an in-memory
        // id that fails the ObjectId guard, silently breaking the
        // create->populate->query chain (same wiring as the top-level path).
        latticeModels: latticeModelRepository,
        // Audit trail for images blocked by the image_generation/edit_image tools'
        // moderation gate. The gate itself is unconditional (constructed
        // inline in the tool) - this only wires the incident record, not the block.
        imageModerationIncidents,
        organizations: organizationRepository,
        lakeAccessEvents: lakeAccessEventRepository,
        scopedSettings: scopedSettingsRepository,
        ...lakeWriteToolDb,
        // Without this the image_generation/edit_image tools' recordGeneratedImages() silently
        // no-ops for every image a delegated subagent generates (same gap as the top-level path).
        // `quests` + `findAllByIds`: edit_image's generated-image owner lookup, as on the top-level path.
        sessions: {
          incrementImageCount: sessionRepository.incrementImageCount.bind(sessionRepository),
          findAllByIds: sessionRepository.findAllByIds.bind(sessionRepository),
        },
        quests: questRepository,
      },
      sessionRepository,
      storage: getFilesStorage(),
      imageGenerateStorage: getGeneratedImageStorage(),
      imageProcessorLambdaName: Resource.ImageProcessor.name,
      llm,
      model: runModel,
      precomputed: { adminSettingsEnforceCredits: false, models },
      subagentModels: childRunnableModels,
      substituteIdentity: shadowModelInfo
        ? {
            substituteId: shadowModelInfo.id,
            identityId: childModel,
            displayName: modelInfo?.name,
            chargedModel: modelInfo,
          }
        : undefined,
      apiKeyTable: apiKeyTable as ApiKeyTable,
      // Same dependency gate as the top-level path: the delegate tool is injected as an
      // object keyed on this dep, so a CHILD whose own record denies delegate_to_agent
      // is enforced here or nowhere. The child gets no dagDispatcher, so only the
      // delegate surface is load-bearing on this site.
      agentStore: delegationOffer({ profileDeniedTools: agentDef.deniedTools, session }).offerDelegate
        ? agentStore
        : undefined,
      // Propagate delegation depth so the dispatched orchestrator's delegate_to_agent
      // tool starts at the right level and the depth cap fires correctly.
      depth,
      // This dispatched subagent's own in-process delegation needs the same gate as the
      // top-level path - a grandchild delegated in-process here is otherwise unchecked.
      // See `buildInProcessCreditCapCheck` for why this re-fetches rather than reusing
      // the `organization` snapshot captured above.
      checkMemberCreditCap: buildInProcessCreditCapCheck(organizationRepository, child.organizationId, child.userId),
      checkInsufficientCredits: buildInProcessBalanceCheck(enforceCredits, models, () =>
        readPayerBalance({ organizationId: child.organizationId, userId: child.userId })
      ),
      toolPermissions: childToolPermissions,
      modelAdmission,
    };
    const pendingMediaUsage: PendingToolUsage = {
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    // Awaited before either terminal write, so a frozen Lambda cannot drop a grandchild's charge.
    const grandchildCharges: Promise<void>[] = [];
    let grandchildCredits = 0;
    const settleTokenCost = async (
      model: string,
      completionInfo: Parameters<typeof chargeSubagentTokens>[0]['completionInfo'],
      usage: SubagentUsageMeta | undefined
    ): Promise<void> => {
      await chargeSubagentTokens(
        {
          models,
          user: user as IUserDocument,
          organization,
          sessionId: child.sessionId,
          questId: child.questId,
          model: model === runModel ? childModel : model,
          completionInfo,
          apiKeyId: child.apiKeyId,
          usage,
        },
        logger
      );
      const credits = completionInfo.totalCredits ?? 0;
      if (credits > 0) {
        // An audit failure must not re-enter the charge path or replace the subagent's result.
        await agentExecutionRepository
          .incrementCreditsUsed(childExecutionId, credits)
          .catch(err =>
            logger.error('[SubagentDispatch] failed to record token audit credits', { childExecutionId, credits, err })
          );
      }
    };
    const foldSubagentMediaUsd = (phase: MediaCostPhase, toolName: string, data: unknown) =>
      foldGeneratedMediaUsd({
        phase,
        toolName,
        data,
        models,
        pending: pendingMediaUsage,
        estimateUsd: estimateGeneratedMediaUsd,
        onError: err =>
          logger.warn(`[SubagentDispatch] failed to estimate ${toolName} media cost; not billed`, { err }),
      });
    const toolCallbacks: ToolBuilderCallbacks = {
      onStatusUpdate: async changes => {
        await publishRunGenerationJobs({
          jobs: changes?.generationJobs,
          questId: mediaQuestId,
          executionId: mediaRoot?.id ?? parentId ?? childExecutionId,
          questRepository,
          sendWs,
          logger,
        });
        // KNOWN GAP (#1867): a dispatched subagent's retrieval calls are not accumulated here.
        // Unlike images (addImagesByAgentExecutionId below), there is no equivalent
        // mergeRetrievalByAgentExecutionId write path onto the parent's Quest, so a nested
        // subagent that calls a knowledge tool leaves no retrieval record on the diagnosis
        // panel for that turn. Tracked as a fast-follow rather than added here.
        //
        // A subagent has no Quest of its own and runs in a separate Lambda from the parent,
        // so any images it generates would never reach the chat bubble. Write them onto the
        // PARENT's Quest so they render inline alongside the parent's images ($addToSet keeps
        // both sets - see addImagesByAgentExecutionId). Best-effort: the file is already a
        // session FabFile (visible in the Knowledge Base) regardless of this write.
        //
        // `parentId` is the IMMEDIATE parent (parentExecutionId ?? spawnedByExecutionId ??
        // self). Only the top-level run has a Quest (created by handleStart), so for a nested
        // subagent - whose immediate parent is itself a subagent with no Quest - this update
        // matches nothing and is a no-op. That's acceptable: the image still persists as a
        // session FabFile and shows in the Knowledge Base; only the inline grid misses it.
        if (changes?.images?.length && parentId) {
          await questRepository.addImagesByAgentExecutionId(parentId, changes.images).catch(err =>
            logger.warn('[SubagentDispatch] failed to attach generated images to parent quest', {
              error: err instanceof Error ? err.message : String(err),
            })
          );
        }
      },
      // Same phase routing as the top-level run's callbacks; settled once the run ends (see
      // `settleMediaCost`).
      onToolStart: async (toolName, data) => foldSubagentMediaUsd('start', toolName, data),
      onToolFinish: async (toolName, data) => foldSubagentMediaUsd('finish', toolName, data),
      // Same Quest the top-level run writes to: the Confirm card reads it from there.
      onPendingAction: action =>
        publishRunPendingAction({
          executionId: parentId,
          questId: child.linkedQuestId,
          action,
          questRepository,
          sendWs,
          logger,
          approvalPush: {
            userId: child.userId,
            sessionId: child.sessionId,
            sessionDeepLink,
            publish: event => publishPushNotification(event, logger),
          },
        }),
      sessionId: child.sessionId,
      questId: mediaQuestId ?? child.linkedQuestId,
      // This subagent's own in-process delegations (no tracker is wired here, so the
      // orchestrator never dispatches them and this is their only charge).
      onSubagentCredits: async (credits, meta) => {
        grandchildCredits += credits;
        const charge = settleTokenCost(
          meta?.model ?? runModel,
          {
            totalCredits: credits,
            totalInputTokens: meta?.inputTokens ?? 0,
            totalOutputTokens: meta?.outputTokens ?? 0,
          },
          meta
        );
        grandchildCharges.push(charge);
        await charge;
      },
    };
    const subagentToolConfig = buildSubagentToolConfig({
      model: runModel,
      apiKeyTable: shadowSettings ? undefined : (apiKeyTable as ApiKeyTable),
      imageConfig: child.imageConfig ?? mediaRoot?.imageConfig,
      audioConfig: child.audioConfig ?? mediaRoot?.audioConfig,
      audioJobs: await buildAgentAudioToolJobs(
        { ...mediaCaller, toolEnabled: mediaToolNames.includes('audio_generation') },
        getAgentAudioToolJobsDeps(logger)
      ),
      imageJobConfig: await buildAgentImageToolConfig(
        {
          ...mediaCaller,
          selection: child.imageConfig ?? mediaRoot?.imageConfig,
          toolEnabled: mediaToolNames.includes('image_generation') || mediaToolNames.includes('edit_image'),
        },
        getAgentImageToolConfigDeps(logger)
      ),
      videoConfig: await buildAgentVideoToolConfig(
        { ...mediaCaller, toolEnabled: mediaToolNames.includes('video_generation') },
        getAgentVideoToolConfigDeps(logger)
      ),
      musicConfig: await buildAgentMusicToolConfig(
        { ...mediaCaller, toolEnabled: mediaToolNames.includes('music_generation') },
        getAgentMusicToolConfigDeps(logger)
      ),
      imageUrlSigningSecret: signingKey('search-image-url'),
    });

    // Lattice opt-in pool for this subagent (and any grandchildren it delegates
    // to). Built unconditionally and granted only when the agent's `allowedTools`
    // names `lattice_*`; mirrors the top-level path so Lattice availability is
    // identical whether a subagent runs in-process or in its own Lambda.
    const subagentLatticeTools = buildSubagentLatticeToolPool(
      toolDeps,
      toolCallbacks,
      subagentToolConfig,
      toolAvailability,
      [...sessionDeniedTools(session), ...(child.scopeDeniedTools ?? [])]
    );

    // Created here rather than alongside its watchdog below because the tools built on the next
    // line need its signal: a tool that runs its own llm.complete (deep_research, blog_draft, ...)
    // otherwise keeps generating past both abort triggers. See ToolContext.getAbortSignal.
    const abortController = new AbortController();
    // Set when the per-iteration account check stops the run, so the terminal write reports the refusal
    // rather than a user abort. Mirrors stopBlockedAccountIteration on the parent loop.
    let accountDenial: string | null = null;
    let denialReason: string = 'account_blocked';
    const checkAccount = createSubagentAccountCheck({
      readAccessDenial: () => readUserAccessDenial(child.userId),
      onDenied: reason => {
        accountDenial = reason;
        denialReason = 'account_blocked';
        abortController.abort();
      },
      logger,
    });
    const checkSpendFreeze = createSubagentAccountCheck({
      readAccessDenial: readSpendFreezeDenial,
      onDenied: reason => {
        if (accountDenial !== null) return;
        accountDenial = reason;
        denialReason = reason === ACCOUNT_CHECK_FAILED_MESSAGE ? 'account_blocked' : SPEND_FROZEN_STOP_REASON;
        abortController.abort();
      },
      logger,
    });
    const createSharedCapCheck = (readCapDenial: NonNullable<typeof readSharedCapDenial>) => {
      let readSpend: (() => SubagentSpend) | undefined;
      const check = createSubagentAccountCheck({
        readAccessDenial: async () => {
          const spend = readSpend?.();
          // Everything this subagent will be billed for: the other runners of the shared cap see it before then.
          await agentExecutionRepository.recordLiveCredits(
            childExecutionId,
            (spend?.credits ?? 0) + grandchildCredits + usdToCreditsExpected(pendingMediaUsage.costUsd)
          );
          return readCapDenial(lastRequestInputTokens(spend?.turnUsage));
        },
        onDenied: reason => {
          if (accountDenial !== null) return;
          accountDenial = reason;
          denialReason = reason === ACCOUNT_CHECK_FAILED_MESSAGE ? 'account_blocked' : 'credit_cap';
          abortController.abort();
        },
        logger,
      });
      return (iteration: number, read: () => SubagentSpend) => {
        readSpend = read;
        return check(childExecutionId, iteration);
      };
    };
    const checkSharedCap = readSharedCapDenial && createSharedCapCheck(readSharedCapDenial);
    const denialFailure = (message: string) => ({
      message,
      ...(denialReason === 'credit_cap' && { failureReason: 'credit_cap' as const }),
    });

    const builtTools = buildSharedTools({ ...toolDeps, optInTools: subagentLatticeTools }, toolCallbacks, {
      enabledTools: mediaToolNames,
      getAbortSignal: () => abortController.signal,
      config: subagentToolConfig,
      orgToolPolicy: orgModelPolicy,
      contributedToolNames: premiumLlmToolNames,
      sessionDisabledTools: [...sessionDeniedTools(session), ...(child.scopeDeniedTools ?? [])],
      mcpToolsByServer,
      // Empty on purpose: buildSharedTools RETURNS only `tools` (agent-only MCP
      // tools are excluded from the return), and that return is passed as the
      // orchestrator's parentTools below. So MCP tools must land in `tools`
      // here; the dispatched agent's allowedTools (e.g. atlassian__*) scopes
      // them. Marking them agent-only here would hide them and reproduce the
      // 0-tools bug.
      agentOnlyMcpServers: [],
      toolAvailability,
    });
    if (!builtTools) throw new Error('Failed to build tools for dispatched subagent');
    const tools = withOrgToolPolicy(builtTools, organization, logger);

    await sendWs('subagent_started', {
      executionId: parentId,
      childExecutionId,
      agentName,
      model: childModel,
      thoroughness: child.subagentConfig.thoroughness,
      maxIterations: child.subagentConfig.maxIterations,
      isBackground: child.isBackgroundExecution ?? false,
    });

    // Streaming tracker for the orchestrator - no DB writes, just forwards step
    // events to the parent's connection. `onStart` returns the existing child id
    // so the orchestrator doesn't create a duplicate doc.
    const streamTracker: ServerSubagentTracker = {
      onStart: async () => childExecutionId,
      onStep: async ({ step, iteration, readSpend }) => {
        const truncatedStep =
          step.content.length > MAX_STEP_CONTENT
            ? { ...step, content: step.content.slice(0, MAX_STEP_CONTENT) + '\n\n...(truncated)' }
            : step;
        await sendWs('subagent_iteration_step', {
          executionId: parentId,
          childExecutionId,
          agentName,
          iteration,
          step: truncatedStep,
        });
        await checkAccount(childExecutionId, iteration);
        await checkSpendFreeze(childExecutionId, iteration);
        // Only a tool call means another provider call follows; stopping on the answer itself would discard it.
        if (step.type === 'action') await checkSharedCap?.(iteration, readSpend);
      },
      onChildProgress: async ({ status }) => {
        await sendWs('subagent_progress', {
          executionId: parentId,
          childExecutionId,
          status,
        });
      },
      onComplete: async () => {},
      onFailure: async () => {},
    };

    // Abort + deadline watchdog for dispatched subagents.
    //
    // Two triggers fire the same AbortController:
    //
    // 1. Abort flag (user/cascade): the parent's WebSocket route sets
    //    `abortedAt` on the child doc via `findBackgroundChildrenOf`
    //    (background) or `waitingOnChild` (sync handoff). Poll the DB and
    //    trip the signal when the flag flips.
    //
    // 2. Lambda deadline: this handler has no per-iteration checkpointing
    //    (see the KNOWN LIMITATION docstring above), so if we run out of
    //    wall-clock we MUST stop cleanly before AWS kills the Lambda mid-run
    //    - otherwise the child doc is left in `running` with no recovery.
    //    Trip the signal when remaining time drops below the same buffer
    //    used by the parent's resume path so the orchestrator returns a
    //    partial result we can persist.
    //
    // LIMITATION: 0..5s window where an aborted child keeps running before
    // the next poll tick. Acceptable - the agent stops at the next iteration
    // boundary inside the LLM call.
    const abortPoller = setInterval(() => {
      // Cheap synchronous check first - no DB roundtrip if we're already done.
      if (context.getRemainingTimeInMillis() < PARENT_DEADLINE_BUFFER_MS && !abortController.signal.aborted) {
        logger.warn('[SubagentDispatch] Lambda deadline approaching — aborting agent', {
          remainingMs: context.getRemainingTimeInMillis(),
        });
        abortController.abort();
        return;
      }
      agentExecutionRepository
        .checkAbortFlag(childExecutionId)
        .then(aborted => {
          if (aborted && !abortController.signal.aborted) {
            logger.info('[SubagentDispatch] Abort flag detected — signalling agent');
            abortController.abort();
          }
        })
        .catch(err => {
          logger.warn('[SubagentDispatch] Abort poll failed (will retry next tick)', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
    }, SUBAGENT_ABORT_POLL_MS);
    // Don't keep the event loop alive in test/non-Lambda contexts. In Lambda
    // this is a no-op (the runtime shuts down regardless); in vitest it prevents
    // the test process from hanging on a stray interval. The `?.` guards
    // browser-like runtimes where `Timer.unref` doesn't exist.
    abortPoller.unref?.();

    // Artifact-emission parity for dispatched subagents (DAG worker nodes and
    // Lambda-dispatched delegates). Give them the same `<artifact>` guidance as
    // the top-level agent so their answers carry tags the parent can surface on
    // the completion. Gated on the admin `EnableArtifacts` setting AND the artifact intent the
    // child inherited from its parent at creation, so a caller opt-out survives delegation;
    // dispatched children are always fresh in-process runs (no checkpoint), so no
    // isNewExecution guard is needed.
    // Hoist the gate into a local (mirrors the top-level path) so we only read
    // ArtifactEmissionPrompt when artifacts are actually on.
    const childArtifactsEnabled = resolveAgentArtifactGate({
      adminEnableArtifacts: await adminSettingsRepository.getSettingsValue('EnableArtifacts'),
      executionEnableArtifacts: child.enableArtifacts,
    });
    const childArtifactEmissionPrompt = await resolveAgentArtifactEmissionPrompt({
      artifactsEnabled: childArtifactsEnabled,
      ...agentArtifactPromptReaders(user, logger),
    });

    logger.info('[AgentExecutor][MCP] dispatched subagent tool pool', {
      agentName,
      poolSize: tools.length,
      mcpToolNames: tools.map(t => t.toolSchema?.name).filter((n): n is string => !!n && n.includes('__')),
    });

    const orchestrator = new ServerSubagentOrchestrator({
      userId: child.userId,
      llm,
      logger,
      thinkingVisibility,
      parentTools: tools,
      // Granted to this dispatched subagent only when its `allowedTools` names
      // `lattice_*`; the orchestrator dedupes against `parentTools`.
      optInTools: subagentLatticeTools,
      availableModels: childRunnableModels,
      substituteIdentity: shadowModelInfo
        ? {
            substituteId: shadowModelInfo.id,
            identityId: childModel,
            displayName: modelInfo?.name,
            chargedModel: modelInfo,
          }
        : undefined,
      // Mirrors the delegate_to_agent / coordinate_task wiring. Without it the
      // orchestrator cannot test whether a grandchild's model is serviceable and
      // falls back to pairing this child's backend with the grandchild's model id
      // - the 404 that the pairing fix exists to prevent, one level down.
      resolveBackend: (modelId: string) => {
        const info = childRunnableModels.find((m: { id: string }) => m.id === modelId);
        return info
          ? getLlmByModel(apiKeyTable as ApiKeyTable, { modelInfo: info, logger, endUserId: child.userId })
          : null;
      },
      signal: abortController.signal,
      onProgress: async (status: string) => {
        await sendWs('progress', { executionId: parentId, status });
      },
      tracker: streamTracker,
      // Restore delegation depth so the depth cap fires at the right level.
      // Without this, the orchestrator defaults to depth=1 and allows 3 more
      // levels of delegation below itself regardless of actual chain depth.
      depth,
      toolPermissions: childToolPermissions,
      modelAdmission,
      // Only present when artifacts are on; makes subagents emit <artifact> tags.
      ...(childArtifactEmissionPrompt && { artifactEmissionPrompt: childArtifactEmissionPrompt }),
    });

    // Media generated before ANY exit (completed, aborted, timed out, threw) was already paid
    // for upstream, so both exits below settle it - first, before the terminal writes and DAG
    // hook, so a parent woken by that hook rolls up this child's `totalCreditsUsed` with the
    // media included. A settlement failure is logged rather than thrown so it cannot replace
    // the run's terminal status. Draining makes a repeat call a no-op.
    const settleMediaCost = () =>
      settleSubagentMediaUsage(pendingMediaUsage, {
        usdToCredits: usdToCreditsStochastic,
        deductCredits: async credits => {
          await creditService.deductCreditsWithOrgSupport(
            {
              type: 'text_generation_usage',
              user: user as IUserDocument,
              organization,
              credits,
              sessionId: child.sessionId,
              // Ledger grouping key, the value the top-level run bills against
              // (`execution.questId`), inherited unchanged so these rows group with the
              // parent's own. Not a Quest id: do not "fix" this to `child.linkedQuestId`.
              questId: child.questId,
              model: childModel,
              inputTokens: 0,
              outputTokens: 0,
              apiKeyId: child.apiKeyId,
            },
            {
              db: {
                creditTransactions: creditTransactionRepository,
                users: userRepository,
                organizations: organizationRepository,
              },
            }
          );
          await recordKeySpendSafely(child.apiKeyId, credits, keySpendMeterDb, logger);
        },
        recordAuditCredits: credits => agentExecutionRepository.incrementCreditsUsed(childExecutionId, credits),
        recordUsageEvent: event => {
          // `provider` is required on a usage event; the wallet charge above stands either way.
          if (!modelInfo) return;
          usageEventRepository
            .record({
              requestId: child.questId || childExecutionId,
              userId: child.userId,
              ownerId: organization ? organization.id : (user as IUserDocument).id,
              ownerType: organization ? CreditHolderType.Organization : CreditHolderType.User,
              sessionId: child.sessionId,
              feature: 'agent_execution',
              provider: modelInfo.backend,
              model: childModel,
              status: 'ok',
              ...event,
            })
            .catch(err => logger.warn('[SubagentDispatch] failed to record media usage event', { err }));
        },
      }).catch(err =>
        logger.error('[SubagentDispatch] failed to settle generated-media cost', {
          childExecutionId,
          error: err instanceof Error ? err.message : String(err),
        })
      );

    try {
      const result = await orchestrator.delegateToAgent({
        task: child.query,
        agentDef,
        thoroughness: child.subagentConfig.thoroughness,
        variables: child.subagentConfig.variables,
        attachedFiles: child.subagentConfig.attachedFiles,
      });
      // Snapshot before settling: the abort poller is still live, and a tick landing during the
      // settlement round trips would otherwise relabel a completed run as aborted/timed out.
      const runAborted = abortController.signal.aborted;
      await settleMediaCost();
      await Promise.all(grandchildCharges);
      const credits = result.completionInfo.totalCredits ?? 0;
      // Every exit with a result (completed, aborted, timed out) spent these tokens.
      await settleTokenCost(
        result.model,
        result.completionInfo,
        subagentUsageMeta(models, result.model, result.completionInfo, logger)
      );

      // If the abort signal fired during the run, treat the result as terminal.
      // The orchestrator's timeout-handling path returns partial results on
      // AbortError instead of throwing - so a successful return value here can
      // still represent a terminated run.
      //
      // Disambiguate by checking the actual abort flag: if it's set in the DB,
      // the user/parent aborted us (mark aborted). Otherwise the signal was
      // fired by our own deadline watchdog (mark failed with isTimeout). The
      // distinction matters for the WS event and downstream telemetry.
      if (runAborted) {
        const userAborted =
          accountDenial === null &&
          (await agentExecutionRepository.checkAbortFlag(childExecutionId).catch(() => false));
        if (accountDenial !== null) {
          await failExecution(logger, childExecutionId, denialFailure(accountDenial), context);
          await sendWs('subagent_failed', {
            executionId: parentId,
            childExecutionId,
            agentName,
            error: denialReason,
            isTimeout: false,
            partialAnswer: result.finalAnswer,
          });
        } else if (userAborted) {
          await agentExecutionRepository.markAborted(childExecutionId, {
            steps: result.steps,
            partialAnswer: result.finalAnswer,
          });
          await sendWs('subagent_failed', {
            executionId: parentId,
            childExecutionId,
            agentName,
            error: 'Subagent aborted',
            isTimeout: false,
            partialAnswer: result.finalAnswer,
          });
        } else {
          await failExecution(
            logger,
            childExecutionId,
            {
              message: 'Subagent stopped before Lambda deadline (partial result preserved in result.steps)',
              timedOut: true,
            },
            context
          );
          await sendWs('subagent_failed', {
            executionId: parentId,
            childExecutionId,
            agentName,
            error: 'Subagent timed out',
            isTimeout: true,
            partialAnswer: result.finalAnswer,
          });
        }
        // Terminal exit: this branch returns before the success-path and catch-path
        // hook fires below, so fire it here - every terminal exit must reach
        // `onDagNodeTerminal` or the parent wedges.
        await fireDagNodeTerminalOnRefusal({
          context,
          dagNodeId,
          parentExecutionId: dagParentExecutionId,
          childExecutionId,
          connectionId,
          logger,
          sendWs,
          status: userAborted ? 'aborted' : 'failed',
        });
        return;
      }

      await agentExecutionRepository.markComplete(childExecutionId, {
        answer: result.finalAnswer,
        steps: result.steps,
        totalTokens: result.completionInfo.totalTokens,
        totalIterations: result.completionInfo.iterations,
        reachedMaxIterations: result.completionInfo.reachedMaxIterations,
        totalCredits: credits,
      });
      await sendWs('subagent_completed', {
        executionId: parentId,
        childExecutionId,
        agentName,
        totalCredits: credits,
        iterations: result.completionInfo.iterations ?? 0,
        finalAnswer: result.finalAnswer,
      });

      logger.info('[SubagentDispatch] Completed', {
        agentName,
        iterations: result.completionInfo.iterations,
        totalTokens: result.completionInfo.totalTokens,
      });

      // Phase 4a - if this child was a DAG node, fire the completion hook
      // so any newly-unblocked siblings get dispatched, or the parent gets
      // woken if the whole DAG is done.
      await fireDagNodeTerminalOnRefusal({
        context,
        dagNodeId: child.dagNodeId,
        parentExecutionId: child.parentExecutionId,
        childExecutionId,
        connectionId,
        logger,
        sendWs,
        status: 'completed',
      });
    } catch (err) {
      // Read before settling, for the same poller race as the success path above.
      const signalAborted = abortController.signal.aborted;
      await settleMediaCost();
      await Promise.all(grandchildCharges);
      const spent = spentResultOf(err);
      if (spent) {
        await settleTokenCost(
          spent.model,
          spent.completionInfo,
          subagentUsageMeta(models, spent.model, spent.completionInfo, logger)
        );
      }
      const errorMessage = err instanceof Error ? err.message : String(err);
      // Three failure shapes can reach this catch:
      //   1. Our own abort fired during the run and the orchestrator threw
      //      instead of returning a partial - `abortController.signal.aborted`
      //      is true. Treat as aborted, not failed.
      //   2. AbortError that escaped the orchestrator's own abort handling
      //      (rare; the orchestrator normally converts these to partial results).
      //   3. Real failures (LLM API error, network, etc).
      // Detect (1) and (2) reliably via the controller state + AbortError name
      // rather than a fragile `errorMessage.includes('aborted')` heuristic,
      // which would misclassify any error containing the word "aborted".
      const isAbortError = err instanceof Error && err.name === 'AbortError';
      const wasAborted = accountDenial === null && (signalAborted || isAbortError);

      if (accountDenial !== null) {
        await failExecution(logger, childExecutionId, { ...denialFailure(accountDenial), timedOut: false }, context);
        await sendWs('subagent_failed', {
          executionId: parentId,
          childExecutionId,
          agentName,
          error: denialReason,
          isTimeout: false,
        });
      } else if (wasAborted) {
        await agentExecutionRepository.markAborted(childExecutionId);
        await sendWs('subagent_failed', {
          executionId: parentId,
          childExecutionId,
          agentName,
          error: 'Subagent aborted',
          isTimeout: false,
        });
      } else {
        // Reaching this branch means the orchestrator threw without our deadline
        // watchdog having fired (the `wasAborted` case above handles that). So
        // this is a real downstream failure (LLM API error, network, etc.) -
        // NOT a subagent timeout. The previous substring match on `errorMessage`
        // would falsely flag any error whose message happened to contain
        // "timeout" (e.g. an LLM-API HTTP timeout) as a subagent timeout.
        await failExecution(
          logger,
          childExecutionId,
          {
            message: errorMessage,
            timedOut: false,
          },
          context
        );
        await sendWs('subagent_failed', {
          executionId: parentId,
          childExecutionId,
          agentName,
          error: 'Subagent execution failed',
          isTimeout: false,
        });
      }

      // Phase 4a - DAG node terminal even on failure/abort. Same hook fires;
      // it'll detect the failed dep and dispatch only nodes that don't
      // depend on this one (or none if everything cascades).
      await fireDagNodeTerminalOnRefusal({
        context,
        dagNodeId: child.dagNodeId,
        parentExecutionId: child.parentExecutionId,
        childExecutionId,
        connectionId,
        logger,
        sendWs,
        status: wasAborted ? 'aborted' : 'failed',
      });
    } finally {
      clearInterval(abortPoller);
    }
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    logger.error('[SubagentDispatch] Fatal error', { error: errorMessage });
    try {
      const markedFailed = await markFailedWithRetry(
        () => agentExecutionRepository.markFailedIfActive(childExecutionId, { message: errorMessage, timedOut: false }),
        logger,
        { getRemainingMs: () => context.getRemainingTimeInMillis() }
      );
      if (markedFailed) {
        // `parentId` is set inside the try block; if we threw before resolving
        // it (e.g., child doc missing), we don't know the real parent. Omit the
        // `executionId` field entirely rather than aliasing it to the child id -
        // clients can detect "no parent linkage" and route to a top-level error
        // handler instead of mistakenly threading this through subagent-event UI.
        await sendWs('subagent_failed', {
          ...(parentId ? { executionId: parentId } : {}),
          childExecutionId,
          agentName,
          error: 'Subagent dispatch failed',
          isTimeout: false,
        });
      } else {
        logger.info('[SubagentDispatch] Child already terminal, skipping failure notification');
      }
      // Idempotent: re-reads sibling state, so it runs even when the child was already terminal.
      await fireDagNodeTerminalOnRefusal({
        context,
        dagNodeId,
        parentExecutionId: dagParentExecutionId,
        childExecutionId,
        connectionId,
        logger,
        sendWs,
      });
    } catch (cleanupErr) {
      logger.error('[SubagentDispatch] Cleanup also failed', {
        error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
      });
    }
  }
}
