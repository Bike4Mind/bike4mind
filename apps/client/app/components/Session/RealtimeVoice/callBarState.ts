import type { Mode } from '@elevenlabs/client';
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

export function getLiveState(p: { mode: Mode | null; muted: boolean }): LiveState {
  if (p.muted) return 'muted';
  return p.mode === 'speaking' ? 'speaking' : 'listening';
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
