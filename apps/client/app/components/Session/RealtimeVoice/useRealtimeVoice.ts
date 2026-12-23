import { create } from 'zustand';
import { Conversation } from '@elevenlabs/client';
import type { DisconnectionDetails, Mode } from '@elevenlabs/client';
import { api } from '@client/app/contexts/ApiContext';
import { useUser } from '@client/app/contexts/UserContext';
import { MAX_SESSION_SECONDS } from '@bike4mind/server-utils/voice/voiceSessionLimits';
import { muteAgentAudioElements, stopMutingLateAgentAudio } from './agentAudio';
import { callIntroNote } from './callIntro';
import { holdsSettled, settleHold, settleHoldAsPageCloses, startActivityBeats } from './callHold';
import { playEndCue, playReadyCue, primeCallCues, releaseCallCues } from './callCues';
import { callerMemoryNote, fetchCallerMemory } from './callerMemory';
import { createCallTranscript, type CallTranscript } from './callTranscript';
import { beginConnectProbe, endConnectProbe, markConnectStep, markSessionRequest } from './connectProbe';
import {
  canSwitchMidCall,
  getRealtimeVoices,
  missesVoice,
  resolveSavedVoiceId,
  stripVoiceTags,
  useRealtimeVoicePreference,
  voiceSwitchNote,
  type RealtimeVoiceOption,
} from './realtimeVoices';
import { lookUpUserData } from './userDataLookup';
import { executeVoiceTool } from '../VoiceSessionModal/voiceToolExecutor';
import { formatVoiceStartError, voiceStartErrorCode } from './voiceStartError';

interface SessionsResponse {
  sessionId: string;
  isNewSession: boolean;
  conversationToken: string;
  /** The agent accepts a voice chosen for the call. */
  voiceOverride?: boolean;
  /** Labels of the voices the agent can move to during a call. */
  liveVoiceLabels?: string[];
}

export type RealtimeVoicePhase = 'idle' | 'connecting' | 'connected' | 'error';

interface RealtimeCallState {
  /** Whether the call screen is up. It stays up after a failed call so the error can be read. */
  open: boolean;
  phase: RealtimeVoicePhase;
  /** Whether the agent is speaking or listening. */
  mode: Mode | null;
  muted: boolean;
  /** The agent's voice is silenced; its answers still arrive as text. */
  agentMuted: boolean;
  /** Whether the agent takes a voice chosen by the caller. Known once a call has been provisioned. */
  canPickVoice: boolean;
  /** Labels of the voices a live call can move to; like `canPickVoice`, known once a call has been provisioned. */
  liveVoiceLabels: readonly string[];
  /** The voice this call was started with; null is the agent's own. */
  callStartVoiceId: string | null;
  /** The voice the call speaks with: set when the caller moves the call and when the agent is heard in another. */
  callVoiceId: string | null;
  /** The notebook the call writes to; known once the call has been provisioned. */
  callSessionId: string | null;
  /** When the call went live; kept after a drop so the time it lasted can still be shown. */
  connectedAt: number | null;
  /** A live call was cut off by an error, as opposed to one that never got going. */
  dropped: boolean;
  /** The notebook the dropped call was writing to; the drop belongs to it. */
  droppedSessionId: string | null;
  errorMessage: string | null;
  /** The server's code for `errorMessage`, when it refused the start with one. */
  errorCode: string | null;
  /** The start request is out; another start is ignored until it is answered. */
  requesting: boolean;
}

interface RealtimeVoiceState extends RealtimeCallState {
  /**
   * Opens the call screen and starts a call billed to `sessionId`, or to a new notebook of its own.
   * The call's exchanges are saved to that notebook as chat messages.
   */
  start: (sessionId?: string, options?: StartOptions) => Promise<void>;
  /** Hangs up, if a call is up, and closes the call screen. */
  end: () => void;
  toggleMute: () => void;
  toggleAgentMute: () => void;
  /**
   * Silences the call both ways while a voice sample plays, and keeps the agent from starting a reply
   * over it; then restores the caller's own mutes.
   */
  setSamplePlaying: (playing: boolean) => void;
  /**
   * Moves the live call to `voiceId` from the agent's next reply. False when no call is live or the
   * agent cannot move to that voice; the voice is then the next call's.
   */
  switchVoice: (voiceId: string | null) => boolean;
  /** Says `text` to the agent as the caller. False when no call is live or the text is blank. */
  sendText: (text: string) => boolean;
  dismissDropped: () => void;
}

export interface StartOptions {
  /** Called once the server has picked the notebook; `isNew` when it made one for this call. */
  onSessionResolved?: (sessionId: string, isNew: boolean) => void;
}

type ConversationHandle = Awaited<ReturnType<typeof Conversation.startSession>>;

// Every start and every end clears these. `canPickVoice` and `liveVoiceLabels` are kept: they
// describe the agent, not one call.
const NO_CALL = {
  mode: null,
  muted: false,
  agentMuted: false,
  callStartVoiceId: null,
  callVoiceId: null,
  callSessionId: null,
  connectedAt: null,
  dropped: false,
  droppedSessionId: null,
  errorMessage: null,
  errorCode: null,
} satisfies Partial<RealtimeCallState>;

const START_GRACE_MS = 3_000;
// Each activity ping keeps the agent from starting to speak for at least 2 s.
const AGENT_HOLD_PING_MS = 1_500;
// The agent now and then answers past a voice switch; it is told again, but not forever.
const MAX_VOICE_REMINDERS = 3;

/** Where the call screen goes when the provider disconnects the call on `sessionId`. */
function afterDisconnect(
  reason: DisconnectionDetails['reason'],
  connectedAt: number | null,
  sessionId: string
): Partial<RealtimeCallState> {
  // The provider drops a call it cannot start right after connecting, and reports that as the
  // agent hanging up.
  const neverStarted = connectedAt === null || Date.now() - connectedAt < START_GRACE_MS;
  if (reason !== 'error' && !neverStarted) return { open: false, phase: 'idle', mode: null };
  return {
    phase: 'error',
    mode: null,
    dropped: !neverStarted,
    droppedSessionId: neverStarted ? null : sessionId,
    errorMessage: 'The call was disconnected.',
  };
}

// Module-level so the call outlives the toolbar button that started it.
let conversation: ConversationHandle | null = null;
// Notebook whose credit hold the live call opened; /end settles it.
let liveSessionId: string | null = null;
// The live call's transcript; it turns the provider's lines into saved exchanges.
let transcript: CallTranscript | null = null;
// Bumped by every start and every hang-up. A start and the SDK callbacks it registered act only
// while their generation is current, so a superseded call cannot touch the live one.
let generation = 0;
let stopBeats: (() => void) | null = null;
let agentHoldTimer: ReturnType<typeof setInterval> | null = null;
let voiceReminders = 0;
// The voice the caller moved the call to, until the agent is heard in it. The agent's greeting and any
// reply it gives in its own voice come first, and must not read as the call having left that voice.
let pendingVoiceId: string | null = null;
// The opening greeting is static text, so it can never carry a voice tag.
let agentHasSpoken = false;
// The voice list as the call started; a refetch mid-call must not change which tags the call knows.
let callVoices: readonly RealtimeVoiceOption[] = getRealtimeVoices();
let capTimer: ReturnType<typeof setTimeout> | null = null;

// Tools the agent declares as client tools run here, as the caller, so they are billed and rate-limited
// like any other use. A thrown error reaches the agent as a failed call it can explain.
const clientTools = {
  web_search: async (params: Record<string, unknown>): Promise<string> => {
    const outcome = await executeVoiceTool('web_search', params);
    if (!outcome.success) throw new Error(outcome.error);
    return outcome.result ?? '';
  },
  search_user_data: (params: Record<string, unknown>): Promise<string> =>
    lookUpUserData(typeof params.query === 'string' ? params.query : '', liveSessionId ?? undefined),
};

/** While held, the agent does not start speaking; a hang-up releases it. */
function holdAgent(holding: boolean): void {
  if (agentHoldTimer) clearInterval(agentHoldTimer);
  agentHoldTimer = null;
  if (!holding || !conversation) return;
  const ping = () => conversation?.sendUserActivity();
  ping();
  agentHoldTimer = setInterval(ping, AGENT_HOLD_PING_MS);
}

function silenceAgent(silent: boolean): void {
  conversation?.setVolume({ volume: silent ? 0 : 1 });
  muteAgentAudioElements(silent);
}

/** Closes the transport, stops the timers and settles the hold of whatever call is up. */
function hangUp(): void {
  stopMutingLateAgentAudio();
  generation++;
  endConnectProbe();
  transcript = null;
  stopBeats?.();
  if (capTimer) clearTimeout(capTimer);
  if (agentHoldTimer) clearInterval(agentHoldTimer);
  agentHoldTimer = null;
  stopBeats = null;
  capTimer = null;
  pendingVoiceId = null;
  agentHasSpoken = false;
  const ended = conversation;
  conversation = null;
  void ended?.endSession().catch(() => {});
  const sessionId = liveSessionId;
  liveSessionId = null;
  window.removeEventListener('pagehide', settleOnPageHide);
  settleHold(sessionId);
}

// Closing or reloading the tab runs no hang-up, so the hold is settled as the page goes.
function settleOnPageHide(): void {
  settleHoldAsPageCloses(liveSessionId);
}

function formatConnectError(err: unknown): string {
  const name = (err as { name?: string })?.name;
  if (name === 'NotAllowedError') {
    return 'Microphone access denied. Allow this site to use the microphone, then try again.';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No microphone detected.';
  if (name === 'NotReadableError') return 'The microphone is in use by another app.';
  return 'Could not connect the call. Try again.';
}

export const useRealtimeVoiceStore = create<RealtimeVoiceState>((set, get) => ({
  ...NO_CALL,
  open: false,
  phase: 'idle',
  canPickVoice: false,
  liveVoiceLabels: [],
  requesting: false,

  start: async (sessionId, options) => {
    // A second press that lands before the button re-renders.
    if (get().requesting) return;
    // Before the first await, while the click that started the call still counts as a gesture.
    primeCallCues();
    hangUp();
    beginConnectProbe();
    callVoices = getRealtimeVoices();
    const mine = generation;
    const stale = () => mine !== generation;
    set({ ...NO_CALL, open: true, phase: 'connecting', requesting: true });

    let memory: Promise<string[]> | null = null;
    let memorySent = false;
    let savedVoiceApplied = false;
    // Called when the call connects and when its handle arrives: the facts go out after the last of the three.
    const sendMemory = () =>
      void memory?.then(facts => {
        if (stale() || memorySent || !conversation || get().phase !== 'connected') return;
        const note = callerMemoryNote(facts);
        if (!note) return;
        memorySent = true;
        conversation.sendContextualUpdate(note);
        // The note lands after the saved voice was applied; repeat the voice so it stays the most recent instruction.
        const { callVoiceId, callStartVoiceId } = get();
        const voice = savedVoiceApplied && callVoices.find(option => option.id === callVoiceId);
        if (voice) conversation.sendContextualUpdate(voiceSwitchNote(voice, callStartVoiceId));
      });

    let boot: SessionsResponse;
    try {
      await holdsSettled();
      if (stale()) return;
      markConnectStep('settled');
      const starting = api.post<SessionsResponse>('/api/voice/realtime/sessions', {
        sessionId,
      });
      // Out right behind the start request and read while the call connects; nothing waits for it.
      memory = fetchCallerMemory(sessionId);
      boot = (await starting).data;
    } catch (err) {
      if (stale()) return;
      endConnectProbe();
      set({
        phase: 'error',
        errorMessage: formatVoiceStartError(err),
        errorCode: voiceStartErrorCode(err),
        requesting: false,
      });
      return;
    }
    // Hung up while the request was out: the hold it opened still has to be settled.
    if (stale()) {
      settleHold(boot.sessionId);
      return;
    }
    markConnectStep('session');
    set({ requesting: false });
    liveSessionId = boot.sessionId;
    transcript = createCallTranscript(boot.sessionId);
    options?.onSessionResolved?.(boot.sessionId, boot.isNewSession);
    // Every call opens in the agent's own voice; the caller's saved voice is applied once the call is live.
    const savedVoiceId = resolveSavedVoiceId(useUser.getState().currentUser?.preferredRealtimeVoice, callVoices);
    useRealtimeVoicePreference.getState().setVoiceId(savedVoiceId);
    set({
      canPickVoice: boot.voiceOverride === true,
      liveVoiceLabels: boot.liveVoiceLabels ?? [],
      callStartVoiceId: null,
      callVoiceId: null,
      callSessionId: boot.sessionId,
    });
    voiceReminders = 0;
    pendingVoiceId = null;
    agentHasSpoken = false;
    window.addEventListener('pagehide', settleOnPageHide);

    // The SDK reports the connect before startSession resolves with the handle, so the call is set up
    // for the voice and the names on whichever of the two comes second. A reconnect after a network blip
    // must not repeat it.
    let savedVoiceTried = false;
    const applySavedVoice = () => {
      if (savedVoiceTried || get().phase !== 'connected' || !conversation) return;
      savedVoiceTried = true;
      if (!savedVoiceId) return;
      // The picker must not show a voice this call is not using.
      const applied = get().canPickVoice && get().switchVoice(savedVoiceId);
      savedVoiceApplied = applied;
      if (!applied) useRealtimeVoicePreference.getState().setVoiceId(null);
    };
    // Sent before the saved voice so the voice instruction stays the most recent one.
    let introTried = false;
    const applyCallIntro = () => {
      if (introTried || get().phase !== 'connected' || !conversation) return;
      introTried = true;
      const user = useUser.getState().currentUser;
      const note = callIntroNote({ assistantName: user?.assistantName, userName: user?.username });
      if (note) conversation.sendContextualUpdate(note);
    };
    const applyCallSetup = () => {
      applyCallIntro();
      applySavedVoice();
      sendMemory();
    };

    try {
      const started = await Conversation.startSession({
        conversationToken: boot.conversationToken,
        connectionType: 'webrtc',
        // The agent marks its tone with tags such as [friendly]; they are for the voice, not for reading.
        stripAudioTags: true,
        clientTools,
        onConnect: () => {
          if (stale()) return;
          set({ phase: 'connected', connectedAt: Date.now() });
          markConnectStep('connected');
          // Read only now: the browser files a request's timing a while after its response is handled.
          markSessionRequest('/api/voice/realtime/sessions');
          // The SDK connects again after a network blip; the call keeps its first beats and time limit.
          stopBeats ??= startActivityBeats(boot.sessionId, endConnectProbe());
          // The hold covers a call this long and no longer.
          capTimer ??= setTimeout(() => get().end(), MAX_SESSION_SECONDS * 1000);
          applyCallSetup();
          // Last, so a sound that fails to play cannot cut the connect handling short.
          playReadyCue();
        },
        onDisconnect: details => {
          if (stale()) return;
          hangUp();
          set(afterDisconnect(details.reason, get().connectedAt, boot.sessionId));
        },
        onMessage: ({ source, message }) => {
          if (stale()) return;
          const text = source === 'user' ? message.trim() : stripVoiceTags(message, callVoices);
          if (!text) return;
          // The provider reports a silence that prompts the agent to check in as a caller line of dots.
          if (source === 'user' && /^[.\u2026]+$/.test(text)) transcript?.pause();
          else if (source === 'user') transcript?.user(text);
          else {
            transcript?.agent(text);
            const greeting = !agentHasSpoken;
            agentHasSpoken = true;
            const { callVoiceId, callStartVoiceId } = get();
            const voice = callVoices.find(option => option.id === callVoiceId);
            if (
              !greeting &&
              voice &&
              voiceReminders < MAX_VOICE_REMINDERS &&
              missesVoice(message, voice.id, callStartVoiceId, callVoices)
            ) {
              voiceReminders += 1;
              conversation?.sendContextualUpdate(
                `Your last reply was not in the voice the caller chose. ${voiceSwitchNote(voice, callStartVoiceId)}`
              );
            }
          }
        },
        onAgentResponseCorrection: ({ original_agent_response, corrected_agent_response }) => {
          if (stale()) return;
          transcript?.correct(
            stripVoiceTags(original_agent_response, callVoices),
            stripVoiceTags(corrected_agent_response, callVoices)
          );
        },
        onAgentSpeakerChange: speakerVoiceId => {
          if (stale()) return;
          // A voice off the list is the one the agent is set up with.
          const known = callVoices.some(voice => voice.id === speakerVoiceId);
          if (!known && pendingVoiceId !== null) return;
          if (speakerVoiceId === pendingVoiceId) pendingVoiceId = null;
          set({ callVoiceId: known ? speakerVoiceId : null });
        },
        onModeChange: ({ mode }) => {
          if (!stale()) set({ mode });
        },
      });
      // Hung up while connecting: hangUp() had no handle to close then.
      if (stale()) {
        void started.endSession().catch(() => {});
        return;
      }
      conversation = started;
      applyCallSetup();
    } catch (err) {
      if (stale()) return;
      hangUp();
      set({ phase: 'error', mode: null, errorMessage: formatConnectError(err) });
    }
  },

  end: () => {
    hangUp();
    set({ ...NO_CALL, open: false, phase: 'idle', requesting: false });
  },

  toggleMute: () => {
    if (!conversation) return;
    const muted = !get().muted;
    conversation.setMicMuted(muted);
    set({ muted });
  },

  toggleAgentMute: () => {
    if (!conversation) return;
    const agentMuted = !get().agentMuted;
    silenceAgent(agentMuted);
    set({ agentMuted });
  },

  setSamplePlaying: playing => {
    if (!conversation) return;
    conversation.setMicMuted(playing || get().muted);
    silenceAgent(playing || get().agentMuted);
    holdAgent(playing);
  },

  switchVoice: voiceId => {
    const { phase, callStartVoiceId, callVoiceId, liveVoiceLabels } = get();
    const voice = callVoices.find(option => option.id === voiceId);
    if (phase !== 'connected' || !conversation || !voice) return false;
    if (!canSwitchMidCall(voice.id, callStartVoiceId, liveVoiceLabels, callVoices)) return false;
    pendingVoiceId = voice.id === callStartVoiceId ? null : voice.id;
    if (voice.id !== callVoiceId) {
      conversation.sendContextualUpdate(voiceSwitchNote(voice, callStartVoiceId));
      voiceReminders = 0;
      set({ callVoiceId: voice.id });
    }
    return true;
  },

  sendText: text => {
    const trimmed = text.trim();
    if (get().phase !== 'connected' || !conversation || !trimmed) return false;
    conversation.sendUserMessage(trimmed);
    // The provider does not echo typed text back as a caller line.
    transcript?.user(trimmed);
    return true;
  },

  dismissDropped: () => set({ dropped: false, droppedSessionId: null }),
}));

export const isRealtimeCallActive = (phase: RealtimeVoicePhase): boolean =>
  phase === 'connecting' || phase === 'connected';

// Every way a call stops (hang-up, the agent ending it, an error) leaves the active phases here.
useRealtimeVoiceStore.subscribe((state, previous) => {
  if (!isRealtimeCallActive(previous.phase) || isRealtimeCallActive(state.phase)) return;
  // A call that never went live had no ready cue to pair with.
  if (previous.connectedAt !== null) playEndCue();
  else releaseCallCues();
});

/** 0..1 loudness of the caller's microphone or of the agent's voice; 0 when no call is up. */
export const getRealtimeCallVolume = (source: 'input' | 'output'): number => {
  if (!conversation) return 0;
  return source === 'input' ? conversation.getInputVolume() : conversation.getOutputVolume();
};
