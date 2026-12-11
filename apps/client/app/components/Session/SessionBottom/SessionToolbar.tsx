import type { AttachScopeMode } from '@bike4mind/common';
import React, { useEffect, useRef, useState } from 'react';
import { Box, CircularProgress } from '@mui/joy';
import Button from '@mui/joy/Button';
import Stack from '@mui/joy/Stack';
import Tooltip from '@mui/joy/Tooltip';
import StopCircleSharp from '@mui/icons-material/StopCircleSharp';
import Check from '@mui/icons-material/Check';
import SendIcon from '@mui/icons-material/Send';
import { useTranslation } from 'react-i18next';

import { IFabFileDocument, ISessionDocument } from '@bike4mind/common';
import { fixedIconSize } from './sessionBottomConstants';
import { composerActionDarkFill } from './composerActionSx';
import { getSendBlockedLabel, type SendBlockedReason } from './sendBlockedReason';
import { useChatInput } from '@client/app/hooks/useChatInput';
import TemporaryChatSwitch from './TemporaryChatSwitch';
import { useTemporaryChat } from '@client/app/stores/useTemporaryChat';

import AttachFileButton from '@client/app/components/Session/AttachFileButton';
import AdvancedAISettings from '@client/app/components/Session/AdvancedAISettings';
import RephraseButton from '@client/app/components/Session/RephraseButton';
import VoiceRecordButton, { VoiceRecordButtonRef } from '@client/app/components/common/VoiceRecordButton';
import VoiceInlineButton, {
  VoiceControlsStrip,
  VOICE_DEBUG_STATE,
} from '@client/app/components/Session/VoiceSessionModal/VoiceInlineIndicator';
import ConversationalVoiceButton from '@client/app/components/Session/ConversationalVoice/ConversationalVoiceButton';
import RealtimeVoiceButton from '@client/app/components/Session/RealtimeVoice/RealtimeVoiceButton';
import { RealtimeVoiceCallBar } from '@client/app/components/Session/RealtimeVoice/RealtimeVoiceCallBar';
import { useRealtimeCallErrorToast } from '@client/app/components/Session/RealtimeVoice/composerCall';
import { getComposerCallKind } from '@client/app/components/Session/RealtimeVoice/callBarState';
import { useRealtimeVoiceStore } from '@client/app/components/Session/RealtimeVoice/useRealtimeVoice';
import { useRealtimeTurnsInChat } from '@client/app/components/Session/RealtimeVoice/useRealtimeTurnsInChat';
import { useGetSettingsValue } from '@client/app/hooks/data/settings';
import {
  isCallActivePhase,
  useConversationalVoiceStore,
} from '@client/app/components/Session/ConversationalVoice/useConversationalVoice';

interface SessionToolbarProps {
  // Layout
  isMobile: boolean;

  // File attach
  canAttachFiles: boolean;
  workBenchFiles: IFabFileDocument[];
  currentSessionId: string | null;
  currentSession: ISessionDocument | null;
  setWorkBenchFiles: (
    sessionId: string,
    files: IFabFileDocument[] | ((prev: IFabFileDocument[]) => IFabFileDocument[])
  ) => void;
  setCurrentSession: (session: ISessionDocument) => void;
  toggleFileUpload: () => void;
  setFileBrowserOpen: (open: boolean) => void;
  rollRandomDice: () => Promise<void>;
  attachScopeMode: AttachScopeMode;
  setAttachScopeMode: (mode: AttachScopeMode) => void;
  totalFilesCount: number;
  model: string;

  // Chat input
  chatInputValue: string;
  setChatInputValue: (value: string) => void;
  setRephraseGlow: (glow: boolean) => void;

  // AI settings
  stream: boolean;
  setStream: (stream: boolean) => void;
  spokenWords: number;
  setSpokenWords: (words: number) => void;

  // Send / Stop
  submitting: boolean;
  stoppingMessage: boolean;
  shouldShowStopButton: boolean | string;
  handleSendClick: (prompt?: string) => Promise<unknown>;
  handleStopMessage: () => Promise<void>;
  pendingAutoSubmitGoal: string | null;
  // Computed once in SessionBottom so the button, Enter and voice share one gate.
  sendBlockedReason: SendBlockedReason | null;
  onVoiceSendBlocked: (reason: SendBlockedReason) => void;

  // Models loading
  isModelsLoading: boolean;

  // Voice
  isVoiceSessionEnabled: boolean | string | number | undefined;
  voiceEngine: any;
  creditsBlocked: boolean;
  setDebugDrawerOpen: (open: boolean) => void;
}

/** Joins a voice transcript onto existing composer text. */
export function appendTranscript(existing: string, transcript: string): string {
  if (!existing.trim()) return transcript;
  return `${existing.replace(/\s+$/, '')} ${transcript}`;
}

export function SessionToolbar(props: SessionToolbarProps) {
  const { t } = useTranslation();
  const {
    isMobile,
    canAttachFiles,
    workBenchFiles,
    currentSessionId,
    currentSession,
    setWorkBenchFiles,
    setCurrentSession,
    toggleFileUpload,
    setFileBrowserOpen,
    rollRandomDice,
    attachScopeMode,
    setAttachScopeMode,
    totalFilesCount,
    model,
    chatInputValue,
    setChatInputValue,
    setRephraseGlow,
    stream,
    setStream,
    spokenWords,
    setSpokenWords,
    submitting,
    stoppingMessage,
    shouldShowStopButton,
    handleSendClick,
    handleStopMessage,
    pendingAutoSubmitGoal,
    sendBlockedReason,
    onVoiceSendBlocked,
    isModelsLoading,
    isVoiceSessionEnabled,
    voiceEngine,
    creditsBlocked,
    setDebugDrawerOpen,
  } = props;

  // Toolbar-local state
  const voiceRecordRef = useRef<VoiceRecordButtonRef>(null);
  const [recording, setRecording] = useState(false);
  // Only ever on at /new: the store resets once a session exists. Both voice session buttons hide while
  // it is on, since their session create cannot carry retentionMode.
  const temporaryChatOn = useTemporaryChat(s => s.enabled);
  const voiceCallActive = useConversationalVoiceStore(s => isCallActivePhase(s.phase));
  const realtimeVoiceEnabled = !!useGetSettingsValue('voiceRealtimeEnabled');
  const callBarKind = useRealtimeVoiceStore(s => (realtimeVoiceEnabled ? getComposerCallKind(s, isMobile) : null));
  const callOwnsRow = callBarKind !== null && callBarKind !== 'dropped';
  useRealtimeCallErrorToast(realtimeVoiceEnabled);
  useRealtimeTurnsInChat();
  // The drop belongs to its notebook; mount-time too, since a route change can remount the toolbar.
  useEffect(() => {
    const voice = useRealtimeVoiceStore.getState();
    if (voice.dropped && voice.droppedSessionId !== currentSessionId) voice.dismissDropped();
  }, [currentSessionId]);
  // On phones and when the row is collapsed (a split view, a narrow window) the voice pill takes over
  // the model, Tools and Agents' space, reaching to the plus button; at full desktop width they keep
  // their place beside it.
  const [rowCompact, setRowCompact] = useState(false);
  const stretchVoice = (recording || voiceCallActive) && (rowCompact || isMobile);
  const [isSettingsExiting] = useState(false);

  const sendBlockedLabel = sendBlockedReason ? getSendBlockedLabel(sendBlockedReason, t) : null;
  // VoiceRecordButton captures onRecordingEnd when recording starts, so the gate has to be
  // read at transcript time, not from that render's closure.
  const voiceSendGateRef = useRef({ reason: sendBlockedReason, onBlocked: onVoiceSendBlocked });
  useEffect(() => {
    voiceSendGateRef.current = { reason: sendBlockedReason, onBlocked: onVoiceSendBlocked };
  }, [sendBlockedReason, onVoiceSendBlocked]);

  return (
    <Stack className="session-bottom-toolbar" direction="column" spacing={0} alignItems="center" sx={{ width: '100%' }}>
      <Box
        sx={{
          width: '100%',
          position: 'relative',
          overflow: 'visible',
          maxHeight: isSettingsExiting ? '0px' : '500px',
          opacity: isSettingsExiting ? 0 : 1,
          transition: 'max-height 300ms ease-out, opacity 280ms ease-out',
          // No padding: the composer box owns the 12px to its edges (SessionBottom), and the gap
          // above comes from the editor's own bottom padding.
        }}
      >
        {/* One position for both kinds, so live -> dropped keeps the bar (and its frozen time) mounted.
            A drop sits above the actions; a call in progress hides them instead, without unmounting. */}
        {callBarKind && (
          <Box
            data-testid={callBarKind === 'dropped' ? 'realtime-voice-dropped-row' : undefined}
            sx={{ width: '100%', mb: callOwnsRow ? 0 : 1 }}
          >
            <RealtimeVoiceCallBar
              currentSessionId={currentSessionId}
              text={chatInputValue}
              onTextSent={() => setChatInputValue('')}
            />
          </Box>
        )}
        <Box
          className="session-bottom-actions-row"
          sx={{ display: callOwnsRow ? 'none' : 'flex', alignItems: 'center', width: '100%' }}
        >
          <Box
            className="session-bottom-actions-inner"
            sx={{
              width: '100%',
            }}
          >
            <Box
              className="session-bottom-actions"
              data-testid="session-bottom-actions"
              sx={{
                display: 'flex',
                flexDirection: 'row',
                alignItems: 'center',
                gap: isMobile ? '12px' : '10px',
              }}
            >
              {canAttachFiles && (
                <AttachFileButton
                  onUploadFromComputer={toggleFileUpload}
                  onAddFromGoogleDrive={fabFile => {
                    const newWorkBenchFiles = [...workBenchFiles, fabFile];
                    setWorkBenchFiles(currentSessionId ?? '', newWorkBenchFiles);
                    if (currentSession) {
                      const knowledgeIds = newWorkBenchFiles.map(f => f.id);
                      setCurrentSession({ ...currentSession, knowledgeIds });
                    }
                  }}
                  onAddFromFileBrowser={() => setFileBrowserOpen(true)}
                  attachScopeMode={attachScopeMode}
                  onAttachScopeModeChange={setAttachScopeMode}
                  totalFilesCount={totalFilesCount}
                  agentModeDisabled={submitting}
                />
              )}

              <TemporaryChatSwitch />

              {/* In a collapsed row, while dictating or on a Voice v2 call, the voice status pill takes
                  this space (it stretches, see VoiceStatusPill), so the row keeps its width and nothing
                  shifts. Hidden, not unmounted: remounting would re-run its model hydration. */}
              <Box sx={{ display: stretchVoice ? 'none' : 'contents' }}>
                <AdvancedAISettings
                  stream={stream}
                  setStream={setStream}
                  spokenWords={spokenWords}
                  setSpokenWords={setSpokenWords}
                  onRollDice={rollRandomDice}
                  currentSession={currentSession}
                  onCompactChange={setRowCompact}
                />
              </Box>

              {/* Action buttons: Rephrase, Voice Record, Stop/Send. Once there is text, Rephrase takes
                  the dictation mic's place beside Send, on phones too. */}
              {!stretchVoice && chatInputValue && chatInputValue.trim() !== '' && (
                <RephraseButton
                  currentText={chatInputValue}
                  onRephrase={text => {
                    setChatInputValue(text);
                  }}
                  onSuccess={() => {
                    setRephraseGlow(true);
                    setTimeout(() => setRephraseGlow(false), 900);
                  }}
                  disabled={!chatInputValue || submitting}
                />
              )}
              {/* Voice record button is the default action when the composer is
                  empty. Once the user types, it's replaced by the send button
                  (see the send/stop block below). Also hidden when a voice
                  session is active.

                  `|| recording` keeps the button mounted while a recording is
                  in progress even if the user types - unmounting mid-recording
                  would orphan the live MediaStream (mic stays on) and strand the
                  Confirm button with a null ref. The button disappears once
                  recording ends. Hidden too while a Voice v2 call is up: the call's own
                  status pill and end button take the spot. */}
              {!(isVoiceSessionEnabled && (voiceEngine.isActive || VOICE_DEBUG_STATE)) &&
                (!voiceCallActive || recording) &&
                (!chatInputValue || chatInputValue.trim() === '' || recording) && (
                  <VoiceRecordButton
                    ref={voiceRecordRef}
                    stretch={stretchVoice}
                    onRecordingStart={() => setRecording(true)}
                    onRecordingError={() => setRecording(false)}
                    onRecordingEnd={async (prompt: string) => {
                      setRecording(false);
                      // Keep the transcript rather than drop it when a send isn't allowed yet,
                      // after whatever is already in the composer (SyncValuePlugin mirrors the
                      // store into the editor, as for a rephrase).
                      const gate = voiceSendGateRef.current;
                      if (gate.reason) {
                        const existing = useChatInput.getState().chatInputValue;
                        setChatInputValue(appendTranscript(existing, prompt));
                        gate.onBlocked(gate.reason);
                        return;
                      }
                      await handleSendClick(prompt);
                    }}
                    disabled={creditsBlocked}
                  />
                )}
              {/* Voice v2 - model-agnostic conversational voice (ElevenLabs CAI).
                  Gated by voiceV2Enabled admin setting; renders nothing otherwise.
                  Hidden once the composer has text so only the send button shows, and while a
                  prompt is being dictated so only the recording and its confirm button show, and while
                  the Temporary chat switch is on and no call is live. */}
              {!recording &&
                (!temporaryChatOn || voiceCallActive) &&
                (!chatInputValue || chatInputValue.trim() === '') && (
                  <>
                    {realtimeVoiceEnabled ? (
                      <RealtimeVoiceButton currentSessionId={currentSessionId} />
                    ) : (
                      <ConversationalVoiceButton
                        currentSessionId={currentSessionId}
                        reasoningModelId={model}
                        stretch={stretchVoice}
                      />
                    )}
                  </>
                )}
              {shouldShowStopButton ? (
                <Tooltip title="Stop Generation">
                  <Button
                    sx={{
                      borderRadius: '6px',
                      height: '32px',
                      width: '32px',
                      padding: 0,
                      bgcolor: 'danger.500',
                      '&:hover': {
                        bgcolor: 'danger.600',
                      },
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                    variant="solid"
                    color="danger"
                    size="sm"
                    disabled={stoppingMessage}
                    onClick={handleStopMessage}
                    data-testid="stop-generation-btn"
                  >
                    {stoppingMessage ? <CircularProgress size="sm" /> : <StopCircleSharp />}
                  </Button>
                </Tooltip>
              ) : isVoiceSessionEnabled && (voiceEngine.isActive || VOICE_DEBUG_STATE) ? (
                /* Voice session active: show controls strip inline where buttons were */
                <VoiceControlsStrip engine={voiceEngine} />
              ) : (
                <>
                  {/* Voice not active: show voice-chat-button or send button */}
                  {recording ? (
                    /* Recording active: confirm button to stop & submit transcription */
                    <Tooltip title="Confirm recording" placement="top">
                      <Button
                        sx={theme => ({
                          borderRadius: '6px',
                          paddingBlock: '0px',
                          ...fixedIconSize,
                          ...composerActionDarkFill(theme),
                        })}
                        variant="solid"
                        color="primary"
                        size="md"
                        onClick={() => voiceRecordRef.current?.confirmRecording()}
                        data-testid="voice-record-confirm-btn"
                      >
                        <Check sx={{ width: '18px', height: '18px' }} />
                      </Button>
                    </Tooltip>
                  ) : isVoiceSessionEnabled && !temporaryChatOn && (!chatInputValue || chatInputValue.trim() === '') ? (
                    <VoiceInlineButton
                      engine={voiceEngine}
                      onOpenDebugPanel={() => setDebugDrawerOpen(true)}
                      fixedIconSize={fixedIconSize}
                      creditsBlocked={creditsBlocked}
                    />
                  ) : !chatInputValue ||
                    chatInputValue.trim() === '' /* Empty composer: no send button - the voice record button
                       above serves as the default action. */ ? null : (
                    <Tooltip
                      title={
                        sendBlockedLabel ??
                        (pendingAutoSubmitGoal ? t('session.preparingQuest') : t('session.sendMessage'))
                      }
                      placement="top"
                    >
                      {/* A disabled button fires no pointer events, so the tooltip hangs off this wrapper. */}
                      <span
                        data-testid="send-message-btn-wrapper"
                        data-blocked-reason={sendBlockedReason ?? undefined}
                        style={{ display: 'inline-flex' }}
                      >
                        <Button
                          sx={theme => ({
                            borderRadius: '6px',
                            paddingBlock: '0px',
                            ...fixedIconSize,
                            ...composerActionDarkFill(theme),
                          })}
                          variant="solid"
                          color="primary"
                          disabled={!!sendBlockedReason || !chatInputValue || chatInputValue.trim() === ''}
                          size="md"
                          onClick={async () => await handleSendClick()}
                          aria-label={t('session.sendMessage')}
                          data-testid="send-message-btn"
                        >
                          {submitting || pendingAutoSubmitGoal || isModelsLoading ? (
                            <CircularProgress data-testid="session-send-progress" />
                          ) : (
                            <Box
                              sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                              data-testid="session-send-icon-wrapper"
                            >
                              <SendIcon sx={{ width: '13px', height: '13px' }} />
                            </Box>
                          )}
                        </Button>
                      </span>
                    </Tooltip>
                  )}
                </>
              )}
            </Box>
          </Box>
        </Box>
      </Box>
    </Stack>
  );
}
