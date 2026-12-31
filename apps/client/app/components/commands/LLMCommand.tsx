import { api } from '@client/app/contexts/ApiContext';
import { WebsocketContextValue } from '@client/app/contexts/WebsocketContext';
import { createOptimisticQuest, updateOptimisticQuest } from '@client/app/utils/llm';
import {
  B4MLLMTools,
  GenerateImageToolCall,
  AudioGenerationToolCall,
  IChatHistoryItemDocument,
  IFabFileDocument,
  IMessage,
  ISessionDocument,
  LLMApiRequestBody,
  ModelName,
} from '@bike4mind/common';
import { isAxiosError } from 'axios';
import i18n from 'i18next';
import { toast } from 'sonner';
import { QueryClient } from '@tanstack/react-query';
import perfLogger from '../../utils/performanceLogger';
import { CommandArgExtra } from '@client/app/utils/commands';
import {
  classifyQueryComplexity,
  DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
  MODEL_TRIAL_UNAVAILABLE_ERROR_CODE,
  type SessionRetentionMode,
} from '@bike4mind/common';
import { createOptimisticSessionId } from '@client/app/utils/llm';
import { SEND_REQUEST_TIMEOUT_MS } from '@client/app/utils/requestTimeouts';
import { sendComposerTurn } from '@client/app/utils/composerTurns';
import { blankRapidReplies, terminalQuests } from '@client/app/hooks/chatCompletionState';
import { getSurfaceChatContext } from '@client/app/utils/surfaceChatContext';
import { useDailyAllowance } from '@client/app/stores/useDailyAllowance';
import { useDailyLimitSwitch } from '@client/app/stores/useDailyLimitSwitch';
import { MODEL_CONFIGURATIONS_QUERY_KEY } from '@client/app/hooks/data/modelAccessRevision';

// modelAdmission's refusal of a model the caller's access entry does not admit (b4m-core/services/src/llm/modelAdmission.ts).
const MODEL_ACCESS_REFUSAL = /^Model ".+" is not accessible\b/;

export const isModelAccessRefusal = (body: unknown): boolean => {
  const message = (body as { error?: unknown } | undefined)?.error;
  return typeof message === 'string' && MODEL_ACCESS_REFUSAL.test(message);
};

export type LLMCommandArgs = {
  params: string;
  currentSession: ISessionDocument | null;
  model: ModelName;
  workBenchFiles: IFabFileDocument[];
  /**
   * Agents selected in the composer's Agents panel. Stamped on the session this turn creates;
   * omitted when `currentSession` already exists (see the requestPayload guard).
   */
  agentIds?: string[];
  /** Asks for a temporary chat; like `agentIds`, sent only on the turn that creates the session. */
  retentionMode?: SessionRetentionMode;
  sendJsonMessage?: WebsocketContextValue['sendJsonMessage'];
  promptFileIds: string[];
  /** The subset of `promptFileIds` scoped to this message only; the server pins the rest. */
  messageOnlyFileIds?: string[];
  dashboardParams?: LLMApiRequestBody['dashboardParams'];
  questId?: string;
  /** Correct-and-retry target: the quest whose answer the user says was wrong. */
  correctsQuestId?: string;
  enableMementos?: boolean;
  enableArtifacts?: boolean;
  enableAgents?: boolean;
  enableLattice?: boolean;
  queryClient: QueryClient;
  tools: B4MLLMTools[];
  projectId?: string;
  organizationId?: string | null;
  researchMode?: LLMApiRequestBody['researchMode'];
  /** Suppresses the server's own tool auto-offers for this turn. See LLMContext.skipAutoOffers. */
  skipAutoOffers?: LLMApiRequestBody['skipAutoOffers'];
  /**
   * Suppresses the instant ack for this turn. Set for tool-directed launches: the ack model
   * runs with no tools, so given a prompt that orders a tool call it fakes one as text. Also
   * set when `systemContext` is present, which the ack model never sees.
   */
  skipRapidReply?: boolean;
  /**
   * Extra system context for this request only, sent as one more system message in
   * `extraContextMessages`. Not part of the prompt, so it is not shown in the bubble,
   * and the server does not persist extraContextMessages content on the quest.
   */
  systemContext?: string;
  imageConfig?: GenerateImageToolCall;
  audioConfig?: AudioGenerationToolCall;
  deepResearchConfig?: {
    maxDepth?: number;
    duration?: number;
  };
  setChatCompletion?: (updater: (prev: any) => any) => void;
  mcpServers?: string[];
  /** Custom MCP connector slugs switched off in the Tools menu (LLMContext.disabledMcpConnections). */
  disabledMcpConnections?: string[];
  /** Platform connector ids switched on in the Tools menu (LLMContext.enabledPlatformMcpConnections). */
  enabledPlatformMcpConnections?: string[];
  optimisticSessionId?: string;
  /** Ask for a free try of `model` (see SessionTurnComposerOptionsSchema.modelTrial). */
  modelTrial?: boolean;
  /** Agent-mode toggle state forwarded through to the chat completion payload. */
  agentMode?: LLMApiRequestBody['agentMode'];
} & LLMSettings;

export type LLMSettings = {
  temperature?: number;
  top_p?: number;
  n?: number;
  stream?: boolean;
  stop?: string | string[] | null;
  max_tokens: number;
  presence_penalty?: number;
  frequency_penalty?: number;
  logit_bias?: { [key: string]: number };
  thinking?: {
    enabled: boolean;
    budget_tokens?: number;
  };
};

type ParsedSpec = {
  historyCount: number;
  userPrompt: string;
};

// `[Context:fileName]` markers are still PREPENDED by `extractCommandAndParams` (commands.ts) when
// `liveAI` is on, but `fabFileIds` is now sourced from `workBenchFiles` directly, so we no longer
// extract the captured filenames - we just strip the markers out of the user-visible prompt.
const CONTEXT_MARKER_REGEX = /\[Context:[^\]]+\]/g;
const HISTORY_MARKER_REGEX = /\[History:(\d+)\]/;

export const parseLLMSpec = (llmSpec: string): ParsedSpec => {
  let historyCount = 1;

  const historyMatch = HISTORY_MARKER_REGEX.exec(llmSpec);
  if (historyMatch) {
    historyCount = parseInt(historyMatch[1], 10);
  }

  const userPrompt = llmSpec.replace(CONTEXT_MARKER_REGEX, '').replace(HISTORY_MARKER_REGEX, '').trim();

  return { historyCount, userPrompt };
};

export async function handleLLMCommand(
  args: LLMCommandArgs & Pick<CommandArgExtra, 'userId' | 'modelConfigurations'>
): Promise<{ session: ISessionDocument; quest: IChatHistoryItemDocument } | undefined> {
  try {
    const {
      params,
      workBenchFiles,
      currentSession,
      agentIds,
      retentionMode,
      model,
      dashboardParams,
      promptFileIds,
      messageOnlyFileIds,
      questId,
      correctsQuestId,
      queryClient,
      tools,
      projectId,
      organizationId,
      max_tokens = 2048,
      enableAgents,
      researchMode,
      skipAutoOffers,
      skipRapidReply,
      systemContext,
      imageConfig,
      audioConfig,
      deepResearchConfig,
      mcpServers,
      disabledMcpConnections,
      enabledPlatformMcpConnections,
      optimisticSessionId,
      agentMode,
      modelTrial,
    } = args;

    perfLogger.log('tools', tools);
    perfLogger.log('enableAgents', enableAgents);

    const { historyCount, userPrompt } = parseLLMSpec(params);

    const userPromptArray: IMessage[] = [];
    userPromptArray.push({ role: 'user', content: userPrompt });

    // Include every workbench file: filtering by `[Context:fileName]` markers misses files
    // when `liveAI` is off (no markers prepended) and when filenames contain characters that
    // don't round-trip through the marker syntax. Matches the agent_execute path's pattern.
    const fabFileIds = workBenchFiles.map(file => file.id);

    const tmpSessionId = optimisticSessionId || createOptimisticSessionId();
    // Re-running an existing quest restarts it: its earlier terminal frame must not
    // mark the new run's chunks stale.
    if (questId) terminalQuests.forget(questId);

    const optimisticOperation = questId
      ? (cb: () => Promise<{ quest: IChatHistoryItemDocument; session: ISessionDocument }>) =>
          updateOptimisticQuest(
            queryClient,
            questId,
            currentSession?.id,
            {
              replies: [],
              reply: undefined,
              prompt: userPrompt,
              timestamp: new Date(),
              status: undefined,
              // The cache merges the server ack over the cached quest, and the ack omits the plan id
              // the server cleared, so without these the retry would keep showing the legacy plan note.
              questMasterPlanId: undefined,
              questMasterReply: undefined,
            },
            cb
          )
      : currentSession?.id || tmpSessionId
        ? (cb: () => Promise<{ quest: IChatHistoryItemDocument; session: ISessionDocument }>) =>
            createOptimisticQuest(queryClient, currentSession?.id || tmpSessionId, userPrompt, cb)
        : async (cb: () => Promise<{ quest: IChatHistoryItemDocument; session: ISessionDocument }>) => {
            // For new sessions: call API first, then optimistically update cache with response
            const result = await cb();

            return result;
          };

    // Don't send objects not intended for the API request
    const {
      currentSession: _currentSession,
      agentIds: _omitAgentIds,
      retentionMode: _omitRetentionMode,
      mcpServers: _omitMcpServers,
      disabledMcpConnections: _omitDisabledMcpConnections,
      enabledPlatformMcpConnections: _omitEnabledPlatformMcpConnections,
      modelConfigurations: _omitModelConfigurations,
      deepResearchConfig: _omitDeepResearchConfig,
      researchMode: _omitResearchMode,
      skipAutoOffers: _omitSkipAutoOffers,
      skipRapidReply: _omitSkipRapidReply,
      systemContext: _omitSystemContext,
      imageConfig: _omitImageConfig,
      audioConfig: _omitAudioConfig,
      agentMode: _omitAgentMode,
      modelTrial: _omitModelTrial,
      // Both are sent as top-level request fields above; without these they would also ride
      // `params`, which is the same duplication every other field in this list exists to avoid.
      questId: _omitQuestId,
      correctsQuestId: _omitCorrectsQuestId,
      ...payload
    } = args;

    const response = await optimisticOperation(async () => {
      // Get user's browser timezone for date/time context
      const userTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      // Build view context for navigate_view tool awareness
      const viewContextMessages: LLMApiRequestBody['extraContextMessages'] = (() => {
        if (typeof window === 'undefined') return undefined;
        const path = window.location.pathname;
        const descriptions: Record<string, string> = {
          '/admin': 'User is on the Admin dashboard.',
          '/agents': 'User is on the Agents page.',
          '/projects': 'User is on the Projects page.',
          '/profile': 'User is on the Profile settings page.',
          '/knowledge': 'User is on the Knowledge Base page.',
          '/help': 'User is on the Help page.',
        };
        const surfaceCtx = getSurfaceChatContext();
        const desc =
          surfaceCtx.viewDescription ||
          Object.entries(descriptions).find(([prefix]) => path.startsWith(prefix))?.[1] ||
          (path === '/' ? 'User is on the main Chat page.' : null);
        const messages: NonNullable<LLMApiRequestBody['extraContextMessages']> = [];
        // The view and the brief change every turn: flag them so they ride in the user message and
        // leave the system prefix stable. `systemContext` below is guidance, not per-turn data.
        if (desc)
          messages.push({
            role: 'system' as const,
            content: `[Current View Context] ${desc} Path: ${path}`,
            perTurn: true,
          });
        // A surface-registered active brief (e.g. the optimization brief) makes
        // "refine this" target the current brief. This is the path interactive
        // chat actually uses - pushChatMessage is REST-only.
        const briefContext = surfaceCtx.briefContext ?? null;
        if (briefContext) messages.push({ role: 'system' as const, content: briefContext, perTurn: true });
        // Per-send context from the caller (e.g. a programmatic launch), for this request only.
        if (systemContext) messages.push({ role: 'system' as const, content: systemContext });
        return messages.length > 0 ? messages : undefined;
      })();

      // Track client-side timing: the moment the prompt is submitted from the
      // client. Captured before the payload so it can ride along to the backend
      // for the request-lifecycle status log (and reused for rapid-reply below).
      const clientPromptSentTime = Date.now();

      const requestPayload: LLMApiRequestBody = {
        questId,
        ...(correctsQuestId ? { correctsQuestId } : {}),
        sessionId: currentSession?.id,
        // Workbench agents are a session-creation input: only the id-less (new-session) turn may
        // carry them, so an existing session's agents are never re-stamped from stale local state.
        ...(agentIds?.length && !currentSession?.id ? { agentIds } : {}),
        ...(retentionMode === 'temporary' && !currentSession?.id ? { retentionMode } : {}),
        historyCount,
        clientSubmittedAt: clientPromptSentTime,
        fabFileIds,
        message: userPrompt,
        messageFileIds: promptFileIds,
        ...(messageOnlyFileIds?.length ? { messageOnlyFileIds } : {}),
        enableMementos: args.enableMementos,
        enableArtifacts: args.enableArtifacts,
        enableAgents: args.enableAgents,
        enableLattice: args.enableLattice,
        ...(dashboardParams ? { dashboardParams } : {}),
        params: {
          ...payload,
          model,
          max_tokens,
        },
        tools,
        projectId,
        organizationId,
        ...(researchMode ? { researchMode } : {}),
        ...(skipAutoOffers ? { skipAutoOffers: true } : {}),
        // Include mcpServers if it's an array (even empty - means user disabled all)
        ...(Array.isArray(mcpServers) ? { mcpServers } : {}),
        ...(Array.isArray(disabledMcpConnections) && disabledMcpConnections.length > 0
          ? { disabledMcpConnections }
          : {}),
        ...(Array.isArray(enabledPlatformMcpConnections) && enabledPlatformMcpConnections.length > 0
          ? { enabledPlatformMcpConnections }
          : {}),
        ...(deepResearchConfig ? { deepResearchConfig } : {}),
        ...(imageConfig ? { imageConfig } : {}),
        ...(audioConfig ? { audioConfig } : {}),
        ...(agentMode ? { agentMode } : {}),
        // Send user's browser timezone for localized date/time context
        timezone: userTimezone,
        // Send current view context for navigate_view tool awareness
        ...(viewContextMessages ? { extraContextMessages: viewContextMessages } : {}),
      };

      // RAPID REPLY: fire immediately (client-side, non-blocking)
      // Determine query complexity client-side
      const queryComplexity = classifyQueryComplexity(
        userPrompt,
        fabFileIds,
        workBenchFiles.map(file => file.id),
        tools,
        researchMode,
        // On a new session the agents only live in the args until the session exists.
        currentSession?.agentIds ?? agentIds ?? []
      );

      // Sessions on the opti surface always get the instant ack (their KB-search
      // round-trips make the wait long regardless of classified complexity). The
      // endpoint scopes enablement to that surface.
      const isOptiSession =
        currentSession?.surface === 'opti' ||
        (typeof window !== 'undefined' && window.location.pathname.startsWith('/opti'));

      // Fire rapid reply if it's an opti-surface session, complex, or has files. `fabFileIds`
      // is built from `workBenchFiles`, so the workbench check covers the file case.
      if (!skipRapidReply && (isOptiSession || queryComplexity === 'complex' || workBenchFiles.length > 0)) {
        perfLogger.log(
          `🚀 [RapidReply] Firing rapid reply request (complexity: ${queryComplexity}, opti: ${isOptiSession}, questId: ${questId || 'none'})`
        );

        // Fire and forget - don't await, catch errors silently. The server authorizes the bound
        // session on every call carrying a sessionId or questId, and skips only the id-less blank
        // ack (a brand-new session with neither), so a forbidden session surfaces as a 404 here
        // (swallowed by the .catch) rather than being silently skipped.
        // With neither id the ack comes back id-less, so the stream gate needs this to know it's ours.
        const releaseBlank = !questId && !currentSession?.id ? blankRapidReplies.begin() : undefined;
        api
          .post('/api/ai/rapid-reply', {
            questId: questId,
            sessionId: currentSession?.id,
            message: userPrompt,
            model: model,
            userId: args.userId,
            fabFileIds,
            messageFileIds: promptFileIds,
            processStartTime: clientPromptSentTime,
            isOpti: isOptiSession,
          })
          .catch(err => {
            perfLogger.log(`🚀 [RapidReply] Fire-and-forget failed (non-blocking): ${err.message}`);
            // Don't throw - rapid reply failures shouldn't break main flow
          })
          .finally(() => releaseBlank?.());
      } else {
        perfLogger.log(
          `\u{1F680} [RapidReply] Skipped (complexity: ${queryComplexity}, opti: ${isOptiSession}, files: ${workBenchFiles.length}, skipRapidReply: ${!!skipRapidReply})`
        );
      }

      const data = await sendComposerTurn(requestPayload, currentSession, SEND_REQUEST_TIMEOUT_MS, { modelTrial });
      if (data?.modelSwitch) useDailyLimitSwitch.getState().record(data.session.id, data.modelSwitch);
      if (data?.dailyAllowance && args.userId) {
        useDailyAllowance.getState().record({
          ...data.dailyAllowance,
          userId: args.userId,
          modelId: data.modelSwitch?.to ?? requestPayload.params.model,
        });
      } else {
        useDailyAllowance.getState().clear();
      }

      // Store the sent time in the quest data for later calculation
      if (data && data.quest.id) {
        // Store in sessionStorage for quick access (keyed by quest ID)
        sessionStorage.setItem(`quest-${data.quest.id}-sent-time`, clientPromptSentTime.toString());
        perfLogger.log(`⏱️ [CLIENT] Prompt sent at ${clientPromptSentTime} for quest ${data.quest.id}`);
      }

      return data;
    });

    return response;
  } catch (error: unknown) {
    console.error('Error sending LLM command', error);

    // Show user-friendly error messages based on error type
    if (isAxiosError(error)) {
      const status = error.response?.status;
      const message = error.response?.data?.message || error.message;

      if (status === 404) {
        toast.error(i18n.t('session.errors.notebookDeleted'));
      } else if (status === 403 && error.response?.data?.errorCode === MODEL_TRIAL_UNAVAILABLE_ERROR_CODE) {
        toast.error(i18n.t('session.errors.modelTrialUnavailable'));
      } else if (status === 403 && isModelAccessRefusal(error.response?.data)) {
        // An admin turned the model off after this picker loaded; refetch access so the picker drops it now
        // rather than when the access revision reaches this tab.
        void args.queryClient.invalidateQueries({ queryKey: MODEL_CONFIGURATIONS_QUERY_KEY });
        toast.error(i18n.t('session.errors.modelUnavailable'));
      } else if (status === 401 || status === 403) {
        toast.error(i18n.t('session.errors.noPermission'));
      } else if (status === 400) {
        toast.error(i18n.t('session.errors.invalidRequest'));
      } else if (status === 429 && error.response?.data?.errorCode === DAILY_FREE_LIMIT_REACHED_ERROR_CODE) {
        useDailyAllowance.getState().clear();
        toast.error(i18n.t('session.errors.dailyFreeLimitReached'));
      } else if (status === 429) {
        toast.error(i18n.t('session.errors.tooManyRequests'));
      } else if (status && status >= 500) {
        toast.error(i18n.t('session.errors.serverError'));
      } else {
        // Log technical details for debugging, show generic message to user
        console.error('Unexpected error details:', message);
        toast.error(i18n.t('session.errors.sendFailed'));
      }
    } else {
      // Network error or non-Axios error
      toast.error(i18n.t('session.errors.networkError'));
    }

    // Re-throw so caller knows it failed
    throw error;
  }
}
