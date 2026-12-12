import type { Mode } from '@elevenlabs/client';
import type { GlowState } from './RealtimeVoiceGlow';
import type { RealtimeVoicePhase } from './useRealtimeVoice';

export type CallBarKind = 'connecting' | 'live' | 'dropped';
export type LiveState = 'listening' | 'speaking' | 'muted';

export function getCallBarKind(phase: RealtimeVoicePhase, dropped: boolean): CallBarKind | null {
  switch (phase) {
    case 'connecting':
      return 'connecting';
    case 'connected':
      return 'live';
    case 'error':
      return dropped ? 'dropped' : null;
    default:
      return null;
  }
}

/**
 * On <html> while the phone call dock is up. The composer hides on it in CSS (SessionBottom), so
 * the tap that starts a call does not wait for the composer to re-render before anything moves.
 */
export const CALL_DOCK_ATTR = 'data-realtime-voice-dock';

/** The call as the composer bar shows it. Nothing on phones: there the call dock (RealtimeVoiceDock) takes the composer's place. */
export function getComposerCallKind(
  call: { phase: RealtimeVoicePhase; dropped: boolean },
  isMobile: boolean
): CallBarKind | null {
  return isMobile ? null : getCallBarKind(call.phase, call.dropped);
}

export function getLiveState(p: { mode: Mode | null; muted: boolean }): LiveState {
  if (p.muted) return 'muted';
  return p.mode === 'speaking' ? 'speaking' : 'listening';
}

/**
 * The call as the phone dock shows it; null while there is no dock (the call is still connecting,
 * or there is none). Unlike getLiveState, a speaking agent shows over the caller's mute.
 */
export function getDockState(kind: CallBarKind | null, p: { mode: Mode | null; muted: boolean }): GlowState | null {
  if (kind === 'dropped') return 'dropped';
  if (kind !== 'live') return null;
  if (p.mode === 'speaking') return 'speaking';
  return p.muted ? 'muted' : 'listening';
}

export function formatElapsed(ms: number): string {
  const totalSeconds = Math.floor(Math.max(0, ms) / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}
