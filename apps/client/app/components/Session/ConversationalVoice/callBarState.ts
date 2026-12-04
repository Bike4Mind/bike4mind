import type { Mode } from '@elevenlabs/client';
import type { Phase } from './useConversationalVoice';

export type CallBarKind = 'connecting' | 'live' | 'reconnecting' | 'dropped';
export type LiveState = 'listening' | 'thinking' | 'speaking' | 'muted';

export function getCallBarKind(phase: Phase, dropped: boolean): CallBarKind | null {
  switch (phase) {
    case 'requesting-session':
    case 'connecting':
      return 'connecting';
    case 'connected':
      return 'live';
    case 'reconnecting':
      return 'reconnecting';
    case 'ended':
    case 'error':
      return dropped ? 'dropped' : null;
    default:
      return null;
  }
}

// The SDK only reports speaking | listening, so thinking is derived from the running turn.
export function getLiveState(p: { mode: Mode | null; isMuted: boolean; isGenerating: boolean }): LiveState {
  if (p.isMuted) return 'muted';
  if (p.mode === 'speaking') return 'speaking';
  if (p.isGenerating) return 'thinking';
  return 'listening';
}

/** The notebook's quiet line under a live call: nothing while the agent speaks. */
export function getCallStatusLine(p: { mode: Mode | null; isMuted: boolean }): string | null {
  if (p.isMuted) return 'Muted';
  return p.mode === 'speaking' ? null : 'Listening...';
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
