import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '@client/app/contexts/ApiContext';
import { useUser } from '@client/app/contexts/UserContext';
import { useGetSettingsValue } from '@client/app/hooks/data/settings';
import { useIsMobile } from '@client/app/hooks/useIsMobile';
import { CALL_DOCK_ATTR, getCallBarKind, getDockState } from './callBarState';
import { getPreferredVoiceId, useRealtimeVoicePreference, type RealtimeVoiceOption } from './realtimeVoices';
import { DOCK_EXIT_MS, RealtimeVoiceDockView, type RealtimeVoiceDockViewProps } from './RealtimeVoiceDockView';
import { usePresence } from './usePresence';
import { useRealtimeVoiceStore } from './useRealtimeVoice';
import { useCallElapsed } from './useCallElapsed';
import { useStartRealtimeCall } from './useStartRealtimeCall';
import { useRealtimeVoices } from './useRealtimeVoices';

type CallLook = Pick<RealtimeVoiceDockViewProps, 'state' | 'micMuted' | 'agentMuted' | 'elapsed'>;

const sameLook = (a: CallLook, b: CallLook) =>
  a.state === b.state && a.micMuted === b.micMuted && a.agentMuted === b.agentMuted && a.elapsed === b.elapsed;

// A swipe can rest on a card for a moment on its way past; only a pick that stays this long moves the call,
// since a run of switches in a row leaves the agent unsure which voice to use.
const VOICE_SWITCH_SETTLE_MS = 1_000;

// The pick last sent while its save is in flight: the user record only changes once a save lands, so a quick
// second pick would compare against the old value and be skipped as unchanged.
let lastRequested: { id: string | null } | null = null;
// Bumped by every save. Only the latest one may touch the user record or the marker, so an older response
// that lands late cannot restore an older pick.
let saveSeq = 0;

/** Forgets the saves in flight, so a response still on its way is ignored. For tests. */
export function resetRealtimeVoiceSaves(): void {
  lastRequested = null;
  saveSeq++;
}

// Saved in the background: a failed save must not hold up or interrupt the call.
async function saveRealtimeVoice(id: string | null): Promise<void> {
  const { currentUser, setCurrentUser } = useUser.getState();
  if (!currentUser) return;
  const saved = lastRequested ? lastRequested.id : (currentUser.preferredRealtimeVoice ?? null);
  if (saved === id) return;
  lastRequested = { id };
  const seq = ++saveSeq;
  try {
    const response = await api.put(`/api/users/${currentUser.id}/update`, { preferredRealtimeVoice: id });
    if (seq === saveSeq) setCurrentUser(response.data);
  } catch (error) {
    console.error('Failed to save live call voice:', error);
  } finally {
    // Settled: the user record is the truth again, and a failed pick can be tried again.
    if (seq === saveSeq) lastRequested = null;
  }
}

const Dock: React.FC<{ voices: readonly RealtimeVoiceOption[] }> = ({ voices }) => {
  const phase = useRealtimeVoiceStore(s => s.phase);
  const dropped = useRealtimeVoiceStore(s => s.dropped);
  const droppedSessionId = useRealtimeVoiceStore(s => s.droppedSessionId);
  const mode = useRealtimeVoiceStore(s => s.mode);
  const micMuted = useRealtimeVoiceStore(s => s.muted);
  const agentMuted = useRealtimeVoiceStore(s => s.agentMuted);
  const canPickVoice = useRealtimeVoiceStore(s => s.canPickVoice);
  const switchVoice = useRealtimeVoiceStore(s => s.switchVoice);
  const connectedAt = useRealtimeVoiceStore(s => s.connectedAt);
  const toggleMute = useRealtimeVoiceStore(s => s.toggleMute);
  const toggleAgentMute = useRealtimeVoiceStore(s => s.toggleAgentMute);
  const end = useRealtimeVoiceStore(s => s.end);
  const dismissDropped = useRealtimeVoiceStore(s => s.dismissDropped);
  const setSamplePlaying = useRealtimeVoiceStore(s => s.setSamplePlaying);
  // Subscribed so a pick re-renders; the id itself is read through the list check.
  useRealtimeVoicePreference(s => s.voiceId);
  const setVoiceId = useRealtimeVoicePreference(s => s.setVoiceId);
  const { startCall, creditsModal } = useStartRealtimeCall(droppedSessionId);
  const switchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const switchVoiceNow = (id: string | null) => {
    if (switchTimerRef.current) clearTimeout(switchTimerRef.current);
    switchTimerRef.current = null;
    if (switchVoice(id)) void saveRealtimeVoice(id);
  };
  useEffect(
    () => () => {
      if (switchTimerRef.current) clearTimeout(switchTimerRef.current);
    },
    []
  );

  // While connecting the composer stays and the start button spins; the dock comes once the call is live.
  const kind = getCallBarKind(phase, dropped);
  const state = getDockState(kind, { mode, muted: micMuted });
  const shown = state !== null;
  const elapsed = useCallElapsed(kind, connectedAt) || '00:00';
  const { mounted, visible } = usePresence(shown, DOCK_EXIT_MS, opening => {
    document.documentElement.toggleAttribute(CALL_DOCK_ATTR, opening);
    // Puts the keyboard away: the composer it belongs to is leaving.
    if (opening && document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  useEffect(() => () => document.documentElement.removeAttribute(CALL_DOCK_ATTR), []);

  const current: CallLook | null = state && { state, micMuted, agentMuted, elapsed };
  // The store resets the moment a call ends; the closing transition still shows its last look.
  const [lastLook, setLastLook] = useState(current);
  if (current && (!lastLook || !sameLook(current, lastLook))) setLastLook(current);
  const look = current ?? lastLook;

  return (
    <>
      {mounted &&
        look &&
        createPortal(
          <RealtimeVoiceDockView
            {...look}
            visible={visible}
            onToggleMic={toggleMute}
            onToggleAgent={toggleAgentMute}
            onEnd={end}
            onCallAgain={startCall}
            onDismiss={dismissDropped}
            voice={
              canPickVoice
                ? {
                    options: voices,
                    selectedId: getPreferredVoiceId(voices),
                    onSelect: id => {
                      setVoiceId(id);
                      if (switchTimerRef.current) clearTimeout(switchTimerRef.current);
                      switchTimerRef.current = setTimeout(() => switchVoiceNow(id), VOICE_SWITCH_SETTLE_MS);
                    },
                    onPickerOpenChange: open => {
                      if (!open) switchVoiceNow(getPreferredVoiceId(voices));
                    },
                    onSamplePlaying: setSamplePlaying,
                  }
                : undefined
            }
          />,
          document.body
        )}
      {creditsModal}
    </>
  );
};

/**
 * On phones a realtime call's controls stand where the composer was; the composer steps aside for
 * them (SessionBottom) and the chat stays. Wider screens keep the call in the composer bar.
 */
export const RealtimeVoiceDock: React.FC = () => {
  const enabled = !!useGetSettingsValue('voiceRealtimeEnabled');
  const isMobile = useIsMobile();
  // Here rather than in Dock: this mounts on every screen size, so a call started from the composer bar
  // also starts with the server's list.
  const voices = useRealtimeVoices();
  return enabled && isMobile ? <Dock voices={voices} /> : null;
};
