import type {
  ChatApprovalAnswer,
  ChatMessage,
  ChatSessionStatusEvent,
  ChatSessionSummary,
  ChatStreamEvent,
} from '@shared/chat';
import type { HostClient } from '@shared/hostClient';
import { HOST_ERROR_CODES, HostRequestError, type EventCursor } from '@shared/hostProtocol';
import { MAIN_STREAM_EVENT_TYPES, type LocalSessions, type MainStreamEvent } from './localSessions';

type MainEvent = Extract<ChatStreamEvent, { type: (typeof MAIN_STREAM_EVENT_TYPES)[number] }>;

/** Whether the local host's connection is up; in Desktop, its ConnectionManager entry. */
export type LocalHostConnection = {
  connected(): boolean;
  onChanged(listener: (connected: boolean) => void): () => void;
  /** Whether the connected host serves session/turnCursor (capability `turnCursor`). */
  servesTurnCursor(): boolean;
};

export type LocalSessionFeedDeps = {
  /** Main's own protocol client on the local host (main/localHost/index.ts). */
  client: HostClient;
  hostId: string;
  connection: LocalHostConnection;
  log(message: string): void;
  now?(): number;
  setTimer?(callback: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
};

/** A connected host that still failed to answer the resync reads is asked again, backing off to this. */
const RESYNC_RETRY_MS = [1_000, 5_000, 30_000] as const;

/** A cursor that stopped replaying between session/turnCursor and session/subscribe is asked for again this often. */
const FOLLOW_ATTEMPTS = 2;

const MAIN_EVENTS: ReadonlySet<string> = new Set(MAIN_STREAM_EVENT_TYPES);
const isMainEvent = (event: ChatStreamEvent): event is MainEvent => MAIN_EVENTS.has(event.type);

/** A status that may have a turn running: anything but settled, and not an ended reply left unread. */
const mayRunTurn = (event: ChatSessionStatusEvent): boolean => event.status !== 'done' && event.unreadReply !== true;

const isSnapshotRequired = (error: unknown): boolean =>
  error instanceof HostRequestError && error.code === HOST_ERROR_CODES.snapshotRequired;

/**
 * Serves LocalSessions from main's own client on the local host: statuses from session/statuses
 * and session/statusChanged, summaries from session/list and session/summaryChanged, approvals
 * through request/respond.
 *
 * Stream events need a subscription per session, and a long-lived store holds thousands, so the
 * feed follows only sessions with a turn running: at most one subscription per entry in
 * session/statuses, none for an idle session. It asks session/turnCursor where the open turn
 * starts and subscribes from there, so the turn's `start` is replayed however late it joins, and
 * unsubscribes once the status says the turn settled. Its client's connection resumes these
 * subscriptions across a reconnect (WindowConnection); the resync then follows what started and
 * drops what settled meanwhile.
 */
export class LocalSessionFeed implements LocalSessions {
  private readonly statuses = new Map<string, ChatSessionStatusEvent>();
  private readonly summaries = new Map<string, ChatSessionSummary>();
  /**
   * Sessions followed for their running turn. While `subscribing`, only follow() lets go of one,
   * so an unsubscribe never overtakes the subscribe it would undo.
   */
  private readonly followed = new Map<string, 'subscribing' | 'subscribed'>();
  /**
   * When the host opened the reply a follow is replaying, from session/turnCursor, until that
   * reply's `start` arrives and takes it; see MainStreamEvent.
   */
  private readonly replayedStarts = new Map<string, number>();
  private readonly statusListeners = new Set<(event: ChatSessionStatusEvent) => void>();
  private readonly streamListeners = new Set<(event: MainStreamEvent) => void>();
  private readonly lateListeners = new Set<(sessionId: string) => void>();
  private readonly availabilityListeners = new Set<(available: boolean) => void>();
  private readonly detach: Array<() => void> = [];
  private isAvailable = false;
  /** Bumped on every connection change, so a resync that finishes after one is discarded. */
  private generation = 0;
  private retryTimer: unknown = null;
  private retries = 0;

  constructor(private readonly deps: LocalSessionFeedDeps) {}

  /** Starts listening, and resyncs at once if the connection is already up. */
  start(): void {
    const { client, connection } = this.deps;
    this.detach.push(
      connection.onChanged(connected => this.connectionChanged(connected)),
      client.onNotification('session/statusChanged', ({ event }, hostId) => {
        if (hostId === this.deps.hostId) this.statusChanged(event);
      }),
      client.onNotification('session/summaryChanged', ({ summary }, hostId) => {
        if (hostId === this.deps.hostId) this.summaries.set(summary.id, summary);
      }),
      client.onNotification('session/event', ({ sessionId, event }, hostId) => {
        if (hostId !== this.deps.hostId || !this.followed.has(sessionId) || !isMainEvent(event)) return;
        this.forward(sessionId, event);
      }),
      // The connection could not replay a followed session after a reconnect (the host restarted,
      // or the events were no longer held): follow its turn again from wherever it starts now.
      client.onNotification('session/resyncRequired', ({ sessionId }, hostId) => {
        // While `subscribing`, the follow in flight already reads where the turn starts now.
        if (hostId !== this.deps.hostId || this.followed.get(sessionId) !== 'subscribed') return;
        this.followed.delete(sessionId);
        this.replayedStarts.delete(sessionId);
        const status = this.statuses.get(sessionId);
        if (this.isAvailable && status && mayRunTurn(status)) void this.follow(sessionId, this.generation);
      }),
      // Another account on the host is another set of sessions: forget this one's and read again.
      client.onNotification('host/stateChanged', (_params, hostId) => {
        if (hostId !== this.deps.hostId || !this.deps.connection.connected()) return;
        this.summaries.clear();
        this.connectionChanged(false);
        this.connectionChanged(true);
      })
    );
    if (connection.connected()) this.connectionChanged(true);
  }

  dispose(): void {
    for (const detach of this.detach.splice(0)) detach();
    this.cancelRetry();
    this.generation += 1;
    this.statusListeners.clear();
    this.streamListeners.clear();
    this.lateListeners.clear();
    this.availabilityListeners.clear();
  }

  available(): boolean {
    return this.isAvailable;
  }

  async listSessions(): Promise<ChatSessionSummary[]> {
    const { sessions } = await this.deps.client.request(this.deps.hostId, 'session/list');
    for (const summary of sessions) this.summaries.set(summary.id, summary);
    return sessions;
  }

  cachedSummary(sessionId: string): ChatSessionSummary | null {
    return this.summaries.get(sessionId) ?? null;
  }

  sessionStatuses(): ChatSessionStatusEvent[] {
    return [...this.statuses.values()];
  }

  async sessionMessages(sessionId: string): Promise<readonly ChatMessage[]> {
    const { session } = await this.deps.client.request(this.deps.hostId, 'session/get', { sessionId });
    return session?.messages ?? [];
  }

  async respondToApproval(approvalId: string, answer: ChatApprovalAnswer): Promise<void> {
    await this.deps.client.request(this.deps.hostId, 'request/respond', {
      kind: 'approval',
      requestId: approvalId,
      answer,
    });
  }

  onStatus(listener: (event: ChatSessionStatusEvent) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  onStream(listener: (event: MainStreamEvent) => void): () => void {
    this.streamListeners.add(listener);
    return () => this.streamListeners.delete(listener);
  }

  onTurnJoinedLate(listener: (sessionId: string) => void): () => void {
    this.lateListeners.add(listener);
    return () => this.lateListeners.delete(listener);
  }

  onAvailability(listener: (available: boolean) => void): () => void {
    this.availabilityListeners.add(listener);
    return () => this.availabilityListeners.delete(listener);
  }

  /** The sessions followed now; for the bound's tests. */
  followedSessions(): string[] {
    return [...this.followed.keys()];
  }

  private connectionChanged(connected: boolean): void {
    const generation = ++this.generation;
    this.cancelRetry();
    this.retries = 0;
    if (!connected) {
      this.setUnavailable();
      return;
    }
    // A reconnect to a live host keeps its subscriptions (the connection resumes them); its
    // statuses may have moved meanwhile, so they are read again before anyone is told.
    void this.resync(generation);
  }

  private setUnavailable(): void {
    this.statuses.clear();
    if (!this.isAvailable) return;
    this.isAvailable = false;
    for (const listener of this.availabilityListeners) listener(false);
  }

  private async resync(generation: number): Promise<void> {
    let statuses: ChatSessionStatusEvent[];
    let sessions: ChatSessionSummary[];
    try {
      // Statuses last and applied in the same task as their answer: a status change the host sent
      // before that answer is in it, and one sent after arrives once the snapshot is in place.
      ({ sessions } = await this.deps.client.request(this.deps.hostId, 'session/list'));
      ({ statuses } = await this.deps.client.request(this.deps.hostId, 'session/statuses'));
    } catch (error) {
      if (generation !== this.generation) return;
      this.deps.log(`LOCAL HOST: could not read sessions after connecting: ${describe(error)}`);
      this.setUnavailable();
      this.scheduleRetry(generation);
      return;
    }
    if (generation !== this.generation) return;
    this.retries = 0;
    this.statuses.clear();
    for (const event of statuses) this.statuses.set(event.sessionId, event);
    for (const summary of sessions) this.summaries.set(summary.id, summary);
    this.reconcileFollows(generation);
    // Told even when it was already available: a reconnect needs every reader to read again.
    this.isAvailable = true;
    for (const listener of this.availabilityListeners) listener(true);
  }

  /** Follows every session whose turn may be running, and lets go of any that settled while away. */
  private reconcileFollows(generation: number): void {
    for (const sessionId of [...this.followed.keys()]) {
      const status = this.statuses.get(sessionId);
      if (!status || !mayRunTurn(status)) void this.unfollow(sessionId);
    }
    for (const status of this.statuses.values()) {
      if (mayRunTurn(status)) void this.follow(status.sessionId, generation);
    }
  }

  private scheduleRetry(generation: number): void {
    const delay = RESYNC_RETRY_MS[Math.min(this.retries, RESYNC_RETRY_MS.length - 1)];
    this.retries += 1;
    const setTimer = this.deps.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms));
    this.retryTimer = setTimer(() => {
      this.retryTimer = null;
      if (generation === this.generation && this.deps.connection.connected()) void this.resync(generation);
    }, delay);
  }

  private cancelRetry(): void {
    if (this.retryTimer === null) return;
    const clearTimer =
      this.deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    clearTimer(this.retryTimer);
    this.retryTimer = null;
  }

  private forward(sessionId: string, event: MainEvent): void {
    let forwarded: MainStreamEvent;
    if (event.type === 'start') {
      forwarded = { ...event, startedAt: this.replayedStarts.get(sessionId) ?? this.now() };
      this.replayedStarts.delete(sessionId);
    } else {
      forwarded = event;
    }
    for (const listener of this.streamListeners) listener(forwarded);
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private statusChanged(event: ChatSessionStatusEvent): void {
    // Before a resync has read the statuses, the snapshot it reads supersedes this one.
    if (!this.isAvailable) return;
    this.statuses.set(event.sessionId, event);
    if (mayRunTurn(event)) void this.follow(event.sessionId, this.generation);
    else void this.unfollow(event.sessionId);
    for (const listener of this.statusListeners) listener(event);
  }

  /**
   * Subscribes to the session's open turn from its `start`. A cursor that stopped replaying before
   * the subscribe landed (the log rotated for an edit, or a reply started meanwhile) is asked for
   * again; past that, or on a host without session/turnCursor, the turn is followed from now and
   * reported as joined late rather than pieced together.
   */
  private async follow(sessionId: string, generation: number): Promise<void> {
    if (this.followed.has(sessionId)) return;
    this.followed.set(sessionId, 'subscribing');
    try {
      const followedFrom = await this.subscribeToTurn(sessionId);
      if (followedFrom === 'none') {
        this.followed.delete(sessionId);
        return;
      }
      this.followed.set(sessionId, 'subscribed');
      if (followedFrom === 'now') for (const listener of this.lateListeners) listener(sessionId);
      // The turn may have settled while the subscribe was in flight, its status already handled.
      const status = this.statuses.get(sessionId);
      if (!status || !mayRunTurn(status)) await this.unfollow(sessionId);
    } catch (error) {
      this.followed.delete(sessionId);
      this.replayedStarts.delete(sessionId);
      // A lost connection follows again on the next resync; anything else is worth a line.
      if (generation === this.generation && this.isAvailable) {
        this.deps.log(`LOCAL HOST: could not follow session ${sessionId}: ${describe(error)}`);
      }
    }
  }

  /** Where the subscription replays from: the turn's start, now, or nothing since no turn is open. */
  private async subscribeToTurn(sessionId: string): Promise<'start' | 'now' | 'none'> {
    const { client, hostId, connection } = this.deps;
    if (connection.servesTurnCursor()) {
      for (let attempt = 0; attempt < FOLLOW_ATTEMPTS; attempt += 1) {
        const { turn } = await client.request(hostId, 'session/turnCursor', { sessionId });
        if (!turn) return 'none';
        if (turn.phase === 'replying') this.replayedStarts.set(sessionId, turn.startedAt);
        else this.replayedStarts.delete(sessionId);
        try {
          await this.subscribe(sessionId, turn.turnStart);
          return 'start';
        } catch (error) {
          if (!isSnapshotRequired(error)) throw error;
        }
      }
    }
    this.replayedStarts.delete(sessionId);
    await this.subscribe(sessionId, undefined);
    return 'now';
  }

  private subscribe(sessionId: string, after: EventCursor | undefined) {
    return this.deps.client.request(
      this.deps.hostId,
      'session/subscribe',
      after ? { sessionId, after } : { sessionId }
    );
  }

  private async unfollow(sessionId: string): Promise<void> {
    if (this.followed.get(sessionId) !== 'subscribed') return;
    this.followed.delete(sessionId);
    this.replayedStarts.delete(sessionId);
    try {
      await this.deps.client.request(this.deps.hostId, 'session/unsubscribe', { sessionId });
    } catch (error) {
      // Gone with the connection, or already gone on the host: either way nothing more arrives.
      if (this.isAvailable) this.deps.log(`LOCAL HOST: could not stop following ${sessionId}: ${describe(error)}`);
    }
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
