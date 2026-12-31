import { realPx } from '@client/app/utils/pxToRem';
import NotebookSplash from '@client/app/components/Session/NotebookSplash';
import { useRealtimeVoiceStore } from '@client/app/components/Session/RealtimeVoice/useRealtimeVoice';
import { useSessions, useWorkBenchFiles } from '@client/app/contexts/SessionsContext';
import { useUser } from '@client/app/contexts/UserContext';
import { userCanReadDoc, canShowConversation } from '@client/app/utils/userPermission';
import { GenerateImageToolCall, IChatHistoryItem, ImageModels, ISessionDocument } from '@bike4mind/common';
import { CircularProgress } from '@mui/joy';
import Box from '@mui/joy/Box';
import IconButton from '@mui/joy/IconButton';
import { useTheme } from '@mui/joy/styles';
import React, { memo, useEffect, useMemo, useState } from 'react';
import { useGetSessionQuests } from '@client/app/hooks/data/sessions';
import { useModelInfo } from '@client/app/hooks/data/useModelInfo';
import { describeReplyStatus } from '@client/app/utils/liveTurnProgress';
import { useRetryStalledReply } from '@client/app/components/Session/hooks/useRetryStalledReply';
import { thinkingForSend } from '@client/app/utils/thinkingPayload';
import { useConversationalVoiceStore } from '@client/app/components/Session/ConversationalVoice/useConversationalVoice';
import { LLMSettings, handleLLMCommand } from '../commands/LLMCommand';
import { selectTurnPreferences } from '../commands/turnPreferences';
import { useLLM } from '@client/app/contexts/LLMContext';
import { useShallow } from 'zustand/react/shallow';
import { INFINITE_VALUE } from '../FibonacciSlider';
import { useAdvancedAISettings } from './AdvancedAISettings';
import { dispatchSend } from './chatImageSend';
import { CommandHandlers, CommandKey, chatImageSendMode, extractCommandAndParams } from '@client/app/utils/commands';
import { useWebsocket } from '@client/app/contexts/WebsocketContext';
import { useSearch } from '@tanstack/react-router';
import { useChatCompletionContext } from '@client/app/contexts/ChatCompletionContext';
import { useDeleteQuest, useUpdateQuest } from '@client/app/hooks/data/quests';
import { useQueryClient } from '@tanstack/react-query';
import { SendMessageOptions } from '@client/app/utils/llm';
import { toast } from 'sonner';
import { useNotebookSearch } from '@client/app/contexts/NotebookSearchContext';
import { useIsMobile } from '@client/app/hooks/useIsMobile';
import { useQuestPreparation } from '@client/app/hooks/useQuestPreparation';
import ArrowDownwardIcon from '@mui/icons-material/ArrowDownward';
import { useAdminTools } from '@client/app/hooks/useAdminTools';
import { useStableCallback } from '@client/app/hooks/useStableCallback';
import ChatHistory from '@client/app/components/Session/ChatHistory';
import ReplyAnnouncer from '@client/app/components/Session/ReplyAnnouncer';
import ActiveAgentExecutions from '@client/app/components/Session/AgentExecution/ActiveAgentExecutions';
import PendingApprovalBeacon from '@client/app/components/Session/AgentExecution/PendingApprovalBeacon';
import ReplyStatus from '@client/app/components/common/ReplyStatus';
import { useUserSettings } from '@client/app/contexts/UserSettingsContext';
import Typography from '@mui/joy/Typography';
import useSessionLayout, { setSessionLayout } from '@client/app/hooks/useSessionLayout';
import { useVirtuosoPagination } from './hooks/useVirtuosoPagination';
import { useStreamingMessageMerge } from './hooks/useStreamingMessageMerge';
import { shouldShowEmptySessionSplash } from './emptySessionSplashGate';
import { useSessionReadOnly } from './SessionReadOnlyContext';
import { buildChatHistory } from './buildChatHistory';
import { isUserTemporaryChat } from './TemporaryChatPill';
import { useReplyChoices, type NewestTurn } from '@client/app/hooks/useReplyChoices';
import { useSessionReconnectProbe } from './AgentExecution/useSessionReconnectProbe';
import { useLatestReplySideEffectReplay } from './hooks/useLatestReplySideEffectReplay';
import { useComposerMenuOpen } from '@client/app/stores/useComposerMenuOpen';
import { useComposerNotesHeight } from '@client/app/stores/useComposerNotesHeight';

interface IProps {
  isFullWidth?: boolean;
  sessionId: string;
  /** Opt-in content shown when the session is loaded and has no messages
   *  (nothing streaming/pending). Hosts like /opti pass a welcome splash. */
  emptySessionSplash?: React.ReactNode;
}

// Separate component for scroll button to prevent parent re-renders.
// Uses the scroller DOM element directly so it scrolls to the absolute bottom
// of the scroll container - including Footer content (streaming messages).
const ScrollToBottomButton = memo(
  ({ isAtBottom, scrollerRef }: { isAtBottom: boolean; scrollerRef: React.RefObject<HTMLElement | null> }) => {
    // It would cover the composer's plus menu, which lives in a lower stacking layer.
    const composerMenuOpen = useComposerMenuOpen(state => state.open);
    const composerNotesHeight = useComposerNotesHeight(state => state.height);
    if (isAtBottom || composerMenuOpen) return null;

    return (
      <Box
        sx={{
          position: 'absolute',
          // Hangs down into the composer's status line (its empty middle) and stops 16px above the
          // composer box. That line is 40px tall, 48px on phones (ComposerStatusLine) - keep in sync.
          // Account notes above the line push this pane's bottom up by their height, so add it back.
          bottom: {
            xs: `calc(-32px - ${realPx(composerNotesHeight)})`,
            sm: `calc(-24px - ${realPx(composerNotesHeight)})`,
          },
          left: '50%',
          transform: 'translateX(-50%)',
          zIndex: 1100,
          pointerEvents: 'none',
          boxShadow: 'none',
        }}
      >
        <IconButton
          size="sm"
          // plain, not outlined: the surface below is drawn by hand, and Joy's own
          // variant background would sit opaquely on top of the blur.
          variant="plain"
          sx={theme => ({
            borderRadius: '50%',
            '--IconButton-size': '32px',
            minWidth: '32px',
            minHeight: '32px',
            '--Icon-fontSize': '18px',
            color: 'text.primary',
            // Glass: the transcript stays visible through the button, blurred. The solid
            // `background` is the fallback wherever color-mix is unsupported - it is a
            // separate property, so an invalid color-mix drops back to it rather than to
            // nothing. saturate keeps the blurred content from going grey.
            background: theme.vars.palette.background.surface,
            backgroundColor: `color-mix(in srgb, ${theme.vars.palette.background.surface} 55%, transparent)`,
            backdropFilter: 'blur(12px) saturate(160%)',
            WebkitBackdropFilter: 'blur(12px) saturate(160%)',
            border: '1px solid',
            borderColor: 'border.soft',
            boxShadow: theme.palette.session.shadowSoft,
            // Joy's own hover fill would win over a plain `&:hover` here, so cancel it and
            // let the rule below do the work.
            '--variant-plainHoverBg': 'transparent',
            transition: 'background-color 0.2s, border-color 0.2s',
            pointerEvents: 'auto',
            '&:hover': {
              backgroundColor: `color-mix(in srgb, ${theme.vars.palette.background.surface} 78%, transparent)`,
              // The scheme's own hover tint laid over the glass, rather than a second
              // colour invented here. An image, not a colour, so it stacks on the mix
              // above instead of replacing it - the blur survives.
              backgroundImage: `linear-gradient(${theme.palette.session.hoverBackground}, ${theme.palette.session.hoverBackground})`,
              borderColor: 'border.muted',
            },
          })}
          onClick={() => {
            const scroller = scrollerRef.current;
            if (scroller) {
              scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
            }
          }}
        >
          <ArrowDownwardIcon />
        </IconButton>
      </Box>
    );
  }
);

ScrollToBottomButton.displayName = 'ScrollToBottomButton';

const commandHandlers: CommandHandlers = {
  '/llm': handleLLMCommand,
};

const SessionMiddle: React.FC<IProps> = ({ isFullWidth = false, sessionId, emptySessionSplash }) => {
  const queryClient = useQueryClient();
  const deleteQuest = useDeleteQuest(queryClient);
  const updateQuest = useUpdateQuest(queryClient);
  const { projectId } = useSearch({ strict: false });
  const { currentSession } = useSessions();
  const workBenchFiles = useWorkBenchFiles(sessionId);
  const { data: quests, fetchNextPage, isFetching, hasNextPage } = useGetSessionQuests(sessionId);
  const theme = useTheme();
  const mode = theme.palette.mode;
  const { settings } = useUserSettings();
  const { chatCompletion, setChatCompletion } = useChatCompletionContext();
  const { showPinnedOnly } = useNotebookSearch();
  const isMobile = useIsMobile();
  const { currentUser } = useUser();
  const canRead = userCanReadDoc(currentUser, currentSession as ISessionDocument);
  const { canUseAdminTools } = useAdminTools();
  const { clearPreparingQuest, isPreparingQuest } = useQuestPreparation();

  const [
    model,
    temperature,
    top_p,
    n,
    max_tokens,
    size,
    quality,
    style,
    safety_tolerance,
    prompt_upsampling,
    seed,
    output_format,
    isMementosEnabled,
    isArtifactsEnabled,
    tools,
    organizationId,
    thinking,
    enabledMcpServers,
    disabledMcpConnections,
    enabledPlatformMcpConnections,
    imageModel,
  ] = useLLM(
    useShallow(s => [
      s.model,
      s.temperature,
      s.top_p,
      s.n,
      s.max_tokens,
      s.size,
      s.quality,
      s.style,
      s.safety_tolerance,
      s.prompt_upsampling,
      s.seed,
      s.output_format,
      s.isMementosEnabled,
      s.isArtifactsEnabled,
      s.tools,
      s.organizationId,
      s.thinking,
      s.enabledMcpServers,
      s.disabledMcpConnections,
      s.enabledPlatformMcpConnections,
      s.imageModel,
    ])
  );
  const turnPreferences = useLLM(useShallow(selectTurnPreferences));
  const { data: modelInfo } = useModelInfo();

  // Ensure max_tokens is never undefined
  const safeMaxTokens = max_tokens ?? 2048;
  const flattenQuests = useMemo(() => {
    const all = (quests?.pages || []).map(page => page.data).flat();
    // Deduplicate by ID - pagination can produce overlapping pages when new quests are added
    const seen = new Set<string>();
    return all.filter(q => {
      if (!q.id || seen.has(q.id)) return false;
      seen.add(q.id);
      return true;
    });
  }, [quests?.pages]);

  // By timestamp, not list position: pages overlap and reorder as new quests land. A quest with no
  // timestamp yet is the one being created, so it counts as newest and retires the old buttons.
  const newestTurn = useMemo((): NewestTurn | undefined => {
    let newest: (typeof flattenQuests)[number] | undefined;
    let newestTime = Number.NEGATIVE_INFINITY;
    for (const q of flattenQuests) {
      const time = q.timestamp ? new Date(q.timestamp).getTime() : Number.POSITIVE_INFINITY;
      if (time >= newestTime) {
        newest = q;
        newestTime = time;
      }
    }
    return newest?.id ? { questId: newest.id, suggestedChoices: newest.suggestedChoices } : undefined;
  }, [flattenQuests]);
  const setNewestTurn = useReplyChoices(state => state.setNewestTurn);
  useEffect(() => {
    if (sessionId) setNewestTurn(sessionId, newestTurn);
  }, [sessionId, newestTurn, setNewestTurn]);
  // Safe only because SessionContainer renders at most one SessionMiddle per layout (main,
  // floatingChat, dockRight/dockBottom are mutually exclusive) - a second concurrent instance for
  // the same session would clear this on its own unmount and blank the other's buttons.
  useEffect(() => {
    if (!sessionId) return;
    return () => setNewestTurn(sessionId, undefined);
  }, [sessionId, setNewestTurn]);

  // Clear the quest preparation overlay when quests data appears, so it stays
  // visible until the user can actually see their prompt in the chat.
  useEffect(() => {
    if (isPreparingQuest && flattenQuests.length > 0) {
      clearPreparingQuest();
    }
  }, [isPreparingQuest, flattenQuests.length, clearPreparingQuest]);

  useSessionReconnectProbe(sessionId);

  // Replay loaded quests' uiSideEffects (see the hook for why rendering alone is not enough).
  useLatestReplySideEffectReplay(sessionId, flattenQuests);

  const [historyLines] = useState<number>(INFINITE_VALUE);
  const liveAI = useAdvancedAISettings(state => state.liveAI);
  const { sendJsonMessage } = useWebsocket();
  // Read-only hides the controls in MessageContent and ImageContainer; these guards keep any
  // remaining path (a stale menu, a programmatic call) from sending or mutating anyway.
  const readOnly = useSessionReadOnly();

  // useCallback is not enough here as it won't work when calling react query hooks
  // Using only useCallback will cause ChatHistory component to rerender every time chatCompletion is being streamed
  const onDelete = useStableCallback(async (messageData: IChatHistoryItem) => {
    if (readOnly || !messageData?.id) return;
    deleteQuest.mutate({ sessionId: messageData.sessionId, id: messageData.id });
  });

  // useCallback is not enough here as it won't work when calling react query hooks
  // Using only useCallback will cause ChatHistory component to rerender every time chatCompletion is being streamed
  const handlePinToggle = useStableCallback(async (messageData: IChatHistoryItem) => {
    if (readOnly || !messageData.id) return;
    const newPinnedState = !messageData.pinned;

    updateQuest.mutate({
      sessionId: messageData.sessionId,
      id: messageData.id,
      update: { pinned: newPinnedState },
    });
    toast.success(newPinnedState ? 'Quest pinned!' : 'Quest unpinned!');
  });

  // useStableCallback keeps a stable reference across renders so ChatHistory's memo isn't broken.
  // (Same pattern as onDelete / handlePinToggle - useCallback's 20-item dep list was the main
  // reason ChatHistory re-rendered on every streaming chunk.)
  const sendMessage = useStableCallback(
    async (messageData: Partial<IChatHistoryItem>, options: SendMessageOptions = { isRetry: false }) => {
      const { isRetry, isImageEdit, isVariation, correctsQuestId, modelTrial } = options;
      if (readOnly) return;
      if (!sessionId) return;
      if (!messageData.prompt?.trim()) return;
      if (isRetry && !messageData.id) return;
      const turnModel = modelTrial?.modelId ?? model;

      const llmSettings: LLMSettings = {
        temperature: temperature ?? 0.7,
        top_p: top_p ?? 1,
        n: n ?? 1,
        stream: true,
        stop: null,
        max_tokens: safeMaxTokens,
        presence_penalty: 0,
        frequency_penalty: 0,
        logit_bias: {},
      };
      const imageEditModel = ImageModels.FLUX_PRO_FILL;

      const imageConfig: GenerateImageToolCall = {
        model: imageModel as any,
        editModel: imageEditModel, // Model to use for image editing (separate from generation)
        size,
        quality,
        style,
        safety_tolerance,
        prompt_upsampling,
        seed,
        output_format,
      };

      const enabledFiles = workBenchFiles.map(file => file.fileName);
      const [command, params] = extractCommandAndParams(
        // A try is always a chat turn, whatever the Live AI setting.
        liveAI || Boolean(modelTrial),
        turnModel,
        historyLines,
        messageData?.prompt,
        enabledFiles
      );
      const imageSendMode = modelTrial ? undefined : chatImageSendMode(liveAI, model, messageData.prompt, isImageEdit);
      const userId = currentUser!.id;

      if (imageSendMode || commandHandlers[command as CommandKey]) {
        if (!currentSession) return;

        const promptFileIds = messageData?.fabFileIds || ([] as string[]);
        dispatchSend(commandHandlers, imageSendMode, {
          userId,
          command,
          // An image send takes the prompt as typed, without the /llm history and context prefixes.
          params: imageSendMode ? messageData.prompt : params,
          currentSession,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          model: turnModel as any,
          ...(modelTrial ? { modelTrial: true, skipRapidReply: true } : {}),
          workBenchFiles,
          sendJsonMessage,
          promptFileIds,
          enableMementos: isMementosEnabled,
          enableArtifacts: isArtifactsEnabled,
          // A correction is a new turn, never a re-run of the flagged quest: passing its id as
          // `questId` would overwrite the very answer the correction chain has to preserve. The
          // `correctsQuestId` arm is defense in depth for a future call site, not today's gate -
          // the only caller that sets the field passes a message with no `id` at all
          // (MessageContent's handleSubmitCorrection), and the server refuses the combination
          // outright with a BadRequestError. Both are pinned: MessageContent.gating.test.tsx
          // 'sends a new turn linked to the corrected quest' and
          // ChatCompletionInvokeCorrectionBinding.test.ts 'refuses to combine a correction with an
          // in-place retry'.
          questId: isVariation || correctsQuestId || modelTrial ? undefined : messageData?.id,
          correctsQuestId,
          image: options?.image,
          imageFileId: options?.imageFileId,
          queryClient,
          tools,
          projectId,
          organizationId,
          thinking: thinkingForSend(
            thinking,
            modelInfo?.find(m => m.id === model)
          ),
          ...turnPreferences,
          setChatCompletion,
          ...llmSettings,
          imageConfig: imageConfig,
          mcpServers: enabledMcpServers ?? undefined,
          disabledMcpConnections,
          enabledPlatformMcpConnections,
        });
      }
    }
  );

  // Merge live WebSocket streaming data with the paginated quest cache and recover
  // stale/stalled 'running' quests. Owns streamingMessageData, activeStreamingQuestId,
  // showOptimisticSpinner, the streaming safety-valve effects, and isStreaming.
  const { streamingMessageData, activeStreamingQuestId, showOptimisticSpinner, isStreaming } = useStreamingMessageMerge(
    {
      sessionId,
      viewerId: currentUser?.id,
      flattenQuests,
      chatCompletion,
      setChatCompletion,
    }
  );

  const replyStatus = streamingMessageData ? describeReplyStatus(streamingMessageData, chatCompletion) : null;
  const stalledRetry = useRetryStalledReply(streamingMessageData, !!replyStatus?.stalled);

  // Live Voice v2 call state - shown in the footer as a quiet "...Listening"
  // line (no spinner, no timer) while a call is connected and the agent is
  // waiting for input (not speaking).
  const voicePhase = useConversationalVoiceStore(s => s.phase);
  const voiceMode = useConversationalVoiceStore(s => s.mode);

  // Filter chat history by the pinned-only toggle.
  // The streaming quest stays in the array (replaced with merged streaming data)
  // so the same MessageContent instance persists across the streaming -> completed
  // transition - no DOM remount, no flicker.
  const filteredChatHistory = useMemo(
    () =>
      buildChatHistory(flattenQuests, {
        showPinnedOnly,
        activeStreamingQuestId,
        streamingMessageData,
      }),
    [flattenQuests, showPinnedOnly, activeStreamingQuestId, streamingMessageData]
  );

  // Clear the pending-first-message overlay once real data is available.
  // SessionMiddle is mounted underneath PendingFirstMessage immediately so it can
  // pre-fetch data. When flattenQuests has content or streaming has started, the
  // overlay is safe to remove without a blank-content flash.
  const pendingFirstMessage = useSessionLayout(s => s.pendingFirstMessage);
  useEffect(() => {
    if (!pendingFirstMessage) return;
    if (flattenQuests.length > 0 || chatCompletion.quest?.id) {
      setSessionLayout({ pendingFirstMessage: null });
    }
  }, [pendingFirstMessage, flattenQuests.length, chatCompletion.quest?.id]);
  // Safety valve: if data never arrives (e.g. server error), clear the overlay
  // after 8 seconds so the user isn't stuck.
  useEffect(() => {
    if (!pendingFirstMessage) return;
    const timer = setTimeout(() => setSessionLayout({ pendingFirstMessage: null }), 8000);
    return () => clearTimeout(timer);
  }, [pendingFirstMessage]);

  // Auto-scroll must engage the moment a quest becomes active at the bottom -
  // including the optimistic "preparing" window where the quest is `running` but
  // streaming hasn't started. In that window `streamingMessageData` is still null
  // (chatCompletion.quest still points at the previously completed quest), so
  // `isStreaming` alone is false and the view would sit on old history until the
  // first WebSocket chunk arrives - that was the perceived delay, and why the
  // "Running..." loading indicator was never scrolled into view.
  const hasActiveQuest = isStreaming || showOptimisticSpinner;
  // A realtime call adds its exchanges as they are said, with no streaming quest to follow.
  const realtimeCallLive = useRealtimeVoiceStore(s => s.phase === 'connected');
  const {
    virtuosoRef,
    firstItemIndex,
    isAtBottom,
    setIsAtBottom,
    scrollerElementRef,
    handleScrollerRef,
    handleStartReached,
  } = useVirtuosoPagination({
    sessionId,
    filteredChatHistory,
    hasNextPage: !!hasNextPage,
    fetchNextPage,
    isActive: hasActiveQuest || realtimeCallLive,
  });

  return (
    <>
      <Box
        className="session-middle-container"
        sx={{
          display: 'flex',
          flexDirection: 'column',
          height: '100%',
          width: '100%',
          flex: 1,
          minHeight: 0,
          paddingX: isMobile ? '16px' : '0px',
        }}
      >
        <Box
          className="session-middle-wrapper"
          sx={{
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'flex-start',
            width: '100%',
            flex: 1,
            minHeight: 0,
            position: 'relative',
          }}
        >
          <ScrollToBottomButton isAtBottom={isAtBottom} scrollerRef={scrollerElementRef} />
          <ReplyAnnouncer
            sessionId={sessionId}
            activeStreamingQuestId={activeStreamingQuestId}
            chatHistory={flattenQuests}
          />
          {/* Surfaces a pending agent permission request at the bottom (the inline PermissionCard
              can scroll far out of view in a long/streaming transcript). */}
          <PendingApprovalBeacon sessionId={sessionId} scrollerRef={scrollerElementRef} />
          {/* Paint on read-gated /chat content without waiting on canRead's metadata fetch */}
          {!canShowConversation(canRead, flattenQuests.length > 0) ? (
            <NotebookSplash />
          ) : shouldShowEmptySessionSplash({
              hasSplash: Boolean(emptySessionSplash),
              questCount: flattenQuests.length,
              isFetching,
              hasActiveQuest,
            }) ? (
            <Box
              data-testid="session-middle-empty-splash"
              sx={{ flex: 1, minHeight: 0, overflow: 'auto', display: 'flex', flexDirection: 'column' }}
            >
              {emptySessionSplash}
            </Box>
          ) : (
            <ChatHistory
              filteredChatHistory={filteredChatHistory}
              sessionId={sessionId}
              mode={mode}
              activeStreamingQuestId={activeStreamingQuestId}
              chatCompletion={chatCompletion}
              onDelete={onDelete}
              onPinToggle={handlePinToggle}
              onSendMessage={sendMessage}
              model={model}
              canUseAdminTools={canUseAdminTools}
              virtuosoRef={virtuosoRef}
              firstItemIndex={firstItemIndex}
              onStartReached={handleStartReached}
              onAtBottomStateChange={setIsAtBottom}
              scrollbarWidth={settings.scrollbarWidth}
              contentMaxWidth={isFullWidth ? undefined : '950px'}
              temporaryChat={isUserTemporaryChat(currentSession)}
              scrollerRef={handleScrollerRef}
              footer={
                <>
                  {/* Active agent executions — render the live iteration stream
                      + permission card immediately under the last chat bubble
                      so the user's eye follows the conversation naturally.
                      Previously this lived in a fixed block above SessionBottom,
                      which created a large visual gap between the user prompt
                      (top) and the agent activity (bottom of viewport).
                      Constrain to the same 950px column the chat bubbles use.
                      The prompt bar intentionally widens beyond this (up to
                      1200px) when both side panels are closed; the asymmetry
                      is deliberate - the transcript column stays narrow for
                      readability. `width: 100%` matters here because the
                      footer slot in ChatHistory passes its full container to
                      us; without it, `maxWidth: 950px` alone would let the
                      flex children collapse to their natural width and the
                      Stop button would slide to the middle of the column. */}
                  <Box
                    sx={{
                      width: '100%',
                      maxWidth: isFullWidth ? undefined : '950px',
                      marginX: 'auto',
                    }}
                  >
                    <ActiveAgentExecutions sessionId={sessionId} />
                  </Box>
                  {/* Optimistic spinner — shown when a 'running' quest is visible in
                      ChatHistory but StreamingMessage hasn't taken over yet */}
                  {showOptimisticSpinner && (
                    <Box
                      data-testid="optimistic-loading-status"
                      sx={{
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        width: '100%',
                        justifyContent: 'center',
                        mt: 2,
                        mb: 1,
                      }}
                    >
                      <ReplyStatus renderSpinnerStatusNull={false} status="Running..." />
                    </Box>
                  )}
                  {/* Streaming status: the ReplyStatus spinner only. The streaming quest's
                      MessageContent (which now also renders the rapid reply, so it sits above
                      the streaming body) lives in the data array, not here, to avoid DOM
                      remount flicker on streaming completion. */}
                  {streamingMessageData && (
                    <Box sx={{ flexShrink: 0, mt: 0 }}>
                      <Box
                        data-testid="ai-loading-status"
                        sx={{
                          display: 'flex',
                          flexDirection: 'column',
                          alignItems: 'center',
                          width: '100%',
                          justifyContent: 'center',
                          mt: 2,
                          mb: 1,
                        }}
                      >
                        <ReplyStatus
                          renderSpinnerStatusNull={false}
                          // Keep the spinner + elapsed timer visible for the whole run, not just
                          // before the first reply token - long silent tool calls otherwise leave
                          // a blank screen for minutes after the intro text streams in.
                          status={replyStatus?.status ?? null}
                          createdAt={streamingMessageData.timestamp}
                          thinkingSilently={replyStatus?.thinkingSilently}
                          stalled={replyStatus?.stalled}
                          onRetry={stalledRetry.retry}
                          isRetrying={stalledRetry.isRetrying}
                          userMessage={
                            voicePhase === 'connected' && !streamingMessageData.replies?.length
                              ? streamingMessageData.prompt
                              : undefined
                          }
                        />
                      </Box>
                    </Box>
                  )}
                  {/* Live voice-call status — a quiet "…Listening" line while a Voice v2
                      call is connected, the agent isn't speaking, and no quest is streaming. */}
                  {voicePhase === 'connected' && !streamingMessageData && !showOptimisticSpinner && (
                    <Box
                      data-testid="voice-call-status"
                      sx={{
                        display: 'flex',
                        alignItems: 'center',
                        width: '100%',
                        justifyContent: 'center',
                        mt: 2,
                        mb: 1,
                      }}
                    >
                      <Typography level="body-sm" sx={{ color: 'text.tertiary' }}>
                        {voiceMode !== 'speaking' && 'Listening...'}
                      </Typography>
                    </Box>
                  )}
                  {/* Loading spinner */}
                  {filteredChatHistory.length === 0 && isFetching && !streamingMessageData && (
                    <Box className="loading-indicator" sx={{ display: 'flex', justifyContent: 'center', py: 4 }}>
                      <CircularProgress />
                    </Box>
                  )}
                  {/* Clearance under the last message, whose action row is always on screen and
                      was landing right on top of the composer. Inside the scroll area rather
                      than on SessionBottom, so it costs no fixed chrome height and the list
                      keeps the room it has. */}
                  <Box sx={{ height: '40px', flexShrink: 0 }} />
                </>
              }
            />
          )}
        </Box>
      </Box>
    </>
  );
};

export default SessionMiddle;
