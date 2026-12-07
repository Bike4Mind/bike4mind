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

export interface ComposerFrame {
  borderColor: string;
  boxShadow: string;
}

// Constants, so a store selector returning one keeps a stable reference.
const LISTENING_FRAME: ComposerFrame = {
  borderColor: 'oklch(0.6 0.14 248 / 0.7)',
  boxShadow: '0 0 0 4px oklch(0.6 0.14 248 / 0.14)',
};
const SPEAKING_FRAME: ComposerFrame = {
  borderColor: 'oklch(0.7 0.11 192 / 0.6)',
  boxShadow: '0 0 0 4px oklch(0.7 0.11 192 / 0.12)',
};
const RECONNECTING_FRAME: ComposerFrame = { borderColor: 'oklch(0.8 0.14 75 / 0.45)', boxShadow: 'none' };
const DROPPED_FRAME: ComposerFrame = { borderColor: 'rgba(248, 113, 113, 0.4)', boxShadow: 'none' };

/** Tints the whole composer frame for the call state; null keeps the default frame. */
export function getComposerFrame(kind: CallBarKind | null, liveState: LiveState): ComposerFrame | null {
  if (kind === 'live' && liveState === 'listening') return LISTENING_FRAME;
  if (kind === 'live' && liveState === 'speaking') return SPEAKING_FRAME;
  if (kind === 'reconnecting') return RECONNECTING_FRAME;
  if (kind === 'dropped') return DROPPED_FRAME;
  return null;
}
