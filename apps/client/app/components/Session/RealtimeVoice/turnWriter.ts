import type { VoiceTurn } from './realtimeTurns';

export type SaveTurn = (turn: VoiceTurn) => Promise<void>;

/**
 * Saves exchanges as they change. Writes for one exchange go out one at a time and each carries
 * its latest text, so a slow write can never land after a newer one and undo it; changes made
 * while a write is out are folded into a single follow-up.
 */
export function createTurnWriter(save: SaveTurn) {
  const inFlight = new Map<string, Promise<void>>();
  const next = new Map<string, VoiceTurn>();

  const run = (turn: VoiceTurn): Promise<void> => {
    const done = save(turn)
      .catch((err: unknown) => console.warn('Could not save a voice call turn', { turnId: turn.id, err }))
      .then(() => {
        const queued = next.get(turn.id);
        next.delete(turn.id);
        if (queued) return run(queued);
        inFlight.delete(turn.id);
      });
    inFlight.set(turn.id, done);
    return done;
  };

  return {
    write(turn: VoiceTurn): void {
      if (inFlight.has(turn.id)) next.set(turn.id, turn);
      else void run(turn);
    },
    /** Resolves once every write issued so far has settled. */
    settled(): Promise<void> {
      return Promise.all(inFlight.values()).then(() => undefined);
    },
  };
}
