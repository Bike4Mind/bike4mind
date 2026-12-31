import React, { forwardRef, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { registerSendPrompt, type SendPromptOptions } from '@client/app/hooks/useChatActions';

import { Box } from '@mui/joy';
import Grid from '@mui/joy/Grid';
import Stack from '@mui/joy/Stack';

import { useLLM } from '@client/app/contexts/LLMContext';
import { ReadyState, useWebsocket } from '@client/app/contexts/WebsocketContext';
import { useUser } from '@client/app/contexts/UserContext';
import { isChatCompletionActiveFor } from '@client/app/hooks/chatCompletionState';
import { useSessions, useSystemPromptFiles, useWorkBenchFiles } from '@client/app/contexts/SessionsContext';
import { useEffectiveCredits } from '@client/app/hooks/useEffectiveCredits';
import { useNotebookContextFiles } from '@client/app/hooks/useNotebookContextFiles';
import type { AttachScopeMode } from '@bike4mind/common';
import { useEmbeddingMismatchStatus } from '@client/app/hooks/useEmbeddingMismatchStatus';

import HighlanderFocus from '@client/app/components/HighlanderFocus';
import VoiceDebugDrawer from '@client/app/components/Session/VoiceSessionModal/VoiceDebugDrawer';
import { SessionBottomModals } from './SessionBottomModals';
import { SessionFilePond } from './SessionFilePond';
import { cancelComposerUpload, deleteComposerFile } from './uploadComposerFile';
import { SessionToolbar } from './SessionToolbar';
import { useAdvancedAISettings } from '@client/app/components/Session/AdvancedAISettings';
import { MessageFileThumbnails } from '@client/app/components/Session/MessageFileThumbnails';
import ContextUsageChip from './ContextUsageChip';
import { useComposerNotesHeight } from '@client/app/stores/useComposerNotesHeight';
import { useNotebookFilepond } from '@client/app/components/Session/NotebookFilepondProvider';
import { setKnowledgeViewer } from '@client/app/components/Knowledge/KnowledgeViewer';
import { useGetAgents, useGetSessionAgents } from '@client/app/hooks/data/agents';
import { fabFileKeys } from '@client/app/hooks/data/fabFileKeys';
import { useGetSessionQuests } from '@client/app/hooks/data/sessions';
import { useGetSettingsValue } from '@client/app/hooks/data/settings';
import { useChatInput, NEW_NOTEBOOK_DRAFT_KEY } from '@client/app/hooks/useChatInput';
import { useShallow } from 'zustand/react/shallow';
import { useIsMobile } from '@client/app/hooks/useIsMobile';
import { useIsPWA } from '@client/app/hooks/useIsPWA';
import { useMessageFiles } from '@client/app/hooks/useMessageFiles';
import useSessionLayout, {
  setSessionLayout,
  setPendingMessageFiles,
  recordModerationStatus,
  hasBlockingPendingFiles,
} from '@client/app/hooks/useSessionLayout';
import { useNotebookLayout } from '@client/app/components/layouts/Notebook';
import { useChatCompletionContext } from '@client/app/contexts/ChatCompletionContext';
import { useAutoFocus } from '@client/app/hooks/useAutoFocus';
import { useChatPaste } from '@client/app/hooks/useChatPaste';
import { useTokenLimits } from '@client/app/hooks/useTokenLimits';
import { useSessionContextUsage } from '@client/app/hooks/useSessionContextUsage';
import { useAttachmentFitWarning } from '@client/app/hooks/useAttachmentFitWarning';
import { MemberCreditBudgetNote } from '../MemberCreditBudgetNote';
import { buildSortedKnowledgeItems } from '@client/app/utils/knowledgeViewerSorting';
import { getFabFilesFromServerByIds } from '@client/app/utils/filesAPICalls';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import { LexicalChatInput, LexicalChatInputRef } from '../LexicalChatInput';
import { useModelInfo } from '../../../hooks/data/useModelInfo';
import { useAccessibleModels } from '../../../hooks/useAccessibleModels';
import { dismissCreditNudge, isCreditNudgeDismissed } from '../creditNudgeDismissal';
import { noModelsPlaceholder, NoModelsPlaceholder, LowCreditsWarning } from '../SessionWarnings';
import { ZeroCreditWarning } from '../ZeroCreditWarning';
import { useLowCreditsThreshold } from '@client/app/hooks/data/teamPlanSettings';
import { getComposerCreditUi } from './composerCreditUi';
import { ModelSwitchCostNotice } from './ModelSwitchCostNotice';
import { usePromptCacheComposer } from './usePromptCacheComposer';
import PromptCacheTtlChip from './PromptCacheTtlChip';
import PromptCacheExpiryHint from './PromptCacheExpiryHint';
import { useFileBrowser } from '@client/app/components/Files/Browser';
import { useMcpServerSync } from './useMcpServerSync';
import { composerDraftSessionId, useMessageDraft } from './useMessageDraft';
import { useSessionFiles } from './useSessionFiles';
import { useSendMessage } from './useSendMessage';
import {
  createBlockedSendToastGate,
  getBlockedSendToastLabel,
  getSendBlockedReason,
  type SendBlockedReason,
} from './sendBlockedReason';
import { useOthersRunningTurn } from './othersRunningTurn';
import { sendPromptViaComposer } from './sendPromptViaComposer';
import {
  getInCallPlaceholder,
  sendComposerTextIntoCall,
} from '@client/app/components/Session/RealtimeVoice/composerCall';
import { CALL_DOCK_ATTR, getComposerCallKind } from '@client/app/components/Session/RealtimeVoice/callBarState';
import { useRealtimeVoiceStore } from '@client/app/components/Session/RealtimeVoice/useRealtimeVoice';
import { RealtimeVoiceHorizon } from '@client/app/components/Session/RealtimeVoice/RealtimeVoiceHorizon';
import { useModerationScanFallback } from './useModerationScanFallback';
import { useRollDice } from './useRollDice';
import { useModalState } from './useModalState';
import { useVoiceState } from './useVoiceState';
import ComposerStatusLine from './ComposerStatusLine';
import NotebookFilesChip from './NotebookFilesChip';
import CreditBalanceChip from '@client/app/components/Session/CreditButton';
import ResearchModeIndicator from '@client/app/components/Session/AISettings/ResearchModeIndicator';
import DeepResearchIndicator from '@client/app/components/Session/AISettings/DeepResearchIndicator';
import { pickerAttachedAgents } from './resolveDispatchAgent';
import { SlashCommandSuggestions } from '@client/app/components/common/CommandSuggestions';
import { useContentTransformDetector } from '@client/app/hooks/useContentTransformDetector';
import { AffordableModelOffer } from '../AffordableModelOffer';
import { useAffordableModelOffer } from '../useAffordableModelOffer';
import { useContinuesWithoutCredits } from '@client/app/hooks/useContinuesWithoutCredits';
import { DailyLimitHeadsUp } from '../DailyLimitHeadsUp';
import { DailyLimitSwitchNotice } from '../DailyLimitSwitchNotice';
import { UpgradeReturnNote } from '../UpgradeReturnNote';
import { isModelLocked, isOwnCreditGateWaived, useAdminAssistantPlatformPays } from '../AISettings/modelLock';
import { estimateNextInputTokens } from '@client/app/utils/creditEstimate';
import { FirstRunEvents } from '@bike4mind/common';
import { useLogEvent } from '@client/app/hooks/data/analytics';
import { useTutorialPicker } from '@client/app/components/tutorial/core/tutorialPickerStore';

type Props = {
  /**
   * Whether to enable file attachments in the chat input
   * @default true
   */
  enableFileAttachments?: boolean;
  /** The session the host shows (SessionContainer's currentSessionId); see composerDraftSessionId. */
  openingSessionId?: string;
  /** Size the composer to its parent instead of the screen on phones; for hosts narrower than the viewport. */
  fillParent?: boolean;
};

const SessionBottom = forwardRef<HTMLDivElement, Props>((props, ref) => {
  const { enableFileAttachments = true, openingSessionId, fillParent = false } = props;
  const { t } = useTranslation();
  const { mutate: logEvent } = useLogEvent();
  const { currentSession, currentSessionId, workBenchAgents } = useSessions();
  const draftSessionId = composerDraftSessionId(currentSessionId, openingSessionId);
  const isSessionOpening = draftSessionId !== currentSessionId;
  // While a new session is being confirmed by the server (optimistic pre-navigation),
  // pass null to all hooks that make real API calls so they don't fire against the
  // fake client-generated tmpId that doesn't exist in the database yet.
  const pendingFirstMessage = useSessionLayout(s => s.pendingFirstMessage);
  const effectiveSessionId = pendingFirstMessage ? null : currentSessionId;

  const workBenchFiles = useWorkBenchFiles(currentSessionId || undefined);
  const { addToNotebookContext, addFilesToNotebookContext, removeFromNotebookContext } = useNotebookContextFiles();
  const { systemFiles } = useSystemPromptFiles();
  const hasEmbeddingMismatches = useEmbeddingMismatchStatus(currentSessionId);

  // Use custom hook to fetch message files (files attached to individual messages)
  const messageFiles = useMessageFiles(effectiveSessionId);

  // Includes messageFiles: a notebook whose only files are message-scoped would
  // otherwise render no Files button and no panel - which is exactly the case the
  // promote action in that panel exists to rescue.
  const totalFilesCount = workBenchFiles.length + systemFiles.length + messageFiles.length;
  const queryClient = useQueryClient();
  // Gating (exhausted/low-credit warnings) reads the live balance, not the
  // frozen display value - a genuine mid-turn exhaustion must still surface.
  const effectiveCredits = useEffectiveCredits({ live: true });

  const { chatCompletion, setChatCompletion } = useChatCompletionContext();

  const { readyState, hasEverOpened: hasSocketEverOpened, subscribeToAction } = useWebsocket();

  const chatInputRef = useRef<HTMLTextAreaElement>(null);
  const lexicalInputRef = useRef<LexicalChatInputRef>(null);
  const [, setAgentBenchCollapsed] = useState<boolean>(false);
  const [filesDropdownOpen, setFilesDropdownOpen] = useState<boolean>(false);

  const [chatInputValue, setChatInputValue, setDraft, getDraft, clearDraft, focusRequestId] = useChatInput(
    useShallow(s => [s.chatInputValue, s.setChatInputValue, s.setDraft, s.getDraft, s.clearDraft, s.focusRequestId])
  );
  const [rephraseGlow, setRephraseGlow] = useState(false);
  const [showSlashSuggestions, setShowSlashSuggestions] = useState(false);
  const currentUserId = useUser(state => state.currentUser?.id);
  // Keyed by user so a dismissal never applies to whoever signs in next on this browser.
  const [lowCreditsDismissedFor, setLowCreditsDismissedFor] = useState<string | null>(null);
  const lowCreditsWarningDismissed =
    !!currentUserId && (lowCreditsDismissedFor === currentUserId || isCreditNudgeDismissed(currentUserId));

  // Modal state: triggered modal, format dialog
  const {
    triggeredModal,
    triggeredModalOpen,
    setTriggeredModalOpen,
    formatDialogOpen,
    setFormatDialogOpen,
    pasteContentForFormat,
    pasteSmartFileName,
  } = useModalState();

  // Voice state: spoken words, voice session, debug drawer, credits, voice engine
  const {
    spokenWords,
    setSpokenWords,
    isVoiceSessionEnabled,
    debugDrawerOpen,
    setDebugDrawerOpen,
    creditsExhaustedByVoice,
    voiceEngine,
  } = useVoiceState({ currentSessionId });

  // Content Publishing Studio - Content Transform Detector
  const { transformedContent, shouldShowPreview, clearPreview } = useContentTransformDetector(currentSessionId);

  // LLM state needed for rendering (send logic reads its own slice internally)
  const model = useLLM(s => s.model);
  const max_tokens = useLLM(s => s.max_tokens);
  const thinking = useLLM(s => s.thinking);
  const researchModeEnabled = useLLM(s => s.researchMode.enabled);
  const agentModeEnabled = useLLM(s => s.agentMode.enabled);
  const sessionFilesOpen = useAdvancedAISettings(state => state.sessionFilesOpen);
  const setSessionFilesOpen = useAdvancedAISettings(state => state.setSessionFilesOpen);
  const [stream, setStream] = useState<boolean>(true);
  const { data: modelInfo } = useModelInfo();
  const {
    accessibleModels,
    accessibleTextModels,
    isLoading: isModelsLoading,
    isModelsError,
    refetchModels,
  } = useAccessibleModels();
  const hasModels = !!accessibleModels && accessibleModels.length > 0;
  // No model to send with: the placeholder says so instead of inviting a message.
  const noModels = !isModelsLoading && !hasModels;

  // Keeps enabledMcpServers in sync with the database (init + stale-server cleanup)
  useMcpServerSync();

  const { isOverContextWindow } = useTokenLimits({
    model,
    modelInfo,
    max_tokens,
    chatInputLength: chatInputValue.length,
  });

  // Effective (assembled) context usage from the last completed turn - the real
  // number the user is paying for, vs. isOverContextWindow which only measures
  // the current input box against the budget.
  const contextUsage = useSessionContextUsage(currentSessionId);
  const modelName = useMemo(() => modelInfo?.find(m => m.id === model)?.name ?? model, [modelInfo, model]);
  const attachmentFit = useAttachmentFitWarning(
    model,
    // Notebook-context files ride EVERY turn on this session, so they spend the budget too.
    useMemo(() => workBenchFiles.map(f => String(f.id)).filter(Boolean), [workBenchFiles])
  );

  const pond = useNotebookFilepond();
  // Number(...) first so a stored '0' string (truthy) still falls through to the default -
  // `|| 30` alone only catches the empty-string case. Fallback matches the server default of
  // 30MB (`MaxFileSize`'s schema default), not the old unrelated 100MB.
  const maxFileSize = Number(useGetSettingsValue('MaxFileSize')) || 30;
  const adminAssistantPlatformPays = useAdminAssistantPlatformPays();
  // A platform-paid admin assistant turn never spends this user's credits.
  const enforceCredits =
    !!useGetSettingsValue('enforceCredits') && !isOwnCreditGateWaived(currentSession, adminAssistantPlatformPays);
  const affordableOffer = useAffordableModelOffer({
    enforceCredits: enforceCredits,
    modelsLoaded: !!modelInfo,
    selectedModelId: model,
    sessionId: currentSessionId,
  });

  // Out of credits replaces the message box outright (see CreditsWarning); the low-credits
  // notice sits above it without blocking typing.
  const lowCreditsThreshold = useLowCreditsThreshold();
  const tutorialWalk = useTutorialPicker(s => s.walkOnScreen);
  const continuesWithoutCredits = useContinuesWithoutCredits();
  const creditUi = getComposerCreditUi({
    enforceCredits,
    effectiveCredits,
    exhaustedByVoice: creditsExhaustedByVoice,
    hasModels,
    lowWarningDismissed: lowCreditsWarningDismissed,
    lowThreshold: lowCreditsThreshold,
    tutorialWalk,
    continuesWithoutCredits,
  });

  // FilePond expects the max file size as an MB string, e.g. '100MB'
  const maxFileSizeForFilePond = `${maxFileSize}MB`;
  const { files, setFiles, clearFiles } = useSessionFiles(currentSessionId);
  const isMobile = useIsMobile();
  const isPWA = useIsPWA();
  const composerCallKind = useRealtimeVoiceStore(s => getComposerCallKind(s, isMobile));
  const inCallPlaceholder = getInCallPlaceholder(composerCallKind);

  // Toggle state for file upload mode (false = message files, true = session files)
  const [attachScopeMode, setAttachScopeMode] = useState<AttachScopeMode>('auto');

  // Track message-specific files pending send - now stored in session layout store
  const pendingMessageFilesRaw = useSessionLayout(s => s.pendingMessageFiles);
  const pendingMessageFiles = useMemo(() => pendingMessageFilesRaw || [], [pendingMessageFilesRaw]);
  const recentArtifacts = useSessionLayout(s => s.recentArtifacts);

  // Memoize sorted knowledge items for consistent ordering
  const sortedKnowledgeItems = useMemo(
    () => buildSortedKnowledgeItems(workBenchFiles, systemFiles, messageFiles, pendingMessageFiles, recentArtifacts),
    [workBenchFiles, systemFiles, messageFiles, pendingMessageFiles, recentArtifacts]
  );

  const isCompactLayout = useSessionLayout(s => s.layout === 'vertical' || s.layout === 'pip');
  // Docked panels (dockRight/dockBottom) own their bottom edge; the outer pb
  // would just add dead space under the input.
  const isDockedLayout = useSessionLayout(s => s.layout === 'dockRight' || s.layout === 'dockBottom');
  // The floating chat window frames the input itself, so like docked it drops the
  // outer spacing and rounded card look; unlike docked it keeps a top separator.
  const isFloatingLayout = useSessionLayout(s => s.layout === 'floatingChat');
  // The Data Lake chat is embedded edge-to-edge in the Explorer (#836), so it drops
  // the outer bottom gutter like the docked/floating layouts do.
  const isDataLakeSurface = currentSession?.surface === 'datalake';

  // Expand the prompt bar when both side panels are closed so the extra
  // horizontal space is used instead of leaving wide empty gutters.
  // 'vertical' is the only layout where the KV occupies horizontal space beside
  // the chat; all others (hide, horizontal, pip, noAI, floatingChat) leave the
  // full chat-pane width available, so none of them count as the right panel being open.
  const isKnowledgeViewerBesideChat = useSessionLayout(s => s.layout === 'vertical');
  const isSideNavOpen = useNotebookLayout(s => s.openSideNav);
  const bothPanelsClosed = !isKnowledgeViewerBesideChat && !isSideNavOpen;
  const promptBarMaxWidth = isDockedLayout || isFloatingLayout ? 'none' : bothPanelsClosed ? '1200px' : '950px';

  // Another session's in-flight quest must not put Stop on this composer.
  const shouldShowStopButton = useMemo(
    () => isChatCompletionActiveFor(chatCompletion, currentSessionId),
    [chatCompletion, currentSessionId]
  );
  const promptCache = usePromptCacheComposer({
    selectedModel: useMemo(() => modelInfo?.find(m => m.id === model), [modelInfo, model]),
    contextUsage,
    isGenerating: shouldShowStopButton,
  });

  // Check if there are active file uploads or images still pending a content-moderation
  // scan - the Send button must stay disabled until the scan clears, otherwise
  // a still-scanning (or already-blocked) image can ship silently with the message.
  const hasActiveUploads = useMemo(() => {
    return hasBlockingPendingFiles(pendingMessageFiles);
  }, [pendingMessageFiles]);

  const { data: sessionAgents = [] } = useGetSessionAgents(effectiveSessionId);
  // Deliberately not defaulted to []: a literal default mints a fresh array on
  // every render until the query resolves, defeating the memo below during
  // exactly the window that matters (first typing on a cold page).
  const { data: availableAgents } = useGetAgents();

  // Get chat history for the current session
  const { data: questsData } = useGetSessionQuests(effectiveSessionId);
  const chatHistory = useMemo(() => (questsData?.pages || []).map(page => page.data).flat(), [questsData?.pages]);
  const othersTurnBy = useOthersRunningTurn(chatHistory, currentUserId);

  // Combine session agents and workBench agents for display
  const displayAgents = pickerAttachedAgents(currentSessionId, sessionAgents, workBenchAgents);

  // The credit notes price one answer on the selected model; research, agent mode and agents run others.
  const singleModelTurn = !researchModeEnabled && !agentModeEnabled && displayAgents.length === 0;
  const nextInputTokens = estimateNextInputTokens(
    contextUsage?.actualInputTokens,
    chatInputValue,
    model,
    contextUsage?.inputModelId
  );

  // Prepare data for LexicalChatInput. Memoised because the identity becomes the
  // mention plugin's `items`, where a new array per render drives an un-bailable
  // update storm - see the note at `mentionItems` in LexicalChatInput.tsx.
  const lexicalAgents = useMemo(
    () =>
      (availableAgents ?? []).map(agent => ({
        id: agent.id,
        name: agent.name,
        triggerWords: agent.triggerWords,
      })),
    [availableAgents]
  );

  // Both handlers are memoised: LexicalChatInput hands them to OnChangePlugin and
  // SubmitOnEnterPlugin, which key their lexical registrations on the identity, so
  // inline arrows re-register an editor listener and a command on every render.
  const handleInputChange = useCallback(
    (newValue: string) => {
      setChatInputValue(newValue);

      // Save draft as user types. A new notebook has no id yet, so
      // draft under the stable new-notebook key - it survives a
      // full-page reload and is restored by useMessageDraft.
      setDraft(draftSessionId ?? NEW_NOTEBOOK_DRAFT_KEY, newValue);

      const shouldShowSlashSuggestions =
        typeof newValue === 'string' && newValue.startsWith('/') && !newValue.includes(' '); // Hide when user has completed the command and added a space

      setShowSlashSuggestions(shouldShowSlashSuggestions);
    },
    [setChatInputValue, setDraft, draftSessionId]
  );

  const { rollRandomDice } = useRollDice();

  const { submitting, stoppingMessage, pendingAutoSubmitGoal, handleSendClick, handleStopMessage } = useSendMessage({
    lexicalInputRef,
    chatInputRef,
    clearFiles,
    stream,
    chatCompletion,
    setChatCompletion,
    onAgentsAttached: () => setAgentBenchCollapsed(false),
  });

  const sendBlockedReason = getSendBlockedReason({
    isGenerating: shouldShowStopButton,
    isOthersTurnRunning: othersTurnBy !== null,
    submitting,
    isSessionOpening,
    // Until LLMProvider resolves the default there is no model to send with; hold the send rather
    // than let it run on whatever the store held before the account's own default arrived.
    isModelsLoading: isModelsLoading || (hasModels && !model),
    isModelsError,
    hasModels,
    isSocketOpen: readyState === ReadyState.OPEN,
    hasSocketEverOpened,
    hasActiveUploads,
  });

  const [shouldToastBlockedSend] = useState(() => createBlockedSendToastGate());
  const [shouldToastBlockedClick] = useState(() => createBlockedSendToastGate({ toastEveryReason: true }));
  // Separate from the toast gates so every reason is logged (incl. 'generating'), once per reason per window.
  const [shouldLogBlockedSend] = useState(() => createBlockedSendToastGate({ toastEveryReason: true }));
  const logBlockedSend = useCallback(
    (reason: SendBlockedReason) => {
      if (shouldLogBlockedSend(reason)) logEvent({ type: FirstRunEvents.SEND_BLOCKED, metadata: { reason } });
    },
    [shouldLogBlockedSend, logEvent]
  );
  const handleVoiceSendBlocked = useCallback(
    (reason: SendBlockedReason) => {
      logBlockedSend(reason);
      if (shouldToastBlockedClick(reason)) toast.info(getBlockedSendToastLabel(reason, t));
    },
    [shouldToastBlockedClick, logBlockedSend, t]
  );
  const handleEditorSubmit = useCallback(async () => {
    // Same gate as the Send button: Enter must not send what the button would refuse. The
    // tooltip explaining why is out of sight while typing, so say it here too.
    await sendPromptViaComposer({
      sendBlockedReason,
      shouldToastBlockedSend,
      toastInfo: toast.info,
      t,
      handleSendClick,
      onBlocked: logBlockedSend,
      sendIntoCall: () =>
        sendComposerTextIntoCall(useChatInput.getState().chatInputValue, () => setChatInputValue(''), currentSessionId),
    });
  }, [
    sendBlockedReason,
    shouldToastBlockedSend,
    t,
    handleSendClick,
    logBlockedSend,
    setChatInputValue,
    currentSessionId,
  ]);

  // Expose handleSendClick for programmatic use (e.g., InteractiveChessBoard, reply-choice
  // buttons); resolves false when the send was refused before dispatch so a caller can undo
  // its own optimistic state. The blocked-send gate only applies when a caller opts in via
  // `respectBlockedState` (ReplyChoiceButtons) - other programmatic callers like chess must
  // keep sending exactly as they did before that gate existed. A refused click toasts every
  // reason, 'generating' included: the card can sit far from the Stop button that explains it.
  const sendPromptCallback = useCallback(
    (prompt: string, options?: SendPromptOptions) =>
      sendPromptViaComposer({
        prompt,
        sendBlockedReason: options?.respectBlockedState ? sendBlockedReason : null,
        shouldToastBlockedSend: shouldToastBlockedClick,
        toastInfo: toast.info,
        t,
        handleSendClick,
        onBlocked: logBlockedSend,
      }),
    [sendBlockedReason, shouldToastBlockedClick, t, handleSendClick, logBlockedSend]
  );
  useEffect(() => {
    registerSendPrompt(sendPromptCallback);
    return () => registerSendPrompt(null);
  }, [sendPromptCallback]);

  const toggleFileUpload = () => {
    if (pond.current) {
      pond.current.browse();
    }
  };

  // Auto-focus the chat input on mount, and again whenever an external prefill (via
  // useChatInput.requestFocus()) asks for focus without a session change. SessionBottom
  // itself is never remounted on a session switch, so a session-change refocus is not
  // this hook's doing -- if one is observed, it comes from elsewhere.
  useAutoFocus(lexicalInputRef as any, { enabled: true, focusTrigger: focusRequestId });

  // Persists draft per session and restores it on session switch
  useMessageDraft(currentSessionId, setChatInputValue, setDraft, getDraft, clearDraft, openingSessionId);

  const canAttachFiles = enableFileAttachments;

  const handlePaste = useChatPaste({
    attachScopeMode,
    currentSession,
    currentSessionId,
    addToNotebookContext,
    chatHistory,
    chatInputValue,
    setChatInputValue,
    queryClient,
    lexicalInputRef,
  });

  // Watch for changes to sessionAgents to show the AgentBench when agents are added/removed
  useEffect(() => {
    if (displayAgents.length > 0) {
      setAgentBenchCollapsed(false); // Show the AgentBench whenever agents are added/removed
    }
  }, [displayAgents]); // Watch both sessionAgents and workBenchAgents

  // Refresh files data when dropdown opens
  useEffect(() => {
    const invalidateQueries = async () => {
      // Invalidate system prompt files
      await queryClient.invalidateQueries({
        queryKey: ['system-prompt-files'],
        exact: false,
      });

      // Also invalidate fab files if needed
      await queryClient.invalidateQueries({
        queryKey: fabFileKeys.all,
        exact: false,
      });
    };

    if (filesDropdownOpen) {
      invalidateQueries();
    }
  }, [filesDropdownOpen, currentSessionId, queryClient]);

  // Subscribe to the async upload content-moderation scan result and patch the
  // matching composer thumbnail in place via recordModerationStatus: 'blocked' flips it to
  // 'blocked' (GetFileIcon renders the blocked placeholder). On 'clean' the held fabFile
  // still only has a PUT-signed presignedUrl (fileUrl was nulled by the serve-gate while
  // scanning), so we re-fetch the fabFile here to get a fresh GET-signed fileUrl (now
  // regenerated server-side since moderationStatus passes isImageServeable) and merge it in
  // before flipping the item to 'complete' - otherwise GetFileIcon has nothing valid to
  // render. recordModerationStatus buffers the event by fabFileId when the composer hasn't
  // swapped in the real FabFile id yet (upload still resolving) - see SessionFilePond's
  // consumeBufferedModerationStatus reconciliation on that swap - so a ws event that beats
  // the id-swap doesn't strand the item on the 'scanning' placeholder forever.
  // Shared by the websocket event and the polling fallback (useModerationScanFallback),
  // which can both report the same scan, so an already-applied clean result is skipped.
  const applyModerationResult = useCallback(
    (
      fabFileId: string,
      moderationStatus: 'pending' | 'clean' | 'blocked',
      fileUrl?: string,
      fileUrlExpireAt?: Date | string
    ) => {
      if (moderationStatus !== 'clean') {
        recordModerationStatus(fabFileId, moderationStatus);
        return;
      }
      const existing = useSessionLayout.getState().pendingMessageFiles.find(item => item.fabFile.id === fabFileId);
      if (existing?.status === 'complete') return;
      recordModerationStatus(fabFileId, 'clean', fileUrl, fileUrlExpireAt);

      // An image the user explicitly scoped to the notebook is held back at upload
      // time and promoted only here, once the scan clears. A knowledgeIds entry
      // survives into clones, exports and (when propagation is on) projects, so a
      // blocked image must never acquire one. Read from the store rather than a
      // closure: this effect is subscribed once and would capture a stale list.
      const promoted = useSessionLayout.getState().pendingMessageFiles.find(item => item.fabFile.id === fabFileId);
      if (promoted?.scope === 'notebook') {
        void addToNotebookContext(promoted.uploadSessionId, promoted.fabFile, { propagateToProjects: false }).catch(
          () => {
            // Already rolled back and surfaced by the hook.
          }
        );
      }
    },
    [addToNotebookContext]
  );

  useEffect(() => {
    const unsubscribe = subscribeToAction('image_moderation_status', async msg => {
      if (msg.action !== 'image_moderation_status') return;

      if (msg.moderationStatus === 'clean') {
        let fileUrl: string | undefined;
        let fileUrlExpireAt: Date | string | undefined;
        try {
          const [fresh] = await getFabFilesFromServerByIds([msg.fabFileId]);
          fileUrl = fresh?.fileUrl ?? undefined;
          fileUrlExpireAt = fresh?.fileUrlExpireAt ?? undefined;
        } catch {
          // Fall through - the reducer still flips status to 'complete'; a page refresh
          // (File Manager / message stream) self-heals by refetching a valid fileUrl.
        }
        applyModerationResult(msg.fabFileId, 'clean', fileUrl, fileUrlExpireAt);
      } else {
        applyModerationResult(msg.fabFileId, msg.moderationStatus);
      }
    });

    return () => {
      unsubscribe();
    };
  }, [subscribeToAction, applyModerationResult]);

  // The websocket event above is the only other thing that clears 'scanning'; if it is
  // lost, poll the server, and give up to an error state rather than hang the composer.
  useModerationScanFallback(pendingMessageFiles, applyModerationResult);

  const { setOpen: setFileBrowserOpen } = useFileBrowser();

  const notesRef = useRef<HTMLDivElement>(null);
  const setNotesHeight = useComposerNotesHeight(s => s.setHeight);
  useEffect(() => {
    const el = notesRef.current;
    if (!el) return;
    // Height plus the 8px gap to the status line below, once anything shows.
    const report = () => setNotesHeight(el.offsetHeight > 0 ? el.offsetHeight + 8 : 0);
    report();
    const observer = new ResizeObserver(report);
    observer.observe(el);
    return () => {
      observer.disconnect();
      setNotesHeight(0);
    };
  }, [setNotesHeight]);

  // The status line and the account notes above the box are its siblings, so they are sized to match.
  const aboveBoxSx = {
    width: '100%',
    maxWidth: promptBarMaxWidth,
    marginLeft: isCompactLayout ? '0px' : 'auto',
    marginRight: isCompactLayout ? '0px' : 'auto',
  };

  return (
    <>
      <Box
        ref={ref}
        className="session-bottom"
        data-testid="session-bottom"
        sx={{
          pb: isCompactLayout || isMobile || isDockedLayout || isFloatingLayout || isDataLakeSurface ? '0' : '8px',
          // The status line above the box (its own padding) replaces the top padding.
          paddingTop: 0,
          position: 'relative',
          // On phones a realtime call's dock (RealtimeVoiceDock) stands in the composer's place. The
          // composer keeps its box, so the chat above does not move as it leaves and returns.
          ...(isMobile && {
            transition:
              'opacity 360ms ease 120ms, transform 560ms cubic-bezier(.32, .72, 0, 1) 120ms, filter 360ms ease 120ms, visibility 0s',
            [`html[${CALL_DOCK_ATTR}] &`]: {
              opacity: 0,
              visibility: 'hidden',
              transform: 'translate3d(0, 16px, 0) scale(.97)',
              filter: 'blur(6px)',
              pointerEvents: 'none',
              transition:
                'opacity 240ms ease, transform 320ms cubic-bezier(.4, 0, .2, 1), filter 240ms ease, visibility 0s linear 320ms',
            },
            '@media (prefers-reduced-motion: reduce)': { transform: 'none !important', filter: 'none !important' },
          }),
        }}
        display={'flex'}
        flexDirection={'column'}
        justifyContent={'center'}
      >
        <HighlanderFocus targetId="chatInput" />
        {/* Account notes stack above the status line, so the line and the box never move when one
          appears. Their height is reported for SessionMiddle's scroll-to-bottom button. */}
        <Box
          ref={notesRef}
          data-testid="session-composer-notes"
          sx={[aboveBoxSx, { display: 'flex', flexDirection: 'column', gap: '8px', '&:not(:empty)': { mb: '8px' } }]}
        >
          <UpgradeReturnNote
            sessionId={currentSessionId}
            sessionReady={
              !isSessionOpening &&
              !pendingFirstMessage &&
              (!currentSessionId || currentSession?.id === currentSessionId)
            }
            selectedModelId={model}
            accessibleModels={accessibleTextModels}
            models={modelInfo}
            history={chatHistory}
            canSwitchModel={!isModelLocked(currentSession, adminAssistantPlatformPays)}
            canSend={
              singleModelTurn &&
              pendingMessageFiles.length === 0 &&
              !creditUi.replaceComposer &&
              !shouldShowStopButton &&
              !composerCallKind
            }
          />
          {affordableOffer.show && !isModelLocked(currentSession, adminAssistantPlatformPays) && (
            <AffordableModelOffer
              enabled={singleModelTurn}
              models={modelInfo ?? []}
              accessibleModelIds={accessibleModels.map(candidate => candidate.id)}
              selectedModelId={model}
              credits={effectiveCredits}
              inputTokens={nextInputTokens}
              selectedMaxTokens={max_tokens}
              thinking={thinking}
              onSelect={affordableOffer.onSelect}
              onDismiss={affordableOffer.onDismiss}
            />
          )}
          {!creditUi.replaceComposer && !isModelLocked(currentSession, adminAssistantPlatformPays) && (
            <DailyLimitSwitchNotice sessionId={currentSessionId} selectedModelId={model} models={modelInfo} />
          )}
          {enforceCredits &&
            singleModelTurn &&
            !creditUi.replaceComposer &&
            !creditUi.lowCreditsNotice &&
            promptCache.modelSwitchCredits === null &&
            !isModelLocked(currentSession, adminAssistantPlatformPays) && (
              <DailyLimitHeadsUp
                userId={currentUserId}
                sessionId={currentSessionId}
                selectedModelId={model}
                models={modelInfo}
                credits={effectiveCredits}
                inputTokens={nextInputTokens}
                selectedMaxTokens={max_tokens}
                thinking={thinking}
              />
            )}
          <LowCreditsWarning
            show={creditUi.lowCreditsNotice}
            currentCredits={effectiveCredits}
            onDismiss={() => {
              dismissCreditNudge(currentUserId);
              setLowCreditsDismissedFor(currentUserId ?? null);
            }}
          />
          {!creditUi.replaceComposer && <MemberCreditBudgetNote />}
          {!creditUi.replaceComposer && <ModelSwitchCostNotice credits={promptCache.modelSwitchCredits} />}
        </Box>
        {/* Above the box rather than under it: the file viewer and other embedded chats leave no room
          below, and on phones the box sits on the keyboard. */}
        <ComposerStatusLine
          left={
            <>
              <NotebookFilesChip
                totalFilesCount={totalFilesCount}
                hasEmbeddingMismatches={hasEmbeddingMismatches}
                model={model}
                isMobile={isMobile}
                open={filesDropdownOpen}
                setOpen={setFilesDropdownOpen}
              />
              <ResearchModeIndicator />
              <DeepResearchIndicator />
            </>
          }
          right={
            <>
              {/* Left of the balance, so its changing width never shifts the balance in the corner. */}
              <ContextUsageChip
                usage={contextUsage}
                modelName={modelName}
                inputOverLimit={isOverContextWindow}
                attachment={attachmentFit}
              />
              {/* The expired-cache hint hangs off the TTL chip, which every Claude chat has. */}
              {promptCache.ttlChip && (
                <PromptCacheExpiryHint credits={creditUi.replaceComposer ? null : promptCache.cacheExpiryCredits}>
                  <PromptCacheTtlChip
                    {...promptCache.ttlChip}
                    showTooltip={creditUi.replaceComposer || promptCache.cacheExpiryCredits === null}
                  />
                </PromptCacheExpiryHint>
              )}
              <CreditBalanceChip session={currentSession} />
            </>
          }
          // Phones, docked and floating draw the box without side frames (its sx below), so there the
          // line meets the box's content instead, at its inner padding.
          sx={[
            aboveBoxSx,
            (isCompactLayout || isMobile || isDockedLayout || isFloatingLayout) && { px: isPWA ? '24px' : '12px' },
          ]}
        />
        <Stack
          className="session-bottom-container"
          data-testid="session-bottom-container"
          sx={theme => ({
            width: isMobile && !fillParent && !isDockedLayout && !isFloatingLayout ? '100vw' : '100%',
            // Docked/floating panels are already width-constrained; capping the input
            // at 950px would leave visible panel-background gutters beside it.
            maxWidth: promptBarMaxWidth,
            marginLeft: isCompactLayout ? '0px' : 'auto',
            marginRight: isCompactLayout ? '0px' : 'auto',
            // Docked and floating draw only the top line, under the status line: the panel supplies
            // the sides. Keep in sync with the composer wrappers in SessionContainer.
            ...(isDockedLayout || isCompactLayout || isMobile || isFloatingLayout
              ? {
                  borderTop: '1px solid',
                  borderTopColor: isDockedLayout || isFloatingLayout ? 'divider' : 'border.solid',
                  borderLeft: 'none',
                  borderRight: 'none',
                  borderBottom: 'none',
                }
              : {
                  border: '1px solid',
                  borderColor: 'border.solid',
                }),
            backgroundColor: theme.palette.background.panel,
            boxShadow: theme.palette.session.boxShadow,
            position: 'relative',
            // 12px to every edge of the box. The pieces inside add nothing at the edges (editor wrapper
            // and Lexical have no top/left padding, the toolbar no bottom one) - keep it that way.
            // The installed app keeps wider sides and bottom for the device's safe areas.
            pt: '12px',
            paddingX: isPWA ? '24px' : '12px',
            pb: isPWA ? '20px' : '12px',
            // Bottom corners at 8px to sit inside the chat pane's own 8px frame; the top pair
            // is free-standing and keeps its looser .625rem.
            borderRadius:
              isCompactLayout || isMobile || isDockedLayout || isFloatingLayout ? 0 : '.625rem .625rem 8px 8px',
          })}
        >
          {composerCallKind && <RealtimeVoiceHorizon />}
          <Box>
            <Grid container spacing={0} mt={'0vh'} sx={{ width: '100%', height: '100%' }} alignContent="center">
              <Grid xs={12}>
                {/* Remove settings icon and attachment button code from here since they're now inline */}

                <Box
                  className="session-bottom-input-container"
                  sx={{
                    display: 'flex',
                    flexDirection: 'column',
                    width: '100%',
                    paddingX: '0',
                    borderRadius: '6px',
                    position: 'relative',
                  }}
                >
                  {creditUi.replaceComposer ? (
                    <ZeroCreditWarning hasDraft={chatInputValue.trim() !== ''} />
                  ) : (
                    <Stack
                      className="session-bottom-input-row"
                      direction="row"
                      spacing={2}
                      alignItems="center"
                      sx={{ position: 'relative' }}
                    >
                      <Box
                        className="session-bottom-editor-wrapper"
                        sx={{
                          display: 'flex',
                          flexDirection: 'column',
                          width: '100%',
                          // The one gap between the text and the toolbar.
                          padding: '0 0 20px',
                          flex: 1,
                          overflow: 'visible',
                          position: 'relative',
                          transition: 'box-shadow 300ms, outline 300ms',
                          boxShadow: rephraseGlow
                            ? '0 0 0 2px rgba(59,130,246,0.3), 0 0 12px rgba(59,130,246,0.45)'
                            : undefined,
                          outline: rephraseGlow ? '2px solid rgba(59,130,246,0.35)' : undefined,
                          borderRadius: '8px',
                        }}
                      >
                        {/* Slash command suggestions */}
                        {showSlashSuggestions && (
                          <SlashCommandSuggestions
                            input={chatInputValue}
                            onSelectSuggestion={(
                              suggestion: string,
                              selectionRange?: { start: number; end: number }
                            ) => {
                              setChatInputValue(suggestion);
                              setShowSlashSuggestions(false);

                              // If there's a selection range (placeholder), select it after React and Lexical update
                              if (selectionRange && lexicalInputRef.current) {
                                // Use longer timeout to ensure Lexical has fully synced the new value
                                setTimeout(() => {
                                  lexicalInputRef.current?.focus();
                                  lexicalInputRef.current?.setSelection(selectionRange.start, selectionRange.end);
                                }, 50);
                              } else {
                                // No selection range, just focus at the end
                                setTimeout(() => {
                                  lexicalInputRef.current?.focus();
                                }, 50);
                              }
                            }}
                            onVisibilityChange={() => {}}
                          />
                        )}

                        {/* Files attached to this message: compact tiles above its text (MessageFileThumbnails). */}
                        {pendingMessageFiles.length > 0 && (
                          <MessageFileThumbnails
                            files={pendingMessageFiles}
                            onRemove={fileId => {
                              const removed = pendingMessageFiles.find(item => item.fabFile.id === fileId);
                              setPendingMessageFiles(prev => prev.filter(item => item.fabFile.id !== fileId));
                              setFiles(prevFiles =>
                                prevFiles.filter(f => f.serverId !== fileId && f.file !== removed?.localFile)
                              );

                              // Not on the server yet (or never will be): cancel, nothing to strip or delete.
                              if (fileId.startsWith('temp-')) {
                                cancelComposerUpload(fileId);
                                return;
                              }

                              // Strip knowledgeIds BEFORE the hard delete. If the delete succeeded and
                              // this failed, knowledgeIds would keep a dead id that every later hydration
                              // tries and fails to resolve. Keyed off the item's own frozen scope rather
                              // than the current control value, which the user may have changed since.
                              const stripped =
                                removed?.scope === 'notebook'
                                  ? removeFromNotebookContext(currentSessionId, fileId).catch(() => {})
                                  : Promise.resolve();

                              void stripped
                                .then(() => deleteComposerFile(fileId, queryClient))
                                .catch(err => {
                                  console.error('Failed to delete file:', err);
                                });
                            }}
                            onClick={file => {
                              // First ensure the KnowledgeViewer is open by setting layout to vertical
                              setSessionLayout({
                                layout: 'vertical',
                                selectedArtifactId: undefined,
                                artifactData: undefined,
                              });

                              // Find the message file in the sorted knowledge items list
                              const messageFileIndex = sortedKnowledgeItems.findIndex(item => item.id === file.id);

                              // Set the knowledge viewer to show the message file
                              // setTimeout ensures the layout change completes before setting the tab index
                              if (messageFileIndex !== -1) {
                                setTimeout(() => {
                                  setKnowledgeViewer({ selectedTabIndex: messageFileIndex });
                                }, 0);
                              }
                            }}
                          />
                        )}
                        {/* The editor shows its placeholder only while empty (whitespace counts as text), so with a
                          draft in the box (a restored one, say) the notice and its Retry move above it. */}
                        {noModels && chatInputValue !== '' && (
                          <Box
                            data-testid="session-no-models-notice"
                            sx={{ position: 'static', pointerEvents: 'auto', px: 1, pb: 0.5 }}
                          >
                            <NoModelsPlaceholder loadError={isModelsError} onRetry={() => void refetchModels()} />
                          </Box>
                        )}
                        <LexicalChatInput
                          ref={lexicalInputRef}
                          value={chatInputValue}
                          onChange={handleInputChange}
                          onSubmit={handleEditorSubmit}
                          onPaste={handlePaste}
                          placeholder={
                            noModels
                              ? noModelsPlaceholder(isModelsError)
                              : (inCallPlaceholder ?? `${t('session.typeYourMessage')}...`)
                          }
                          placeholderContent={
                            noModels ? (
                              <NoModelsPlaceholder loadError={isModelsError} onRetry={() => void refetchModels()} />
                            ) : undefined
                          }
                          agents={lexicalAgents}
                        />
                      </Box>
                    </Stack>
                  )}
                </Box>
              </Grid>
            </Grid>
          </Box>

          {canAttachFiles && (
            <SessionFilePond
              pond={pond}
              files={files}
              setFiles={setFiles}
              maxFileSizeForFilePond={maxFileSizeForFilePond}
              attachScopeMode={attachScopeMode}
              currentSessionId={currentSessionId}
              addToNotebookContext={addToNotebookContext}
            />
          )}

          <SessionToolbar
            isMobile={isMobile}
            canAttachFiles={canAttachFiles}
            currentSessionId={currentSessionId}
            currentSession={currentSession}
            onAddFromGoogleDrive={fabFile => addFilesToNotebookContext(currentSessionId, [fabFile])}
            toggleFileUpload={toggleFileUpload}
            setFileBrowserOpen={setFileBrowserOpen}
            rollRandomDice={rollRandomDice}
            attachScopeMode={attachScopeMode}
            setAttachScopeMode={setAttachScopeMode}
            totalFilesCount={totalFilesCount}
            model={model}
            chatInputValue={chatInputValue}
            setChatInputValue={setChatInputValue}
            setRephraseGlow={setRephraseGlow}
            stream={stream}
            setStream={setStream}
            spokenWords={spokenWords}
            setSpokenWords={setSpokenWords}
            submitting={submitting}
            stoppingMessage={stoppingMessage}
            shouldShowStopButton={shouldShowStopButton}
            handleSendClick={handleSendClick}
            handleStopMessage={handleStopMessage}
            pendingAutoSubmitGoal={pendingAutoSubmitGoal}
            sendBlockedReason={sendBlockedReason}
            onVoiceSendBlocked={handleVoiceSendBlocked}
            isModelsLoading={isModelsLoading}
            isVoiceSessionEnabled={isVoiceSessionEnabled}
            voiceEngine={voiceEngine}
            creditsBlocked={creditUi.toolbarBlocked}
            setDebugDrawerOpen={setDebugDrawerOpen}
          />
        </Stack>

        {isVoiceSessionEnabled && (
          <VoiceDebugDrawer open={debugDrawerOpen} onClose={() => setDebugDrawerOpen(false)} engine={voiceEngine} />
        )}

        <SessionBottomModals
          triggeredModal={triggeredModal}
          triggeredModalOpen={triggeredModalOpen}
          setTriggeredModalOpen={setTriggeredModalOpen}
          formatDialogOpen={formatDialogOpen}
          setFormatDialogOpen={setFormatDialogOpen}
          pasteContentForFormat={pasteContentForFormat}
          pasteSmartFileName={pasteSmartFileName}
          transformedContent={transformedContent}
          shouldShowPreview={shouldShowPreview}
          clearPreview={clearPreview}
          sessionFilesOpen={sessionFilesOpen}
          setSessionFilesOpen={setSessionFilesOpen}
          model={model}
        />
      </Box>
      {isMobile && (
        // Mobile Safari tints its bottom bar from a fixed element with a solid color at the screen's
        // bottom edge, else from the page background, which is darker than the composer.
        <Box
          aria-hidden
          data-testid="session-bottom-edge-tint"
          sx={{
            position: 'fixed',
            left: 0,
            right: 0,
            bottom: 0,
            height: 6,
            backgroundColor: 'background.panel',
            pointerEvents: 'none',
            zIndex: 11,
          }}
        />
      )}
    </>
  );
});

SessionBottom.displayName = 'SessionBottom';

export default SessionBottom;
