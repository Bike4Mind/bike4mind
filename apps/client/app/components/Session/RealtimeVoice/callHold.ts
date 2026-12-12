import { api } from '@client/app/contexts/ApiContext';
import type { ConnectTimings } from '@bike4mind/server-utils/voice/connectTimings';

// Connected-time billing reads these beats: the first marks the call connected and each one
// advances its last activity, so a tab closed mid-call is billed up to its last beat.
export const VOICE_HEARTBEAT_MS = 30_000;

// /end settles whatever hold its notebook has open, so one landing after the next call's start
// would settle that call's hold. Starts wait for this chain.
let settled: Promise<unknown> = Promise.resolve();

/** Settles the credit hold a call opened on `sessionId`, after every settle issued before it. */
export function settleHold(sessionId: string | null): void {
  if (!sessionId) return;
  settled = settled.then(() => api.post(`/api/voice/v2/sessions/${sessionId}/end`, {})).catch(() => {});
}

/** Resolves once every settle issued so far has been answered, whatever the outcome. */
export function holdsSettled(): Promise<unknown> {
  return settled;
}

function reportActivity(sessionId: string, connectTimings?: ConnectTimings | null): void {
  const body = connectTimings ? { connectTimings } : {};
  api.post(`/api/voice/v2/sessions/${sessionId}/activity`, body).catch(() => {});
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
