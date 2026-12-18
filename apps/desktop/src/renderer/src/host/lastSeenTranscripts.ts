import type { ChatMessage, ChatSession } from '@shared/chat';

/** A remote session as this window last showed it. */
export type LastSeenTranscript = { hostId: string; session: ChatSession; messages: readonly ChatMessage[] };

/**
 * The transcript of each recently shown remote session, so one opened again while its host is not
 * connected can still be read. Memory only, never storage: it holds what this window already put
 * on screen and ends with it, so nothing a remote host served is written to this machine's disk.
 * The local host is always there to ask, so its sessions are not kept.
 */
export type LastSeenTranscripts = {
  remember(transcript: LastSeenTranscript): void;
  recall(sessionId: string): LastSeenTranscript | null;
  forgetHost(hostId: string): void;
};

/** Enough to switch between a handful of sessions; the least recently shown drop off first. */
export const LAST_SEEN_TRANSCRIPT_LIMIT = 10;

export function createLastSeenTranscripts(limit: number = LAST_SEEN_TRANSCRIPT_LIMIT): LastSeenTranscripts {
  // Insertion order is recency: remember() moves a session to the end.
  const transcripts = new Map<string, LastSeenTranscript>();
  return {
    remember(transcript) {
      const { id } = transcript.session;
      transcripts.delete(id);
      transcripts.set(id, transcript);
      for (const oldest of transcripts.keys()) {
        if (transcripts.size <= limit) break;
        transcripts.delete(oldest);
      }
    },
    recall: sessionId => transcripts.get(sessionId) ?? null,
    forgetHost(hostId) {
      for (const [sessionId, transcript] of transcripts) {
        if (transcript.hostId === hostId) transcripts.delete(sessionId);
      }
    },
  };
}

export const lastSeenTranscripts: LastSeenTranscripts = createLastSeenTranscripts();
