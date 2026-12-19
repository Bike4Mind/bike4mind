import { api } from '@client/app/contexts/ApiContext';
import { useAccessToken } from '@client/app/hooks/useAccessToken';
import type { ConnectTimings } from '@bike4mind/server-utils/voice/connectTimings';

// Each beat advances the call's last activity, so a call nobody ends (a crash) is billed up to its
// last beat by the stale-hold sweep.
export const VOICE_HEARTBEAT_MS = 30_000;

// /end settles whatever hold its notebook has open, so one landing after the next call's start
// would settle that call's hold. Starts wait for this chain.
let settled: Promise<unknown> = Promise.resolve();

// The last activity beat sent; a settle waits for it, so a connect report still in flight when the
// call ends lands before /end claims the hold and is billed from.
let lastBeat: Promise<unknown> = Promise.resolve();

/** Settles the credit hold a call opened on `sessionId`, after every settle issued before it. */
export function settleHold(sessionId: string | null): void {
  if (!sessionId) return;
  const beat = lastBeat;
  settled = settled
    .then(() => beat)
    .then(() => api.post(`/api/voice/v2/sessions/${sessionId}/end`, {}))
    .catch((err: unknown) => console.warn('Could not settle the voice call hold', { sessionId, err }));
}

/**
 * Settles the hold on `sessionId` with a request the browser finishes after the page is gone. It
 * cannot refresh an expired token; the stale-hold sweep settles the hold if this one is refused.
 */
export function settleHoldAsPageCloses(sessionId: string | null): void {
  if (!sessionId) return;
  const token = useAccessToken.getState().accessToken;
  try {
    void fetch(`/api/voice/v2/sessions/${encodeURIComponent(sessionId)}/end`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: '{}',
      credentials: 'same-origin',
      keepalive: true,
    }).catch(() => {});
  } catch {
    // A browser without keepalive leaves the hold to the sweep.
  }
}

/** Resolves once every settle issued so far has been answered, whatever the outcome. */
export function holdsSettled(): Promise<unknown> {
  return settled;
}

function reportActivity(sessionId: string, connectTimings?: ConnectTimings | null): void {
  const body = connectTimings ? { connectTimings } : {};
  lastBeat = api
    .post(`/api/voice/v2/sessions/${sessionId}/activity`, body)
    .catch((err: unknown) => console.warn('Could not report voice call activity', { sessionId, err }));
}

/**
 * Reports the call on `sessionId` connected, with how long connecting took, then beats until the
 * returned function is called.
 */
export function startActivityBeats(sessionId: string, connectTimings: ConnectTimings | null): () => void {
  reportActivity(sessionId, connectTimings);
  const timer = setInterval(() => reportActivity(sessionId), VOICE_HEARTBEAT_MS);
  return () => clearInterval(timer);
}
