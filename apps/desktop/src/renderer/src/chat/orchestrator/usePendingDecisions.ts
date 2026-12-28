import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChatHeldRelay, ChatMessage, ChatStreamEvent } from '@shared/chat';
import { pendingCallsIn } from '@shared/needsYou';
import { pendingDecisionsOf, type PendingDecision, type SessionDecisionSource } from '@shared/pendingDecisions';
import { hostChat } from '../../host/hostChat';
import { useSessionsEvents } from '../../host/useSessionEvents';

/** The least a session has to say about itself for its pending decisions to be found. */
export type DecisionSession = SessionDecisionSource['session'] & {
  /** Something may be open behind it; the transcript of any other session is never read. */
  waiting: boolean;
  /** Its transcript is read again when this changes. */
  refreshKey: string;
  processing?: boolean;
};

/** One session's transcript and held list, with the refreshKey it was read under. */
type LoadedSource = { key: string; messages: readonly ChatMessage[]; held: readonly ChatHeldRelay[] };
type ReadError = { message: string; key: string };
type Waiting = ReadonlyArray<readonly [id: string, key: string]>;
/** The latest read of a session; an answer to an older ticket is ignored. */
type Read = { key: string; ticket: number; settled: boolean; again: boolean };

export interface PendingDecisions {
  /** Each session with something open, in input order. */
  byId: ReadonlyMap<string, PendingDecision[]>;
  /** Why each waiting session's last read failed. */
  errors: ReadonlyMap<string, string>;
  /**
   * Waiting sessions with no successful read under their current key yet (still reading, or the read
   * failed), so a decision missing from `byId` for one of them is unknown, not resolved (see useAnsweredElsewhere).
   */
  unsettled: ReadonlySet<string>;
  /** Read one session, or all of them, again now, after a resolve that may have left nothing to refetch on. */
  refresh(sessionId?: string): void;
}

async function loadSource(id: string, key: string): Promise<LoadedSource> {
  const [session, held] = await Promise.all([hostChat.getSession(id, false), window.b4m.chat.getHeldRelays(id)]);
  return { key, messages: session?.messages ?? [], held };
}

function parseWaiting(serialized: string): Waiting {
  const parsed: unknown = JSON.parse(serialized);
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((entry: unknown) =>
    Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string'
      ? [[entry[0], entry[1]] as const]
      : []
  );
}

/** Whether `event` can add or settle a request; `known` is absent while the session is still being read. */
function movesRequests(event: ChatStreamEvent, known: LoadedSource | undefined): boolean {
  switch (event.type) {
    case 'held-relays':
    case 'done':
    case 'error':
      return true;
    case 'tool-start':
    case 'tool-end':
      return (
        event.call.status === 'awaiting-approval' ||
        !known ||
        pendingCallsIn(known.messages).some(call => call.id === event.call.id)
      );
    default:
      return false;
  }
}

/**
 * Every pending decision across `sessions`. A task question comes from the session's own summary;
 * approvals, held relays and the last turn need its transcript and held list, which are read only for
 * waiting sessions, each on its own, and again whenever its key changes or an event moves a request.
 *
 * A session being re-read shows nothing meanwhile, unless `keepWhileReading`: its last known decisions
 * then stay up, so an answer being filled in is not unmounted.
 */
export function usePendingDecisions(
  sessions: readonly DecisionSession[],
  { keepWhileReading = false }: { keepWhileReading?: boolean } = {}
): PendingDecisions {
  const [loaded, setLoaded] = useState<ReadonlyMap<string, LoadedSource>>(() => new Map());
  const [failed, setFailed] = useState<ReadonlyMap<string, ReadError>>(() => new Map());
  const reads = useRef(new Map<string, Read>());
  const lastTicket = useRef(0);

  const read = useCallback((id: string, key: string) => {
    const current: Read = { key, ticket: ++lastTicket.current, settled: false, again: false };
    reads.current.set(id, current);
    const settle = (apply: () => void) => {
      if (reads.current.get(id)?.ticket !== current.ticket) return;
      current.settled = true;
      apply();
      if (current.again) read(id, key);
    };
    loadSource(id, key).then(
      source =>
        settle(() => {
          setLoaded(map => new Map(map).set(id, source));
          setFailed(map => keepOnly(map, other => other !== id));
        }),
      // The last known source is kept: its decisions stay open until a read says otherwise.
      (error: unknown) => settle(() => setFailed(map => new Map(map).set(id, { message: errorText(error), key })))
    );
  }, []);
  const refresh = useCallback(
    (sessionId?: string) => {
      for (const [id, { key }] of [...reads.current]) if (sessionId === undefined || sessionId === id) read(id, key);
    },
    [read]
  );

  // Serialized so the effects below re-run on what was read changing, not on every session object.
  const waitingKey = JSON.stringify(
    sessions.filter(session => session.waiting).map(session => [session.id, session.refreshKey])
  );
  const waiting = useMemo(() => parseWaiting(waitingKey), [waitingKey]);

  // Before the reads, so a request raised while the first one is out is still heard.
  const watchedIds = useMemo(() => new Set(waiting.map(([id]) => id)), [waiting]);
  useSessionsEvents(
    watchedIds,
    event => {
      const current = reads.current.get(event.sessionId);
      if (!current) return;
      const known = current.settled ? loaded.get(event.sessionId) : undefined;
      if (!movesRequests(event, known)) return;
      // One more read after the one out, however many events arrive, so a busy turn cannot starve it.
      if (current.settled) read(event.sessionId, current.key);
      else current.again = true;
    },
    refresh
  );

  useEffect(() => {
    for (const id of [...reads.current.keys()]) if (!watchedIds.has(id)) reads.current.delete(id);
    setLoaded(map => keepOnly(map, id => watchedIds.has(id)));
    setFailed(map => keepOnly(map, id => watchedIds.has(id)));
    for (const [id, key] of waiting) if (reads.current.get(id)?.key !== key) read(id, key);
  }, [waiting, watchedIds, read]);

  useEffect(() => {
    const started = reads.current;
    return () => started.clear();
  }, []);

  const byId = useMemo(() => {
    const open = new Map<string, PendingDecision[]>();
    for (const session of sessions) {
      const last = session.waiting ? loaded.get(session.id) : undefined;
      // Read under an older key: wait for the refetch rather than show what may already be resolved,
      // unless that refetch failed, when the last known decisions are the best answer there is.
      const usable =
        keepWhileReading || last?.key === session.refreshKey || failed.get(session.id)?.key === session.refreshKey;
      const decisions = pendingDecisionsOf({
        session,
        ...(last && usable && { messages: last.messages, held: last.held }),
        processing: session.processing,
      });
      if (decisions.length > 0) open.set(session.id, decisions);
    }
    return open;
  }, [sessions, loaded, failed, keepWhileReading]);

  const unsettled = useMemo(
    () => new Set(waiting.filter(([id, key]) => loaded.get(id)?.key !== key).map(([id]) => id)),
    [waiting, loaded]
  );
  const errors = useMemo(
    () =>
      new Map(
        waiting.flatMap(([id]) => {
          const error = failed.get(id);
          return error ? [[id, error.message] as const] : [];
        })
      ),
    [waiting, failed]
  );
  return { byId, errors, unsettled, refresh };
}

/** The entries whose key passes `keep`; the same map when all do, so state does not change for nothing. */
function keepOnly<T>(map: ReadonlyMap<string, T>, keep: (key: string) => boolean): ReadonlyMap<string, T> {
  const kept = [...map].filter(([key]) => keep(key));
  return kept.length === map.size ? map : new Map(kept);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'Could not read what the agents are waiting on';
}
