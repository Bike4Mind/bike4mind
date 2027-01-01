import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import { useShallow } from 'zustand/react/shallow';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate, useLocation, useSearch } from '@tanstack/react-router';
import { createOptimisticPromptBubble, createOptimisticSessionId } from '@client/app/utils/llm';
import { useSmartToolMemory } from '@client/app/components/Session/hooks/smartToolMemory';
import { thinkingForSend } from '@client/app/utils/thinkingPayload';
import { useSessionRouter } from '@client/app/hooks/useSessionRouter';
import { withSubmitMutex } from './withSubmitMutex';
import useDataLakeMode from '@client/app/hooks/useDataLakeMode';
import useCreateDataLakeSession from '@client/app/hooks/useCreateDataLakeSession';

import {
  AudioGenerationToolCall,
  B4MLLMTools,
  GenerateImageToolCall,
  IChatHistoryItemDocument,
  ISessionDocument,
  ModelName,
  PROMPT_TEXT_MAX,
  requiresImageInput,
} from '@bike4mind/common';
import { useAudioGenSettings } from '@client/app/stores/useAudioGenSettings';
import type { IAgent, SessionRetentionMode } from '@bike4mind/common';
import { useTemporaryChat } from '@client/app/stores/useTemporaryChat';
import { useLLM } from '@client/app/contexts/LLMContext';
import { useUser } from '@client/app/contexts/UserContext';
import { useUserSettings } from '@client/app/contexts/UserSettingsContext';
import { useFeatureEnabled } from '@client/app/hooks/useFeatureEnabled';
import { ReadyState, useWebsocket } from '@client/app/contexts/WebsocketContext';
import { useSessions, useWorkBenchFiles } from '@client/app/contexts/SessionsContext';
import {
  holdMirroredPinsUntilAgentStart,
  messageOnlyFileIds,
  mirrorPinnedMessageFiles,
  rollbackMirroredPins,
} from '@client/app/utils/messageFilePins';
import { handleLLMCommand } from '@client/app/components/commands/LLMCommand';
import { commandHandlers } from './sessionBottomConstants';
import { pickRoutingSource } from './pickRoutingSource';
import {
  newSessionAgentIdsFor,
  sendCreatesSession,
  pickerAttachedAgents,
  resolveDispatchAgent,
  resolveDispatchMaxIterations,
} from './resolveDispatchAgent';
import { resolveDispatchTools } from './resolveDispatchTools';
import { resolveSystemContext } from './resolveSystemContext';
import { useSessionCacheMigration } from '../hooks/useSessionCacheMigration';
import { useLLMSettingsAssembly } from '../hooks/useLLMSettingsAssembly';
import { useRecordImageTemplateUse, isTemplateUseEligiblePrompt } from '../ImageTemplates/useRecordImageTemplateUse';
import { useProgrammaticSubmit } from '../hooks/useProgrammaticSubmit';
import { useGetAgents, useGetSessionAgents } from '@client/app/hooks/data/agents';
import { useGetSettingsValue } from '@client/app/hooks/data/settings';
import { useChatInput, NEW_NOTEBOOK_DRAFT_KEY } from '@client/app/hooks/useChatInput';
import useSessionLayout, {
  setSessionLayout,
  setPendingMessageFiles,
  getSendableMessageFileIds,
} from '@client/app/hooks/useSessionLayout';
import type { IChatCompletion, useSubscribeChatCompletion } from '@client/app/hooks/useSubscribeChatCompletion';
import {
  OPTIMISTIC_GENERATING_STATUS,
  adoptSentQuest,
  rollbackOptimisticGenerating,
} from '@client/app/hooks/chatCompletionState';
import { DeferredStop, canStopNow, stopChatCompletion } from './stopChatCompletion';
import {
  detectAgentMentions,
  findAgentsByMentions,
  useAttachAgentsToSession,
} from '@client/app/hooks/useAgentMentions';
import { useAgentExecutionDispatch } from '@client/app/hooks/useAgentExecution';
import { useAgentExecutionStore } from '@client/app/stores/useAgentExecutionStore';
import {
  DIRECTOR_TOOLS,
  classifyQueryComplexity,
  expandChoiceKey,
  isImageAttachment,
  routeQuery,
  studioFeatureSettingKeys,
} from '@bike4mind/common';
import { useReplyChoices } from '@client/app/hooks/useReplyChoices';
import { recordReplyChoice } from '@client/app/hooks/data/quests';
import { pickOrchestrationAgent } from '@bike4mind/server-utils/lib/agentOrchestration';
import { evaluateShortCircuits, hasExplicitAgentLiteral } from '@client/app/utils/intentClassifierShortCircuits';
import { useIntentClassifier } from '@client/app/hooks/useIntentClassifier';
import { useAdminSettings } from '@client/app/contexts/AdminSettingsContext';
import { useEffectiveCredits } from '@client/app/hooks/useEffectiveCredits';
import { useTokenLimits } from '@client/app/hooks/useTokenLimits';
import { CommandKey, chatImageSendMode, extractCommandAndParams, isImageModel } from '@client/app/utils/commands';
import { dispatchSend } from '@client/app/components/Session/chatImageSend';
import { validateChatInput } from '@client/app/utils/validateChatInput';
import { effectiveDisabledTools } from '@client/app/utils/effectiveDisabledTools';
import { recordSessionActivity } from '@client/app/utils/sessionActivityCleanup';
import { updateSessionsQueryData } from '@client/app/hooks/data/sessions';
import { generateNewSession, stopChatMessage } from '@client/app/utils/sessionsAPICalls';
import { INFINITE_VALUE } from '@client/app/components/FibonacciSlider';
import { useAdvancedAISettings } from '@client/app/components/Session/AdvancedAISettings';
import { useModelInfo } from '../../../hooks/data/useModelInfo';
import { useAccessibleModels } from '../../../hooks/useAccessibleModels';
import perfLogger from '../../../utils/performanceLogger';
import { consumeQuestLaunchIntent } from '../../../utils/questLaunchIntent';
import { LexicalChatInputRef } from '../LexicalChatInput';
import { shouldBlurComposerAfterSend } from './composerFocus';
import { isRecordedTutorialTurn } from '../../tutorial/core/walkActive';
import { isOwnCreditGateWaived, useAdminAssistantPlatformPays } from '../AISettings/modelLock';
import { useContinuesWithoutCredits } from '@client/app/hooks/useContinuesWithoutCredits';

interface UseSendMessageParams {
  lexicalInputRef: React.RefObject<LexicalChatInputRef | null>;
  chatInputRef: React.RefObject<HTMLTextAreaElement | null>;
  clearFiles: () => void;
  stream: boolean;
  chatCompletion: ReturnType<typeof useSubscribeChatCompletion>['chatCompletion'];
  setChatCompletion: ReturnType<typeof useSubscribeChatCompletion>['setChatCompletion'];
  onAgentsAttached?: () => void;
}

interface SendClickOptions {
  toolsOverride?: B4MLLMTools[];
  /**
   * Extra system context for this one send (a programmatic launch's `systemContext`).
   * Delivered as a system message on whichever route the send takes; never part of the
   * prompt, so it is neither shown in the bubble nor persisted on the turn. A host-managed
   * first send (`hostCreateSession`) re-dispatches only the prompt, so it does not carry this.
   */
  systemContext?: string;
  /** Route this one send to the agent executor (still gated on the agent-mode feature flag). */
  forceAgent?: boolean;
  /** The Studio production a Direct launch directs; sent with the agent start so the server marks the session. */
  productionCompositionId?: string;
  /** Called when the send is refused before dispatch (one already in flight, validation, setup). */
  onRefused?: () => void;
}

interface UseSendMessageResult {
  submitting: boolean;
  stoppingMessage: boolean;
  pendingAutoSubmitGoal: string | null;
  handleSendClick: (prompt?: string, options?: SendClickOptions) => Promise<IChatHistoryItemDocument | undefined>;
  handleStopMessage: () => Promise<void>;
}

/**
 * Encapsulates all message-sending logic for the SessionBottom:
 * - handleSendClick: validates input, dispatches to command or LLM handler,
 *   performs optimistic navigation for new sessions, and resets UI state.
 * - handleStopMessage: cancels an in-flight generation.
 * - Auto-submit effect: fires a queued quest goal once the websocket is open.
 *
 * Two concerns are delegated to dedicated hooks:
 * - useLLMSettingsAssembly: builds the LLMSettings payload and resolves the
 *   effective tool list (Smart/Fast/briefcase-override ladder).
 * - useProgrammaticSubmit: drives external sends via useChatInput.programmaticSubmit
 *   and briefcase programmaticLaunch dispatches.
 */
export function useSendMessage({
  lexicalInputRef,
  chatInputRef,
  clearFiles,
  stream,
  chatCompletion,
  setChatCompletion,
  onAgentsAttached,
}: UseSendMessageParams): UseSendMessageResult {
  const {
    currentSession,
    currentSessionId,
    addMessageToSession,
    setCurrentSession,
    workBenchAgents,
    setWorkBenchAgents,
    setCurrentSessionId,
  } = useSessions();

  const pendingFirstMessage = useSessionLayout(s => s.pendingFirstMessage);
  const effectiveSessionId = pendingFirstMessage ? null : currentSessionId;

  const workBenchFiles = useWorkBenchFiles(currentSessionId || undefined);
  const { currentUser } = useUser();
  // Send-time validation must see the live balance - the server enforces
  // credits on the reservation regardless, but the frozen display value
  // would let this client-side check miss a genuine mid-turn exhaustion.
  const effectiveCredits = useEffectiveCredits({ live: true });
  const { sendJsonMessage, readyState, resetLastJsonMessage } = useWebsocket();
  const queryClient = useQueryClient();
  const { migrateQuests, migrateSession, cleanupOptimistic } = useSessionCacheMigration();
  const { assembleSettings, resolveTools } = useLLMSettingsAssembly();
  const recordImageTemplateUse = useRecordImageTemplateUse();
  const navigate = useNavigate();
  const location = useLocation();
  const createDataLakeSession = useCreateDataLakeSession();
  const { projectId: routerProjectId } = useSearch({ strict: false }) as { projectId?: string };
  const { data: modelInfo } = useModelInfo();
  const { accessibleModels, userTags } = useAccessibleModels();
  const adminAssistantPlatformPays = useAdminAssistantPlatformPays();
  // A platform-paid admin assistant turn never spends this user's credits; the server still refuses one it won't fund.
  const enforceCredits =
    !!useGetSettingsValue('enforceCredits') && !isOwnCreditGateWaived(currentSession, adminAssistantPlatformPays);
  const continuesWithoutCredits = useContinuesWithoutCredits();
  // Layer-1 admin gate via `useFeatureEnabled('agentMode')`. Mirrors the check in
  // `SessionToolbar`, and must go through the same gate so the EnableAgentMode
  // org-wide kill switch and EnableAgentModeDefault admin default actually reach
  // routing - not just the raw per-user pref. Otherwise a user who flipped the
  // bolt ON and later lost the feature (admin kill switch) would silently keep
  // routing every send to `agent_executor` with no UI to disable it.
  const { settings: userSettings } = useUserSettings();
  const { isFeatureEnabled, isAdminFeatureEnabled } = useFeatureEnabled();
  const agentModeFeatureEnabled = isFeatureEnabled('agentMode');
  // Studio Direct needs only the org-wide switch, not the personal toggle: its launch and follow-ups carry their own
  // intent to run on the agent executor.
  const agentModeAdminEnabled = isAdminFeatureEnabled('EnableAgentMode');
  // Only the admin flags: the server already checked the full Productions access (audience, plan) before it
  // marked the session, and the executor re-checks Productions access for the user on every run.
  const productionsFlagOn = studioFeatureSettingKeys('productions').every(isAdminFeatureEnabled);
  // Layer-2 preference. Default `'off'` per IUserPreferences. Only meaningful
  // when Layer-1 (`agentModeFeatureEnabled`, resolved above via
  // `useFeatureEnabled('agentMode')`) is true; non-gated users never reach the
  // classifier branch below. Read from `userSettings` (not
  // `currentUser.preferences`) so optimistic writes via `updatePreferences`
  // take effect on the very next send instead of waiting for the server echo.
  const agentModeDefault = userSettings.agentModeDefault ?? 'off';
  const { getSettingObject, authedSettingsLoaded } = useAdminSettings();
  // Admin-level kill switch. Default to enabled so the classifier runs unless
  // an admin explicitly turns it off; matches `IntentClassifierConfigSchema`.
  // Gated on `authedSettingsLoaded`: `orchestrationDefaults` is not `publicSafe`, yet
  // `mergeIntoDefaults` seeds it with the compiled-in schema default for BOTH the public and
  // the authed query. So before the authed fetch resolves this would read the seed's
  // `intentClassifier.enabled: true` even for an org that explicitly disabled the classifier.
  const intentClassifierAdminEnabled =
    authedSettingsLoaded &&
    getSettingObject<{ intentClassifier?: { enabled?: boolean } }>('orchestrationDefaults', {})?.intentClassifier
      ?.enabled !== false;
  const classifyIntent = useIntentClassifier();
  const liveAI = useAdvancedAISettings(state => state.liveAI);
  const { data: availableAgents = [] } = useGetAgents();
  const { data: sessionAgents = [] } = useGetSessionAgents(effectiveSessionId);

  const [
    model,
    imageModel,
    imageEditModel,
    temperature,
    max_tokens,
    size,
    quality,
    style,
    isMementosEnabled,
    isArtifactsEnabled,
    isAgentsEnabled,
    isLatticeEnabled,
    safety_tolerance,
    prompt_upsampling,
    seed,
    output_format,
    researchMode,
    skipAutoOffers,
    thinking,
    enabledMcpServers,
    disabledMcpConnections,
    enabledPlatformMcpConnections,
    deepResearchConfig,
    organizationId,
    agentMode,
    disableAutoRouteForThisSession,
  ] = useLLM(
    useShallow(s => [
      s.model,
      s.imageModel,
      s.imageEditModel,
      s.temperature,
      s.max_tokens,
      s.size,
      s.quality,
      s.style,
      s.isMementosEnabled,
      s.isArtifactsEnabled,
      s.isAgentsEnabled,
      s.isLatticeEnabled,
      s.safety_tolerance,
      s.prompt_upsampling,
      s.seed,
      s.output_format,
      s.researchMode,
      s.skipAutoOffers,
      s.thinking,
      s.enabledMcpServers,
      s.disabledMcpConnections,
      s.enabledPlatformMcpConnections,
      s.deepResearchConfig,
      s.organizationId,
      s.agentMode,
      s.disableAutoRouteForThisSession,
    ])
  );

  const [chatInputValue, setChatInputValue, clearDraft] = useChatInput(
    useShallow(s => [s.chatInputValue, s.setChatInputValue, s.clearDraft])
  );

  const pendingMessageFilesRaw = useSessionLayout(s => s.pendingMessageFiles);
  const pendingMessageFiles = pendingMessageFilesRaw ?? [];

  const { safeMaxTokens, maxInputTokens, effectiveMaxOutputTokens } = useTokenLimits({
    model,
    modelInfo,
    max_tokens,
    chatInputLength: chatInputValue.length,
  });

  const attachAgentsToSession = useAttachAgentsToSession({
    currentSessionId,
    sessionAgents,
    onAgentsAttached,
  });

  // Imperative dispatch API for `@mention` routing below. The matching WS
  // subscriptions live at app root (`AgentExecutionSubscriber`) so they
  // survive route navigation - keeping them here used to drop the first
  // `execution_started` event during the `/new -> /notebooks/$id` swap.
  const agentExecution = useAgentExecutionDispatch();

  const [submitting, setSubmittingState] = useState<boolean>(false);
  // Ref-based mutex: React state updates are batched, so two rapid calls can
  // both read `submitting === false` from their closure. The ref flips
  // synchronously, making the guard at the top of runSendClick airtight.
  const submittingRef = useRef(false);
  const setSubmitting = useCallback((value: boolean) => {
    submittingRef.current = value;
    setSubmittingState(value);
  }, []);
  // Set once `handler()` below has actually posted the message. A throw past that point
  // (quest adoption, cache migration, cleanup) must not be reported as a refusal - the
  // send already happened, so `onRefused` would wrongly tell the caller its pick was lost.
  const dispatchedRef = useRef(false);
  const [stoppingMessage, setStoppingMessage] = useState<boolean>(false);
  const [pendingAutoSubmitGoal, setPendingAutoSubmitGoal] = useState<string | null>(null);

  // Consume a quest launch intent from the /quests page (auto-submit).
  // The /new route records it in a useLayoutEffect, which runs before this
  // effect; consume-once semantics prevent replay on refresh or remount. Re-run on entering
  // /new too: the notebook shell keeps this composer mounted when a notebook navigates there.
  const isOnNewNotebookRoute = location.pathname === '/new';
  useEffect(() => {
    if (!isOnNewNotebookRoute) return;
    const intent = consumeQuestLaunchIntent();
    if (intent) {
      setChatInputValue(intent.goal);

      if (intent.autoSubmit) {
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setPendingAutoSubmitGoal(intent.goal);
      }
    }
  }, [setChatInputValue, isOnNewNotebookRoute]);

  const sendStop = useCallback(
    async (sessionId: string, restoreTo?: IChatCompletion): Promise<void> => {
      setStoppingMessage(true);
      try {
        // No success toast: the inline statusMessage already surfaces the cancellation, and a
        // bottom-right toast covers the whole prompt area on narrow layouts (e.g. chat docked
        // to the right). A failed cancel has no inline surface, so it does toast.
        const stopped = await stopChatCompletion({
          sessionId,
          setChatCompletion,
          stop: stopChatMessage,
          getCachedQuestStatus: questId =>
            queryClient
              .getQueryData<{ pages?: { data: IChatHistoryItemDocument[] }[] }>(['quests', 'session', sessionId])
              ?.pages?.flatMap(page => page.data)
              .find(quest => quest?.id === questId)?.status,
          restoreTo,
        });
        if (!stopped) toast.error('Error cancelling generation');
      } finally {
        setStoppingMessage(false);
      }
    },
    [setChatCompletion, queryClient]
  );

  // Survives the optimistic -> real id switch: the notebook shell keeps this composer mounted.
  const [deferredStop] = useState(() => new DeferredStop(setChatCompletion));
  useEffect(() => () => deferredStop.drop(), [deferredStop]);
  useEffect(() => {
    const held = deferredStop.resolve(chatCompletion);
    if (held) void sendStop(held.sessionId, held.beforeStop);
  }, [deferredStop, chatCompletion, sendStop]);

  const handleStopMessage = async (): Promise<void> => {
    if (!canStopNow(currentSessionId, chatCompletion)) {
      // Too early for stop-reply (no real session id or no quest yet): hold it until both exist.
      if (!chatCompletion.completed) deferredStop.request(chatCompletion);
      return;
    }
    await sendStop(currentSessionId);
  };

  // Body of the send. Always call it through `handleSendClick` below, never
  // directly: the wrapper is what releases the submit mutex if this throws.
  const runSendClick = async (
    newPrompt?: string,
    options?: SendClickOptions
  ): Promise<IChatHistoryItemDocument | undefined> => {
    dispatchedRef.current = false;
    if (submittingRef.current) {
      options?.onRefused?.();
      return;
    }

    // Lock out concurrent sends immediately so a second click/Enter during
    // validation or the host-create await cannot slip through the guard above.
    setSubmitting(true);

    // For editor-driven sends (newPrompt === undefined) serialize the composer to
    // markdown so inline formatting (Ctrl+B / Ctrl+I) round-trips into the rendered
    // user bubble. getSerializedValue() emits plain text when no formatting was
    // applied (only code blocks gain their fences), so slash-commands and
    // literal-markdown senders are unaffected; the char counter and drafts read the
    // unfenced onChange text, so a code block adds a few chars here. Falls back to
    // the plain chatInputValue when the editor ref isn't mounted. Programmatic sends
    // pass newPrompt explicitly and bypass the editor (mirrors the getMentions()
    // guard below).
    const typedPrompt = newPrompt ?? lexicalInputRef.current?.getSerializedValue() ?? chatInputValue;
    // A typed bare key ("2") picks that option of the newest reply's open choices, sending exactly
    // what its button would. Editor sends only: a programmatic prompt is already what it means.
    const newestTurn = currentSession ? useReplyChoices.getState().newestBySession[currentSession.id] : undefined;
    const choiceKey = newPrompt === undefined ? expandChoiceKey(typedPrompt, newestTurn?.suggestedChoices) : null;
    const prompt = choiceKey?.prompt ?? typedPrompt;
    // Validation (and the message the server stores) sees the serialized prompt,
    // so a formatted message counts its markdown syntax toward the input budget
    // (e.g. `**bold**` is 4 chars over `bold`). The overhead is markup-only and
    // well within existing token headroom; flagged here in case token accounting
    // is ever tightened.
    const errorMessage = validateChatInput({
      inputText: prompt,
      accessibleModels,
      maxInputTokens,
      effectiveMaxOutputTokens,
      currentUser,
      effectiveCredits,
      enforceCredits: enforceCredits && !continuesWithoutCredits,
      selectedModel: model,
      recordedTutorialTurn: isRecordedTutorialTurn(prompt),
    });
    if (errorMessage) {
      console.error(errorMessage);
      toast.error(errorMessage);
      setSubmitting(false);
      options?.onRefused?.();
      return;
    }
    // Normalized and capped here, the boundary every caller passes through, and before any
    // session creation or host hand-off, so an over-cap value never half-sends.
    // Spread into each route's payload only when set, so a send without it is unchanged.
    const resolvedSystemContext = resolveSystemContext(options?.systemContext);
    if (resolvedSystemContext.kind === 'tooLong') {
      console.error(
        `[useSendMessage] Refused send: systemContext is ${resolvedSystemContext.length} characters (max ${PROMPT_TEXT_MAX}).`
      );
      toast.error('This prompt could not be sent: its extra instructions are too long.');
      setSubmitting(false);
      options?.onRefused?.();
      return;
    }
    const systemContext = resolvedSystemContext.kind === 'ok' ? resolvedSystemContext.systemContext : undefined;
    const systemContextField = systemContext ? { systemContext } : {};
    if (currentSession && newestTurn?.suggestedChoices && choiceKey?.pickedIndex != null) {
      void recordReplyChoice(queryClient, {
        sessionId: currentSession.id,
        questId: newestTurn.questId,
        suggestedChoices: newestTurn.suggestedChoices,
        index: choiceKey.pickedIndex,
      });
    }

    // Host-managed first-message creation (e.g. /opti's treated workspace session).
    // When there is no active session and a host route has registered a session factory
    // (useSessionRouter.hostCreateSession), delegate creation to it instead of falling
    // through to the server's generic getOrCreateSession path - which would mint a
    // `surface: null` session and orphan the notebook from the surface's scoped nav.
    // The host creates the treated session, makes it active, and re-dispatches this exact
    // prompt via programmaticSubmit (consumed below once currentSession is non-null), so the
    // message is not lost - we return here to avoid a duplicate generic send.
    if (!currentSession) {
      const hostCreateSession = useSessionRouter.getState().hostCreateSession;
      if (hostCreateSession) {
        await hostCreateSession(prompt);
        setSubmitting(false);
        return;
      }
    }

    // Detect agent mentions, attached below (existing notebook) or created with it (new one).
    //
    // Two sources, unioned:
    //   1. Structured mentions from the Lexical editor tree (`getMentions()`).
    //      This is the source of truth for anything the user picked from the
    //      typeahead - it survives hyphens, dots, and unicode, none of which
    //      a regex can safely round-trip. Only consulted when the prompt
    //      actually came from the editor (`newPrompt === undefined`); for
    //      programmatic sends (e.g. the opti "Draft a problem with AI") the editor
    //      tree is unrelated to the prompt being sent and would otherwise
    //      leak unrelated mentions left lingering in the input.
    //   2. Regex fallback over the raw prompt text. Covers callers that don't
    //      go through Lexical: programmatic sends, auto-submitted quest goals
    //      from localStorage, and any pasted `@handle` text the user didn't
    //      pick from the typeahead.
    let mentionedAgents: IAgent[] = [];
    try {
      const structuredMentions = newPrompt === undefined ? (lexicalInputRef.current?.getMentions() ?? []) : [];
      const textMentions = detectAgentMentions(prompt);
      const mentions = Array.from(new Set([...structuredMentions.map(m => m.value.toLowerCase()), ...textMentions]));

      if (mentions.length > 0) {
        perfLogger.log(`🔍 Detected agent mentions: ${mentions.join(', ')}`);
        mentionedAgents = findAgentsByMentions(mentions, availableAgents);
        if (mentionedAgents.length > 0) {
          perfLogger.log(`🤖 Found matching agents: ${mentionedAgents.map(a => a.name).join(', ')}`);
        }
      }
    } catch (error) {
      console.error('Error detecting agent mentions:', error);
    }
    const createsSession = sendCreatesSession(location.pathname, currentSession, currentSessionId);
    const newSessionAgentIds = newSessionAgentIdsFor(workBenchAgents, mentionedAgents, createsSession);

    // Data Lake mode with no session yet: create the grounded session up front so the FIRST
    // message is retrieval-grounded. Creation (cache seeding, adoption, /new -> notebook URL
    // swap) lives in useCreateDataLakeSession, shared with the explorer's file-click path.
    // (The submit lock at the top of this function keeps a rapid second Enter from racing
    // the awaited create into a second creation.)
    let dataLakeCreated: ISessionDocument | null = null;
    if (!currentSession && useDataLakeMode.getState().enabled) {
      try {
        dataLakeCreated = await createDataLakeSession({ agentIds: newSessionAgentIds });
      } catch (error) {
        console.error('Data Lake session create failed:', error);
        setSubmitting(false);
        toast.error("Couldn't start the chat - please try again.");
        options?.onRefused?.();
        return;
      }
    }

    // A client-created session is known before anything is posted, so the stream gate can hold
    // the still-null view to it; a server-minted one is recorded on session.created.
    setSessionLayout({
      selectedArtifactId: undefined,
      artifactData: undefined,
      pendingRealSessionId: dataLakeCreated?.id ?? null,
    });
    const session = currentSession;
    let sessionToSend = session;
    if (dataLakeCreated) sessionToSend = dataLakeCreated;
    let isNewSession = false;
    // Tracks the client-generated tmpId during optimistic pre-navigation so we
    // can clean up the fake cache entry if the API call fails.
    let optimisticTmpId: string | null = null;
    const enabledFiles = workBenchFiles.map(file => file.fileName);
    const [command, params] = extractCommandAndParams(liveAI, model, INFINITE_VALUE, prompt, enabledFiles);
    const imageSendMode = chatImageSendMode(liveAI, model, prompt);
    const userId = currentUser!.id;
    const projectId = routerProjectId;

    // Count a template use when a normal (non-slash-command) prompt is sent on an
    // image model whose settings match a saved template. Gate on the ORIGINAL
    // prompt, not `command` - `command` is always set here (`/llm` for a plain
    // send). Fire-and-forget; further gated internally (feature flag, AI toggle,
    // image model, settings match).
    if (isTemplateUseEligiblePrompt(prompt)) recordImageTemplateUse();

    let orchestrationAgent: IAgent | null = null;
    // First @mentioned agent (regardless of orchestration fields). Used as the
    // dispatch `agentId` when the run lands on the executor so the executor
    // injects THIS agent's persona - @tagging a plain persona agent must run it,
    // not the synthetic default (#agent-mode-persona / @-tag-enables-agent).
    const mentionedAgent: IAgent | null = mentionedAgents[0] ?? null;
    try {
      if (mentionedAgents.length > 0) {
        // A new notebook takes them through `newSessionAgentIds`; `currentSessionId` may be stale here.
        if (!createsSession) await attachAgentsToSession(mentionedAgents);
        // Pick the orchestration-configured agent (if any) so routeQuery
        // can preserve the earlier `@specific-agent` dispatch path.
        orchestrationAgent = pickOrchestrationAgent(mentionedAgents);
      }
    } catch (error) {
      console.error('Error auto-attaching agents:', error);
    }

    // Routing: `routeQuery()` is the single source of truth for whether to
    // dispatch the agent executor or the standard chat completion path.
    // It consolidates three signals into one decision:
    //   1. The Agent-mode toggle (`agentMode.enabled` -> `userOverride`)
    //   2. Mentioned orchestration agents (preserves the @specific-agent flow)
    //   3. The `@agent` literal trigger + complexity heuristic
    // The earlier branch that dispatched on `orchestrationAgent && isAgentsEnabled`
    // is intentionally removed - running both alongside would double-dispatch.
    const sessionFabFileIdsForRouting = workBenchFiles.map(f => f.id);
    // Exclude files still pending a content-moderation scan or already flagged 'blocked'
    // from every attachment-id set built below - otherwise a held/blocked image ships
    // with the message, the server silently skips it (buildDataSources ignores
    // unservable fabFiles), and neither the LLM nor the user gets any signal. The Send
    // button already stays disabled while scanning (hasBlockingPendingFiles in
    // useSessionLayout), so this is the last line of defense for that case (e.g. a
    // programmatic/auto-submit send that bypasses the button); for 'blocked' files, which
    // are meant to stay individually removable rather than trap the composer, this is the
    // only place they get excluded, so surface a toast once per send.
    const { ids: sendableMessageFileIds, hadBlocked: hasBlockedMessageFile } =
      getSendableMessageFileIds(pendingMessageFiles);
    if (hasBlockedMessageFile) {
      toast.warning("An image couldn't be added — it may violate our content policy.");
    }
    const messageFileIdsForRouting = sendableMessageFileIds;
    const sentMessageOnlyFileIds = messageOnlyFileIds(pendingMessageFiles);
    const mirrorPins = (sessionId: string | null | undefined) =>
      mirrorPinnedMessageFiles(sessionId, pendingMessageFiles, sendableMessageFileIds, setCurrentSession);
    // Routing verdict ONLY - `tools`/`researchMode` are deliberately omitted.
    // Passing them trips the classifier's tool short-circuit, which is a
    // session-level setting: with any of recharts / image generation / deep
    // research / chess / research mode toggled on, EVERY prompt scores
    // 'complex' and auto-routes for the rest of the session. The tool-aware
    // verdict is computed separately where it is actually consumed (LLMCommand
    // for rapid reply, ChatCompletionProcess for feature selection and
    // reasoning effort); nothing in this hook ships this value to the server.
    const routingComplexity = classifyQueryComplexity(
      prompt,
      sessionFabFileIdsForRouting,
      messageFileIdsForRouting,
      undefined,
      undefined,
      sessionAgents.map(a => a.id)
    );
    // Real slash commands (e.g. `/roll`) and chat image sends must run
    // their own handler even when the Agent-mode toggle is ON - otherwise the
    // executor branch returns before `handler(sessionToSend)` is reached and
    // the send silently never executes. `/llm` is the implicit default and
    // does NOT count as a real slash command here.
    const isRealSlashCommand =
      imageSendMode !== undefined || (command !== '/llm' && commandHandlers[command as CommandKey] !== undefined);
    // Gate the override on the Layer-1 flag so a stale persisted
    // `agentMode.enabled` doesn't outlive a feature-flag revocation, and skip
    // it entirely for real slash commands so they keep dispatching normally.
    const agentToggleActive = agentModeFeatureEnabled && agentMode.enabled && !isRealSlashCommand;
    // A notebook the Studio Direct button started stays in agent mode with the production tools on every turn:
    // the director's tools exist only in the agent executor, and a plain chat turn would claim work it cannot do.
    // With Agent Mode off org-wide the turn stays plain chat with its own tools: the chat path cannot run the director's.
    const directedSession =
      agentModeAdminEnabled &&
      productionsFlagOn &&
      !isRealSlashCommand &&
      Boolean(sessionToSend?.productionCompositionId);
    const toolsOverride = options?.toolsOverride ?? (directedSession ? [...DIRECTOR_TOOLS] : undefined);
    // 'on' = "agent_executor used by default". Treated as a force_agent
    // override on every send (verification: Layer-1 + 'always on' + "hi" ->
    // ReAct dispatched). Layer-1 gated and slash-command-bypassed for the
    // same reasons as the toggle.
    const agentDefaultOn = agentModeFeatureEnabled && agentModeDefault === 'on' && !isRealSlashCommand;

    // Classifier wire-up - Layer-1-gated, opt-in via `agentModeDefault === 'auto'`.
    // Runs only on `'contextual'` queries where the rule-based router won't
    // already pick `agent_executor` (`'complex'`) or already short-circuit
    // (`'simple'` greetings etc.). Non-gated users never reach this branch.
    const promptHasAgentMention = prompt.includes('@');
    const promptHasAgentLiteral = hasExplicitAgentLiteral(prompt);
    const shortCircuit = evaluateShortCircuits({
      message: prompt,
      agentToggleEnabled: agentToggleActive || agentDefaultOn,
      hasAgentMention: promptHasAgentMention,
      hasAgentLiteral: promptHasAgentLiteral,
      model,
      isRealSlashCommand,
      disableAutoRouteForThisSession,
      intentClassifierAdminEnabled,
    });

    let classifierUpgraded = false;
    const classifierEligible =
      agentModeFeatureEnabled &&
      agentModeDefault === 'auto' &&
      routingComplexity === 'contextual' &&
      !shortCircuit.shortCircuit;

    if (classifierEligible) {
      const outcome = await classifyIntent({
        userId,
        message: prompt,
        hasFileAttachments: sessionFabFileIdsForRouting.length + messageFileIdsForRouting.length > 0,
        hasAgentMention: promptHasAgentMention,
      });
      if (outcome.status === 'decided' && outcome.decision.useAgent && !outcome.shadowMode) {
        classifierUpgraded = true;
        perfLogger.log(
          `🧭 classifier upgraded → useAgent=true (model=${outcome.decision.classifierModel}, ` +
            `latency=${outcome.decision.latencyMs}ms, cacheHit=${outcome.decision.cacheHit})`
        );
      } else if (outcome.status === 'timeout') {
        perfLogger.log('🧭 classifier_timeout — falling through to rule-based routing');
      } else if (outcome.status === 'error') {
        perfLogger.log(`🧭 classifier error: ${outcome.message} — falling through`);
      }
    } else if (shortCircuit.shortCircuit) {
      perfLogger.log(`🧭 classifier short-circuit: ${shortCircuit.reason}`);
    }

    const userOverride: 'force_agent' | undefined =
      agentToggleActive ||
      agentDefaultOn ||
      classifierUpgraded ||
      (agentModeAdminEnabled && options?.forceAgent === true) ||
      directedSession
        ? 'force_agent'
        : undefined;
    // Heuristic auto-routing (`routingComplexity === 'complex'` ->
    // agent_executor) is opt-in via the `'auto'` default - never the 'off'
    // default or a bare feature flag. Without this gate, a query the classifier
    // deems 'complex' on its text alone dispatched the executor while the
    // composer toggle read OFF. Slash-command-bypassed for the same reason as
    // the toggle/default overrides above.
    //
    // Also honor the session-scoped opt-out. Dismissing the
    // AutoRouteBadge sets `disableAutoRouteForThisSession`, which already gates
    // the classifier path (via `evaluateShortCircuits`); mirror it here so the
    // same Dismiss actually stops the rule-based complexity reroute too -
    // otherwise the badge's Dismiss button is a no-op on the `complexity` path.
    const autoRouteEnabled =
      agentModeFeatureEnabled && agentModeDefault === 'auto' && !isRealSlashCommand && !disableAutoRouteForThisSession;
    const routeTarget = routeQuery({
      message: prompt,
      complexity: routingComplexity,
      agentExecutorEnabled: isAgentsEnabled,
      userOverride,
      hasOrchestrationAgent: orchestrationAgent !== null,
      autoRouteEnabled,
    });
    perfLogger.log(
      `🧭 routeQuery → ${routeTarget} (routingComplexity=${routingComplexity}, toggle=${agentToggleActive}, ` +
        `default=${agentModeDefault}, classifier=${classifierUpgraded})`
    );

    // Provenance for the AutoRouteBadge and per-decision telemetry.
    // The precedence mirrors `routeQuery`'s order: explicit user signals
    // (mention / `@agent` literal / manual toggle) win over classifier
    // inference, which wins over the `'on'` user-default. Only meaningful
    // when the route actually lands on `agent_executor`.
    const routingSource = pickRoutingSource({
      routeTarget,
      orchestrationAgent,
      promptHasAgentLiteral,
      agentToggleActive,
      classifierUpgraded,
      agentDefaultOn,
      // Input for the rule-based complexity fallback (`autoRouteEnabled
      // && complexity === 'complex'` in routeQuery). This is just a signal, not
      // the verdict: `pickRoutingSource` returns `'complexity'` only when every
      // higher-precedence source misses. So `complexityUpgraded === true` does
      // NOT imply the complexity path won - e.g. with `agentModeDefault === 'on'`
      // a complex prompt still resolves to `'user-default'` (see
      // pickRoutingSource.test.ts). Precedence decides; this only feeds it.
      complexityUpgraded: routingComplexity === 'complex',
    });
    // Local-only `effectiveAgentMode` - no Zustand write on the send hot path.
    // Nothing in the current UI reads `agentMode.source`; the value only
    // matters to the LLMCommand payload + WS dispatch, both threaded below.
    const effectiveAgentMode = routingSource ? { enabled: agentMode.enabled, source: routingSource } : agentMode;

    const llmSettings = assembleSettings({ stream, safeMaxTokens });
    const imageSettings: GenerateImageToolCall = {
      // Use primary model when user has selected an image model directly;
      // otherwise (text-model session using the image_generation tool) prefer
      // the @mentioned/dispatched agent's `preferredImageModel` override, then
      // fall back to the user's Smart Tools image selection. Mirrors how an
      // agent's `preferredModel` overrides the text model (#agent-mode-image-gen).
      // any: GenerateImageToolCall model type doesn't include all ImageModels variants
      model: (isImageModel(model)
        ? model
        : (orchestrationAgent ?? mentionedAgent)?.preferredImageModel || imageModel) as any,
      editModel: imageEditModel as any,
      size,
      quality,
      style,
      safety_tolerance,
      prompt_upsampling,
      seed,
      output_format,
    };

    // Snapshot the current audio-generation selections so the audio_generation tool has
    // provider/voice/format/duration defaults without the model having to pick them. Read
    // synchronously from the store (single source of truth, #1055/PR #1183) at send time,
    // exactly as the direct Generate Audio action does. An empty `voice` stays empty so the
    // server falls back to the user's preferredVoice / provider default.
    const audioState = useAudioGenSettings.getState();
    const audioSettings: AudioGenerationToolCall = {
      ttsProvider: audioState.ttsProvider,
      voice: audioState.voice || undefined,
      format: audioState.format,
      languageCode: audioState.languageCode || undefined,
      durationSeconds: audioState.durationSeconds,
      promptInfluence: audioState.promptInfluence,
    };

    const currentModelInfo = modelInfo?.find(m => m.id === model);
    const sentThinking = thinkingForSend(thinking, currentModelInfo);
    // Minted before tool resolution so the first turn's Smart-mode tools are remembered under the
    // session this send creates, not a stale currentSession; useSessionCacheMigration carries
    // them to the real id. Used by the optimistic pre-navigation below.
    const newSessionTmpId = location.pathname === '/new' && !dataLakeCreated ? createOptimisticSessionId() : null;
    // Read once here: only the send that creates the session carries it. The switch resets once the
    // send goes ahead, so the next /new starts as an ordinary notebook.
    const retentionMode: SessionRetentionMode | undefined =
      newSessionTmpId && useTemporaryChat.getState().enabled ? 'temporary' : undefined;
    // Tool-resolution ladder (model-capability gate -> Smart recommendations -> Fast ->
    // briefcase per-message override) extracted to useLLMSettingsAssembly.
    // A briefcase override requiring tools the model can't run REFUSES the send rather
    // than silently degrading to a tool-less send.
    const { effectiveTools, refused } = resolveTools({
      prompt,
      supportsTools: !!currentModelInfo?.supportsTools,
      toolsOverride,
      skipAutoOffers,
      activeSurface: sessionToSend?.surface,
      deniedTools: effectiveDisabledTools(currentSession),
      sessionId: newSessionTmpId ?? sessionToSend?.id,
    });
    if (refused) {
      setSubmitting(false);
      options?.onRefused?.();
      return;
    }
    if (newSessionTmpId) useTemporaryChat.getState().reset();
    // Tool-directed or context-carrying send: see LLMCommandArgs.skipRapidReply. The ack
    // model sees neither the tools nor the hidden system context, so with either present an
    // instant ack could contradict what the real reply is told to do.
    const skipRapidReply = (toolsOverride?.length ?? 0) > 0 || systemContext !== undefined;

    // Warn if images are attached but a TEXT model can't see them (no vision). Gated to text
    // models: for image models "vision" is irrelevant - image-input capability is handled by
    // the image-model block below. Without the type gate this fired for every image model
    // (none set supportsVision), wrongly telling a Kontext user - a model that REQUIRES an
    // image - that their image "will not be visible".
    const hasImageFiles =
      pendingMessageFiles.some(pf => isImageAttachment(pf.fabFile.mimeType)) ||
      workBenchFiles.some(f => isImageAttachment(f.mimeType));
    if (hasImageFiles && currentModelInfo?.type === 'text' && !currentModelInfo.supportsVision) {
      toast.warning(
        `${currentModelInfo.name || model} does not support image input. Your images will not be visible to the model.`
      );
    }

    // Image-gen: a text-to-image-only model ('none' - no variation support and not a
    // required-input model like Kontext/Fill) can't use an attached image. The server
    // drops it and generates from the prompt alone, so warn rather than let it silently
    // vanish. Uses hasImageFiles (workbench AND inline paperclip attachments) since both
    // now feed generation. (Vision above is the text-model case; this is the image-model case.)
    if (
      hasImageFiles &&
      currentModelInfo?.type === 'image' &&
      !currentModelInfo.supportsImageVariation &&
      !requiresImageInput(currentModelInfo.id)
    ) {
      toast.info(
        `${currentModelInfo.name || model} can't transform an attached image - generating from your prompt only.`
      );
    }

    let handler: (
      notebook: ISessionDocument | null
    ) => Promise<{ session: ISessionDocument; quest: IChatHistoryItemDocument } | void>;

    if (imageSendMode || commandHandlers[command as CommandKey]) {
      const sessionFileIds = workBenchFiles.map(f => f.id);
      const messageLevelFileIds = sendableMessageFileIds.filter(id => !sessionFileIds.includes(id));

      handler = async notebook => {
        perfLogger.log('🧪 DEBUG AGENT DETECTION:');
        perfLogger.log('  - isAgentsEnabled:', isAgentsEnabled);
        perfLogger.log('  - Message contains @:', prompt.includes('@'));
        perfLogger.log('  - Full message:', prompt);

        return await dispatchSend(commandHandlers, imageSendMode, {
          userId,
          username: currentUser?.username,
          userEmail: currentUser?.email ?? undefined,
          command,
          // An image send takes the prompt as typed, without the /llm history and context prefixes.
          params: imageSendMode ? prompt : params,
          currentSession: notebook,
          model: model as any,
          workBenchFiles,
          agentIds: newSessionAgentIds,
          retentionMode,
          sendJsonMessage,
          promptFileIds: messageLevelFileIds,
          messageOnlyFileIds: sentMessageOnlyFileIds,
          optimisticSessionId: optimisticTmpId ?? undefined,
          enableMementos: isMementosEnabled,
          enableArtifacts: isArtifactsEnabled,
          enableAgents: isAgentsEnabled,
          enableLattice: isLatticeEnabled,
          queryClient,
          thinking: sentThinking,
          tools: effectiveTools,
          projectId,
          organizationId,
          researchMode,
          skipAutoOffers,
          skipRapidReply,
          agentMode: effectiveAgentMode,
          deepResearchConfig,
          imageConfig: imageSettings,
          audioConfig: audioSettings,
          modelConfigurations: accessibleModels,
          userTags,
          setChatCompletion,
          addMessageToSession,
          ...llmSettings,
          mcpServers: enabledMcpServers ?? undefined,
          disabledMcpConnections,
          enabledPlatformMcpConnections,
          // TODO: Remove this once. New one is in imageConfig
          size,
          quality,
          style,
          safety_tolerance,
          prompt_upsampling,
          seed,
          output_format,
          ...systemContextField,
        });
      };
    } else {
      const sessionFileIds = workBenchFiles.map(f => f.id);
      const messageLevelFileIds = sendableMessageFileIds.filter(id => !sessionFileIds.includes(id));

      handler = async notebook => {
        return await handleLLMCommand({
          userId,
          params: prompt,
          currentSession: notebook,
          model: model as ModelName,
          workBenchFiles,
          agentIds: newSessionAgentIds,
          retentionMode,
          sendJsonMessage,
          promptFileIds: messageLevelFileIds,
          messageOnlyFileIds: sentMessageOnlyFileIds,
          enableMementos: isMementosEnabled,
          enableArtifacts: isArtifactsEnabled,
          enableAgents: isAgentsEnabled,
          enableLattice: isLatticeEnabled,
          queryClient,
          thinking: sentThinking,
          tools: effectiveTools,
          projectId,
          organizationId,
          researchMode,
          skipAutoOffers,
          skipRapidReply,
          deepResearchConfig,
          imageConfig: imageSettings,
          audioConfig: audioSettings,
          setChatCompletion,
          ...llmSettings,
          mcpServers: enabledMcpServers ?? undefined,
          disabledMcpConnections,
          enabledPlatformMcpConnections,
          optimisticSessionId: optimisticTmpId ?? undefined,
          // Forward Agent-mode state for telemetry / future server-side
          // routing. The chat completion path doesn't branch on this -
          // routeQuery has already steered us here when it's the intended
          // path - but we still surface the source so per-decision logs can
          // attribute the choice.
          agentMode: effectiveAgentMode,
          ...systemContextField,
        });
      };
    }

    // Optimistic pre-navigation: on /new, always create a fresh session immediately,
    // even if currentSession is stale from the previous route (useEffect cleanup runs
    // after render, so context may not be cleared yet when the user sends quickly).
    if (newSessionTmpId) {
      isNewSession = true;
      const tmpId = newSessionTmpId;
      optimisticTmpId = tmpId;
      const now = new Date();

      const syntheticSession: ISessionDocument = {
        id: tmpId,
        name: 'New Notebook',
        userId: currentUser!.id,
        lastUpdated: now,
        firstCreated: now,
        createdAt: now,
        updatedAt: now,
        knowledgeIds: workBenchFiles.map(f => f.id),
        agentIds: newSessionAgentIds,
        isGlobalRead: false,
        isGlobalWrite: false,
        users: [],
        groups: [],
        // Keeps the optimistic session out of the sidebar list, as the real one will be.
        ...(retentionMode ? { retentionMode } : {}),
      };

      // Store the message text and the tmpId so SessionContainer can (a) render
      // PendingFirstMessage immediately and (b) read the exact tmpId synchronously
      // from Zustand when session.created fires (avoids stale-ref migration bugs).
      setSessionLayout({ pendingFirstMessage: prompt, pendingOptimisticId: tmpId });

      // Seed session cache so NotebookPage's useGetSession won't 404-redirect back to /new.
      queryClient.setQueryData(['sessions', tmpId], syntheticSession);

      // Override any stale context and navigate before the API call returns.
      setCurrentSession(syntheticSession);
      setCurrentSessionId(tmpId);
      navigate({ to: '/notebooks/$id', params: { id: tmpId }, search: projectId ? { projectId } : {}, replace: true });

      // Force null so the backend creates a real session - the synthetic session is
      // client-side only and the backend must not receive the fake tmpId.
      sessionToSend = null;
    }

    // Routing: dispatch to the agent executor Lambda when `routeQuery`
    // resolves to `'agent_executor'`. The server validates `sessionId`
    // references a real Session document owned by the user (agentExecute.ts
    // L251), so the optimistic client-side ID won't work - we must create
    // the session first. The dispatch payload differs by mode:
    //   - With `orchestrationAgent`: use its preferred model + tool whitelist
    //     (preserves the earlier `@specific-agent` UX). A briefcase
    //     `toolsOverride` still wins the whitelist (see `enabledTools` below).
    //   - Without (toggle ON or `@agent` literal): run as the first agent
    //     attached with the Agents picker on the composer-selected model, or
    //     dispatch agentless when none is attached and let the executor build a
    //     synthetic profile from admin defaults.
    if (routeTarget === 'agent_executor') {
      try {
        // Same set the composer's Agents badge shows (SessionBottom `displayAgents`).
        const pickerAgents = pickerAttachedAgents(currentSessionId, sessionAgents, workBenchAgents);
        const dispatchAgent = resolveDispatchAgent(orchestrationAgent, mentionedAgent, pickerAgents);
        // Only an @mentioned agent's `preferredModel` overrides the composer model
        // (#agent-mode-persona). A picker-attached agent sets `agentId` alone, so the
        // composer-selected model still wins for it, as it does in chat mode.
        const dispatchModel = (orchestrationAgent ?? mentionedAgent)?.preferredModel ?? (model as string);
        // `currentSessionId` is a stale render-closure value on `/new` (still null even
        // after the Data Lake seam above just created + set the session), so fall back to
        // the locally-created id to avoid minting a second, ungrounded session here.
        let dispatchSessionId = currentSessionId ?? dataLakeCreated?.id;
        if (!dispatchSessionId) {
          const realSession = await generateNewSession(
            prompt.slice(0, 60),
            workBenchFiles.map(f => f.id),
            newSessionAgentIds,
            projectId,
            dispatchModel,
            undefined,
            { retentionMode }
          );
          dispatchSessionId = realSession.id;
          // Adopted here, so a later session.created (possibly another tab's) must not be read
          // as this tab's own mint - only a set pendingOptimisticId makes a tab switch to it.
          setSessionLayout({ pendingOptimisticId: null, pendingRealSessionId: realSession.id });
          if (optimisticTmpId) useSmartToolMemory.getState().migrate(optimisticTmpId, realSession.id);
          setCurrentSession(realSession);
          setCurrentSessionId(realSession.id);
          // Insert into the sessions list cache so the new notebook appears
          // in the sidebar immediately. We bypass the `useGenerateNewSession`
          // mutation hook (which would do this for us) because the agent_execute
          // flow needs to chain the WS dispatch right after - calling the raw
          // `generateNewSession` API + manually updating the cache here is the
          // minimum viable equivalent. `keysAllowedToCreate` mirrors the hook
          // so the entry lands on the sidebar's `['sessions', 'own']` infinite
          // query without disturbing other session lists (shared, projects).
          updateSessionsQueryData(queryClient, 'write', realSession);
          // Match the invalidation set in `useGenerateNewSession.onSuccess`
          // (sessions.ts:643-651) so a session created via the agent_execute
          // flow refreshes the project view + activity feed identically to
          // one created via the canonical hook.
          if (projectId) {
            queryClient.invalidateQueries({ queryKey: ['sessions', 'projects', projectId] });
            queryClient.invalidateQueries({ queryKey: ['projects', projectId] });
            queryClient.invalidateQueries({ queryKey: ['activities'] });
          }
          // Replace the optimistic URL the navigate-on-/new path already set.
          navigate({
            to: '/notebooks/$id',
            params: { id: realSession.id },
            search: projectId ? { projectId } : {},
            replace: true,
          });
        }

        // Evict prior runs from this session before dispatching a new one -
        // store would otherwise grow unbounded across a long-lived tab.
        useAgentExecutionStore.getState().clearForSession(dispatchSessionId);

        // Per-message file attachments - dedupe against the session-level set
        // so the same fabFileId isn't materialized twice into the first
        // iteration. Mirrors the dedup the `chat_completion` flow does in
        // `buildDataSources()`.
        const dispatchSessionFabFileIds = workBenchFiles.map(f => f.id);
        const dispatchMessageFileIds = sendableMessageFileIds.filter(id => !dispatchSessionFabFileIds.includes(id));

        // Render the user's prompt as a message bubble above the iteration
        // stream right away. The server creates the prompt Quest at dispatch
        // (startAgentExecution), and useAgentExecution re-keys this bubble to
        // that Quest's id once it arrives (swapOptimisticPromptBubbleId).
        // Pass `routingSource` so the AutoRouteBadge renders live on the
        // optimistic bubble instead of waiting for the persisted Quest on reload.
        createOptimisticPromptBubble(queryClient, dispatchSessionId, prompt, routingSource, dispatchMessageFileIds);

        // Iteration cap comes from the agent doc; unset when agentless or the agent has no
        // default thoroughness, so the executor fills it from admin defaults.
        const maxIters = resolveDispatchMaxIterations(dispatchAgent);
        // A briefcase `toolsOverride` wins the whitelist so an agent can't
        // drop the tools the prompt needs (see `resolveDispatchTools`). An agentless send
        // ships the user's Smart Tools marked ambient; the server unions them onto the
        // profile it resolves rather than replacing it.
        const { enabledTools, enabledToolsAreAmbient } = resolveDispatchTools(
          toolsOverride,
          effectiveTools,
          dispatchAgent?.allowedTools
        );
        // Mirrored before the dispatch, settled on the socket's start outcome (useAgentExecution).
        holdMirroredPinsUntilAgentStart(dispatchSessionId, mirrorPins(dispatchSessionId));
        agentExecution.start({
          sessionId: dispatchSessionId,
          // Server requires `questId`; without an authored quest we tag the
          // execution to the session itself so persistence groups iterations
          // under the right notebook.
          questId: dispatchSessionId,
          query: prompt,
          model: dispatchModel,
          organizationId: organizationId ?? undefined,
          // The executor injects this agent's persona and runs as it, so its own
          // tool policy applies (#agent-mode-persona / @-tag-enables-agent).
          // Orchestration @mention, then plain @mention, then the first
          // picker-attached agent; absent only when none of those exist, which
          // triggers the synthetic-profile path on the executor.
          agentId: dispatchAgent?.id,
          enabledTools,
          enabledToolsAreAmbient,
          maxIterations: maxIters,
          // Knowledge / file context. Session-level knowledge is re-read from
          // the session document server-side; we forward the workbench snapshot
          // + per-message attachments here.
          sessionFabFileIds: dispatchSessionFabFileIds.length > 0 ? dispatchSessionFabFileIds : undefined,
          messageFileIds: dispatchMessageFileIds.length > 0 ? dispatchMessageFileIds : undefined,
          messageOnlyFileIds: sentMessageOnlyFileIds.length > 0 ? sentMessageOnlyFileIds : undefined,
          // LLM runtime knobs.
          temperature: temperature ?? undefined,
          // `safeMaxTokens` (`useTokenLimits.ts`) only guards null/undefined,
          // so a persisted `0` / negative `max_tokens` would slip through and
          // fail the WS Zod `z.number().int().positive()` check - which throws
          // on `StartCommandSchema.parse` and silently rejects the whole
          // `agent_execute` dispatch. Forward only when strictly positive so
          // the executor falls back to its built-in default instead.
          maxTokens: safeMaxTokens > 0 ? safeMaxTokens : undefined,
          // Forwarded as-is, including `{enabled: false}`: the backends read it
          // as the off switch for adaptive-by-default models.
          thinking: sentThinking,
          // Image config (#agent-mode-image-gen). Forwarded only when an image
          // model is resolvable so the executor's image_generation / edit_image
          // tools get a model instead of short-circuiting with "Image model
          // selection required" (no picker UI in a headless run). `imageSettings`
          // already folds in the dispatched agent's `preferredImageModel` (see
          // its construction above), and is baked into the persisted config so it
          // survives continuations. Never enters the ReActAgent context/checkpoint
          // (consumed only by buildSubagentToolConfig), so it can't reintroduce
          // the prior `structuredClone` failure.
          imageConfig: imageSettings.model ? imageSettings : undefined,
          // Audio config parity with imageConfig: forward the user's saved audio
          // settings so the executor's audio_generation tool resolves the same
          // provider/voice/format the classic-chat path uses (`audioSettings` is
          // the useAudioGenSettings snapshot taken above). Without it the tool
          // falls back to OpenAI + provider-default voice, ignoring the Audio tab
          // and hard-failing for an ElevenLabs-only user.
          audioConfig: audioSettings,
          // Memento parity with chat_completion. Mirrors the
          // `enableMementos: isMementosEnabled` payload field used by the
          // chat-completion dispatchers above so agent-mode runs evaluate
          // mementos on completion when the user has the feature enabled.
          enableMementos: isMementosEnabled,
          // Lattice parity with chat_completion. Mirrors the
          // `enableLattice: isLatticeEnabled` payload the chat-completion
          // dispatchers above send, so agent-mode runs get the same
          // context-window optimization when the user has the feature on.
          enableLattice: isLatticeEnabled,
          // Artifact parity with chat_completion. Mirrors the
          // `enableArtifacts: isArtifactsEnabled` payload the chat-completion
          // dispatchers above send, so an agent run is only told to emit
          // artifacts when this user's preference actually asks for them.
          enableArtifacts: isArtifactsEnabled,
          // Propagate provenance so persisted IChatHistoryItem carries the
          // tag the AutoRouteBadge reads.
          routingSource,
          // Per-send system context: the executor folds it into the run's system
          // message, and it is kept off the stored execution and Quest.
          ...systemContextField,
          ...(options?.productionCompositionId ? { productionCompositionId: options.productionCompositionId } : {}),
        });
        // A Direct launch's session is not marked yet, so its first send carries the id in the options instead.
        const directedRunCompositionId =
          options?.productionCompositionId ?? (directedSession ? sessionToSend?.productionCompositionId : undefined);
        if (directedRunCompositionId) {
          // Lets the production editor lock while this run edits it (useDirectedProductionRun).
          useAgentExecutionStore.getState().markDirectedSession(dispatchSessionId, directedRunCompositionId);
        }
        const directedCompositionId = options?.productionCompositionId;
        if (directedCompositionId) {
          // Mirrors the marker the server writes on start, so the next turn in this notebook already routes as
          // directed. The executor re-checks Productions access each run (not the composition), so a refused marker
          // only costs the forced route.
          setCurrentSession(prev =>
            prev?.id === dispatchSessionId ? { ...prev, productionCompositionId: directedCompositionId } : prev
          );
          queryClient.setQueryData<ISessionDocument>(['sessions', dispatchSessionId], prev =>
            prev ? { ...prev, productionCompositionId: directedCompositionId } : prev
          );
        }
        setChatInputValue('');
        clearDraft(dispatchSessionId);
        // A first send from a new notebook drafted under the new-notebook key
        // (currentSessionId was null); clear it too so the sent text can't
        // resurface in a later new notebook if the composer remounts mid-resolve.
        clearDraft(NEW_NOTEBOOK_DRAFT_KEY);
        if (chatInputRef.current) chatInputRef.current.value = '';
        setPendingMessageFiles([]);
        setSubmitting(false);
        return undefined;
      } catch (error) {
        // Orchestration dispatch failed before `agent_execute` was sent
        // (most likely `generateNewSession` threw). Roll back optimistic
        // state and surface the failure so the input doesn't stay stuck
        // in a "sending..." state with no user feedback.
        console.error('Orchestration dispatch failed:', error);
        toast.error(error instanceof Error ? error.message : 'Failed to start agent execution');
        if (isNewSession && optimisticTmpId) {
          cleanupOptimistic(optimisticTmpId);
          setSessionLayout({ pendingFirstMessage: null, pendingOptimisticId: null, pendingRealSessionId: null });
          setCurrentSession(null);
          setCurrentSessionId(null);
          navigate({ to: '/new', search: projectId ? { projectId } : {}, replace: true });
          if (retentionMode) useTemporaryChat.getState().restore();
        }
        setWorkBenchAgents([]);
        setSubmitting(false);
        return undefined;
      }
    }

    // Clear input optimistically before the API call returns
    resetLastJsonMessage();
    setChatInputValue('');
    if (currentSessionId) {
      clearDraft(currentSessionId);
    }
    // Also drop the new-notebook draft: a first send starts with a null
    // currentSessionId, so the guarded clear above misses the key the text was
    // saved under, and it would otherwise resurface in a later new notebook.
    clearDraft(NEW_NOTEBOOK_DRAFT_KEY);
    if (chatInputRef.current) {
      chatInputRef.current.value = '';
    }
    setPendingMessageFiles([]);

    // Optimistic generating indicator. Flip `chatCompletion` into an active
    // state synchronously so `shouldShowStopButton` becomes true on the same
    // frame as the click - without it, the user sees no affordance until the
    // WS handler's first event (up to ~13s on a Lambda cold start). The real
    // stream replaces `statusMessage` on its first update; the error path below
    // clears it if no stream ever lands.
    //
    // Skipped for real slash commands (`/roll`, etc.) and chat image
    // sends - those handlers don't emit `streamed_chat_completion` WS events,
    // so the sentinel would never be overwritten on success and the Stop
    // button would stay stuck after the command returned. `handleLLMCommand`
    // is the only path the chat-completion WS subscription drives.
    //
    // Also clear `prev.quest` so `SessionMiddle`'s `streamingMessageData`
    // doesn't briefly re-render a previously completed quest as "streaming"
    // during the cold-start window (the `completed` guard there falls open
    // the moment we flip `completed: false` on a stale `prev.quest`).
    if (!isRealSlashCommand) {
      setChatCompletion(prev => ({
        ...prev,
        quest: undefined,
        completed: false,
        stopped: false,
        statusMessage: OPTIMISTIC_GENERATING_STATUS,
        turnProgress: undefined,
        passedStatus: undefined,
        // The previous turn's acknowledgement must not survive into this one. It is
        // rendered against whichever quest holds the streaming slot, and a stopped
        // quest is never handed off, so a leftover would be drawn under it.
        rapidReply: undefined,
      }));
    }

    // Mirrored before the send so a workbench write racing it carries the pin. A new session is
    // seeded server-side at create, and session.created carries the list.
    const pinnedSessionId = isNewSession ? null : sessionToSend?.id;
    const mirroredPins = mirrorPins(pinnedSessionId);
    let data;
    try {
      data = await handler(sessionToSend);
    } catch (error: unknown) {
      console.error('Error sending message:', error);
      // Error toasts are handled in LLMCommand.tsx / chatImageSend.ts.
      // Do NOT tear down the optimistic session here - `createOptimisticQuest`
      // (llm.ts) has already written a `**Error:** ...` reply into the quests
      // cache for the user to see. Previously the new-session branch removed
      // the synthetic session and navigated back to `/new`, discarding that
      // error from view and leaving the user with only a briefly-flashed toast.
      // The optimistic session document stays in cache so `NotebookPage` keeps
      // rendering; `SessionMiddle` clears the `pendingFirstMessage` overlay once
      // the failed quest lands in `flattenQuests`, so the chat shows prompt +
      // error reply in context.
      // Roll back the optimistic Stop affordance FIRST, only when no real stream
      // event landed - `statusMessage` strict-equals the sentinel iff the WS
      // handler never overwrote it. Leaves a real in-flight stream untouched.
      // Ordering is load-bearing: if either state write below throws, a skipped
      // rollback leaves `completed: false` with the generating sentinel, so
      // `shouldShowStopButton` stays true and the composer renders Stop and
      // swallows Enter for good - dead in a way releasing the mutex cannot fix.
      // A held Stop is dropped first so the placeholder reads as unreplaced again.
      if (pinnedSessionId) rollbackMirroredPins(pinnedSessionId, mirroredPins, setCurrentSession);
      deferredStop.cancel();
      setChatCompletion(rollbackOptimisticGenerating);
      setWorkBenchAgents([]);
      setSubmitting(false);
      return;
    }

    // The message is posted from here on; a later throw (quest adoption, cache migration,
    // cleanup) is cleanup failing, not a refusal, so the outer catch must not report it as one.
    dispatchedRef.current = true;

    setWorkBenchAgents([]);
    setSubmitting(false);

    // If the websocket never delivers this quest's stream, the placeholder would have no
    // quest id for the recovery poll (useStreamingMessageMerge) to reconcile against.
    if (!isRealSlashCommand && data?.quest?.id) {
      const sentQuest = data.quest;
      setChatCompletion(prev => adoptSentQuest(prev, sentQuest));
    }

    // Fallback migration: if session.created websocket was missed (e.g. WS not yet
    // connected in a fresh session), the optimistic ID is still set. Use the API
    // response to perform the same cache migration that session.created would have.
    if (isNewSession && optimisticTmpId && data?.session?.id) {
      const { pendingOptimisticId, pendingRealSessionId } = useSessionLayout.getState();
      // A recorded real id means session.created is already migrating and navigating; a second
      // copy from the tmp entry it keeps until then would overwrite frames written since.
      if (pendingOptimisticId && pendingOptimisticId !== data.session.id && pendingRealSessionId !== data.session.id) {
        const realId = data.session.id;
        const tmpId = optimisticTmpId;
        migrateQuests(tmpId, realId, { keepTmp: true });
        migrateSession(tmpId, realId, data.session);
        setCurrentSessionId(realId);
        setCurrentSession(data.session);
        // pendingRealSessionId keeps this session's frames flowing until the navigation commits.
        setSessionLayout({ pendingFirstMessage: null, pendingOptimisticId: null, pendingRealSessionId: realId });
        void navigate({ to: '/notebooks/$id', params: { id: realId }, replace: true }).then(() =>
          cleanupOptimistic(tmpId)
        );
      }
    }

    if (data?.session.id) {
      recordSessionActivity(data.session.id);
    }

    clearFiles();

    if (shouldBlurComposerAfterSend()) {
      setTimeout(() => {
        lexicalInputRef.current?.blur();
      }, 100);
    }
  };

  // Latest-ref so the exported `handleSendClick` below can be permanently
  // stable. The body closes over most of this hook's state, so a `useCallback`
  // with real dependencies would change identity every render anyway (and a
  // truncated dep array would send stale state). Same pattern as
  // `useProgrammaticSubmit`.
  const runSendClickRef = useRef(runSendClick);
  // eslint-disable-next-line react-hooks/refs
  runSendClickRef.current = runSendClick;

  /**
   * The composer's send entry point. Stable across renders: consumers hand it to
   * lexical plugins and zustand registrations that key on the identity, so an
   * unstable one re-registers a command per keystroke.
   *
   * `withSubmitMutex` guarantees the submit mutex is released if the body throws,
   * which is what stops a single failure from latching the composer dead. An
   * unexpected throw is surfaced and consumed here rather than rethrown: every
   * caller drops the rejection, so rethrowing only bought an unhandled rejection
   * with no error visible to the user.
   */
  const handleSendClick = useCallback(
    async (newPrompt?: string, options?: SendClickOptions): Promise<IChatHistoryItemDocument | undefined> => {
      try {
        return await withSubmitMutex(submittingRef, setSubmittingState, () =>
          runSendClickRef.current(newPrompt, options)
        );
      } catch (error) {
        // Reached only on an unexpected throw: `runSendClick` already handles
        // send failures itself (LLMCommand toasts, optimistic rollback).
        console.error('Unexpected error sending message:', error);
        toast.error("Couldn't send your message - please try again.");
        // A throw after dispatch (`dispatchedRef`) is cleanup failing on an already-sent
        // message, not a refusal - calling onRefused here would tell the caller (e.g. a
        // reply-choice button) its pick was lost when it wasn't.
        if (!dispatchedRef.current) options?.onRefused?.();
        return undefined;
      }
    },
    []
  );

  // Auto-submit quest goal when websocket is ready (from /quests New Quest modal)
  useEffect(() => {
    if (pendingAutoSubmitGoal && readyState === ReadyState.OPEN && !submitting) {
      const goal = pendingAutoSubmitGoal;
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setPendingAutoSubmitGoal(null);
      setTimeout(() => {
        handleSendClick(goal);
      }, 150);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingAutoSubmitGoal, readyState, submitting]);

  // Programmatic submit + briefcase launch handling, extracted to a dedicated
  // hook. Owns the /opti null-session guard, nonce dedup, and timer cleanup.
  useProgrammaticSubmit({
    handleSendClick,
    readyState,
    submitting,
    currentSession,
    isNewChat: location.pathname === '/new',
  });

  return { submitting, stoppingMessage, pendingAutoSubmitGoal, handleSendClick, handleStopMessage };
}
