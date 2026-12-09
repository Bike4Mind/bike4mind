import { z } from 'zod';

/*
 * A durable record of the one reply each session has in flight, so a host that starts after a
 * crash knows which turns it stopped under from the turn's own state rather than from what the
 * transcript happens to end with (a turn an app notice started ends on that notice).
 *
 * ChatService writes the marker before a turn stores anything and removes it only after the
 * turn's final state is stored (startReply, runReply); SessionStore keeps it at
 * `<scope>/.turns/<session id>.json`; the startup sweep (host/recovery/startupSweep) reads it.
 * A session has at most one reply in flight (ChatService.active is keyed by session), so one
 * file per session holds all of it.
 */

export const turnMarkerSchema = z.object({
  /** The message the reply in flight will be stored under; it moves on with each mid-turn message. */
  replyId: z.string().min(1),
  startedAt: z.string(),
});

export type TurnMarker = z.infer<typeof turnMarkerSchema>;

/** Null for a marker that cannot be read: the sweep takes that as a reply in flight it cannot name. */
export function readTurnMarker(text: string): TurnMarker | null {
  try {
    const parsed = turnMarkerSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export interface TurnMarkerStore {
  writeTurnMarker(sessionId: string, text: string): Promise<void>;
  deleteTurnMarker(sessionId: string): Promise<void>;
}

/**
 * Orders each session's marker writes and deletes, so a turn's removal can never land after the
 * next turn's write. A failure is logged and never fails the turn: a missing marker leaves the
 * session to the sweep's last-message fallback.
 */
export class TurnMarkers {
  private readonly chains = new Map<string, Promise<void>>();

  constructor(
    private readonly store: TurnMarkerStore,
    private readonly logger: { warn(message: string): void }
  ) {}

  start(sessionId: string, marker: TurnMarker): void {
    this.enqueue(sessionId, () => this.store.writeTurnMarker(sessionId, JSON.stringify(marker)), 'write');
  }

  end(sessionId: string): void {
    this.enqueue(sessionId, () => this.store.deleteTurnMarker(sessionId), 'remove');
  }

  /** Resolves once every write and delete queued so far for the session has finished. */
  written(sessionId: string): Promise<void> {
    return this.chains.get(sessionId) ?? Promise.resolve();
  }

  private enqueue(sessionId: string, operation: () => Promise<void>, verb: string): void {
    const next = this.written(sessionId)
      .then(operation)
      .catch(error => this.logger.warn(`CHAT: could not ${verb} the turn marker for ${sessionId}: ${String(error)}`));
    this.chains.set(sessionId, next);
    void next.then(() => {
      if (this.chains.get(sessionId) === next) this.chains.delete(sessionId);
    });
  }
}
