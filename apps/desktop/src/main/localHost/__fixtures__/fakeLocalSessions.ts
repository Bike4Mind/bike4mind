import { vi } from 'vitest';
import type { ChatMessage, ChatSessionStatusEvent, ChatSessionSummary } from '@shared/chat';
import type { LocalSessions, MainStreamEvent } from '../localSessions';

/** A LocalSessions a test drives by hand: what the host holds, and the notifications it sends. */
export function fakeLocalSessions(initial: { sessions?: ChatSessionSummary[]; available?: boolean } = {}) {
  let available = initial.available ?? true;
  let sessions = initial.sessions ?? [];
  const statuses = new Map<string, ChatSessionStatusEvent>();
  const messages = new Map<string, ChatMessage[]>();
  const statusListeners = new Set<(event: ChatSessionStatusEvent) => void>();
  const streamListeners = new Set<(event: MainStreamEvent) => void>();
  const availabilityListeners = new Set<(available: boolean) => void>();
  const listen =
    <T>(set: Set<T>) =>
    (listener: T) => {
      set.add(listener);
      return () => set.delete(listener);
    };

  const local: LocalSessions = {
    available: () => available,
    listSessions: vi.fn(async () => {
      if (!available) throw new Error('This computer is not connected (reconnecting)');
      return sessions;
    }),
    cachedSummary: sessionId => sessions.find(summary => summary.id === sessionId) ?? null,
    sessionStatuses: () => (available ? [...statuses.values()] : []),
    sessionMessages: vi.fn(async (sessionId: string) => messages.get(sessionId) ?? []),
    respondToApproval: vi.fn(async () => undefined),
    onStatus: listen(statusListeners),
    onStream: listen(streamListeners),
    onTurnJoinedLate: () => () => undefined,
    onAvailability: listen(availabilityListeners),
  };

  return {
    local,
    messages,
    setSessions(next: ChatSessionSummary[]): void {
      sessions = next;
    },
    /** The host's status changed while connected: a session/statusChanged. */
    status(event: ChatSessionStatusEvent): void {
      statuses.set(event.sessionId, event);
      if (available) for (const listener of statusListeners) listener(event);
    },
    /** A status that moved while the connection was down: no notification reaches anyone. */
    statusWhileAway(event: ChatSessionStatusEvent): void {
      statuses.set(event.sessionId, event);
    },
    stream(event: MainStreamEvent): void {
      for (const listener of streamListeners) listener(event);
    },
    setAvailable(next: boolean): void {
      available = next;
      for (const listener of availabilityListeners) listener(next);
    },
  };
}
