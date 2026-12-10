import { foldActivity, type AgentActivity } from '@shared/agentActivity';
import type {
  ChatSessionStatus,
  ChatSessionStatusEvent,
  ChatSessionSummary,
  ChatStreamEvent,
  ChatToolCall,
  SessionBackgroundJobs,
} from '@shared/chat';
import { pendingCallsIn, shownStatus } from '@shared/needsYou';
import {
  EMPTY_WATCH_SNAPSHOT,
  UNAVAILABLE_WATCH_SNAPSHOT,
  buildWatchSnapshot,
  type WatchDecision,
  type WatchSnapshot,
} from '@shared/watch';
import type { LocalSessions } from '../localHost/localSessions';

/** Read through the local host connection; `respondToApproval` is its request/respond. */
export type WatchSources = Pick<
  LocalSessions,
  'available' | 'listSessions' | 'sessionStatuses' | 'sessionMessages' | 'respondToApproval'
> & {
  warn(message: string): void;
  now?(): number;
};

/** Stream deltas arrive per token; the activity text only needs to keep up with a reader. */
export const STREAM_THROTTLE_MS = 250;

/**
 * Main's live summary of every orchestration, for the menu-bar item and the mini Tavern. It reads
 * the same status feed as the needs-you monitor (both follow LocalSessions), so the tray and the
 * dock badge always count the same sessions. While the local host is unavailable the snapshot is
 * UNAVAILABLE_WATCH_SNAPSHOT, and `hostAvailable` reads everything again.
 */
export class WatchService {
  private sessions: ChatSessionSummary[] = [];
  private readonly statuses = new Map<string, ChatSessionStatus>();
  /** Running wake-on-exit background jobs per session; every status event carries the full current value. */
  private readonly background = new Map<string, SessionBackgroundJobs>();
  private activity: ReadonlyMap<string, AgentActivity> = new Map();
  private readonly pending = new Map<string, ChatToolCall[]>();
  private readonly needsYouSince = new Map<string, number>();
  private readonly unacknowledgedDone = new Set<string>();
  private readonly busyRoots = new Set<string>();
  // Sessions seen busy since the last rebuild, so a turn that starts and ends before the queued
  // rebuild runs still counts as having worked.
  private readonly busySinceRebuild = new Set<string>();
  private current: WatchSnapshot = EMPTY_WATCH_SNAPSHOT;
  private currentKey = JSON.stringify(EMPTY_WATCH_SNAPSHOT);
  private readonly listeners = new Set<(snapshot: WatchSnapshot) => void>();
  // Serialised so each rebuild reads the session list after the status that triggered it.
  private queue: Promise<void> = Promise.resolve();
  private streamTimer: ReturnType<typeof setTimeout> | undefined;
  private hostUp = false;

  constructor(private readonly sources: WatchSources) {}

  /** Seeds the statuses that were set before the service existed, then builds the first snapshot. */
  start(): void {
    if (this.sources.available()) this.hostAvailable();
    else this.hostUnavailable();
  }

  /**
   * The local host is connected again (or for the first time): its statuses are read afresh, since
   * any could have moved while it was away. Whether the user has seen finished work is this app's
   * own record, so it outlives the gap.
   */
  hostAvailable(): void {
    this.hostUp = true;
    this.forgetHostState();
    for (const event of this.sources.sessionStatuses()) this.applyStatus(event);
    this.enqueue(async () => {
      await this.reloadSessions();
      await Promise.all(
        [...this.statuses].filter(([, status]) => status === 'needs-action').map(([id]) => this.readPending(id))
      );
      this.rebuild();
    });
  }

  /** Nothing is known about the host's sessions until it is back, so nothing is shown. */
  hostUnavailable(): void {
    this.hostUp = false;
    this.forgetHostState();
    this.enqueue(async () => this.rebuild());
  }

  observeStatus(event: ChatSessionStatusEvent): void {
    if (!this.hostUp) return;
    const previous = this.statuses.get(event.sessionId);
    this.applyStatus(event);
    const status = shownStatus(event);
    const waitingChanged = (previous === 'needs-action') !== (status === 'needs-action');
    this.enqueue(async () => {
      // A just-spawned agent reports a status before the list read below has ever seen it.
      await this.reloadSessions();
      if (waitingChanged || status === 'needs-action') await this.readPending(event.sessionId);
      this.rebuild();
    });
  }

  observeStream(event: ChatStreamEvent): void {
    if (!this.hostUp) return;
    // A session that is already waiting reports no new status when a second call parks or one is
    // answered in the app, so its pending list is re-read from the tool events instead.
    if (
      (event.type === 'tool-start' || event.type === 'tool-end') &&
      this.statuses.get(event.sessionId) === 'needs-action'
    ) {
      this.enqueue(async () => {
        await this.readPending(event.sessionId);
        this.rebuild();
      });
    }
    const next = foldActivity(this.activity, event);
    if (next === this.activity) return;
    this.activity = next;
    if (this.streamTimer !== undefined) return;
    this.streamTimer = setTimeout(() => {
      this.streamTimer = undefined;
      this.enqueue(async () => this.rebuild());
    }, STREAM_THROTTLE_MS);
  }

  /** Signed in, out or into another account: everything is re-read from the new scope. */
  scopeChanged(): void {
    if (!this.hostUp) return;
    this.pending.clear();
    this.unacknowledgedDone.clear();
    this.busyRoots.clear();
    this.busySinceRebuild.clear();
    this.enqueue(async () => {
      await this.reloadSessions();
      await Promise.all(
        [...this.statuses].filter(([, status]) => status === 'needs-action').map(([id]) => this.readPending(id))
      );
      this.rebuild();
    });
  }

  /** The user looked (main window focused, tray menu opened): finished work stops calling for them. */
  acknowledge(): void {
    if (this.unacknowledgedDone.size === 0) return;
    this.unacknowledgedDone.clear();
    this.enqueue(async () => this.rebuild());
  }

  /**
   * Answers a parked call from outside the app. Only a quick call in the current snapshot is
   * answered; anything else (already answered in the app, or one that needs the full card) is a
   * no-op that returns false.
   */
  async respond(approvalId: string, decision: WatchDecision): Promise<boolean> {
    const item = this.current.pending.find(candidate => candidate.approvalId === approvalId);
    if (!item?.quick) return false;
    await this.sources.respondToApproval(approvalId, { decision });
    this.enqueue(async () => {
      await this.readPending(item.sessionId);
      this.rebuild();
    });
    return true;
  }

  snapshot(): WatchSnapshot {
    return this.current;
  }

  onChange(listener: (snapshot: WatchSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Resolves once every queued rebuild has run; for tests. */
  settled(): Promise<void> {
    return this.queue;
  }

  dispose(): void {
    if (this.streamTimer !== undefined) clearTimeout(this.streamTimer);
    this.streamTimer = undefined;
    this.listeners.clear();
  }

  private now(): number {
    return this.sources.now?.() ?? Date.now();
  }

  private forgetHostState(): void {
    if (this.streamTimer !== undefined) clearTimeout(this.streamTimer);
    this.streamTimer = undefined;
    this.statuses.clear();
    this.background.clear();
    this.activity = new Map();
    this.pending.clear();
    this.needsYouSince.clear();
    this.busySinceRebuild.clear();
    this.sessions = [];
  }

  private applyStatus(event: ChatSessionStatusEvent): void {
    const previous = this.statuses.get(event.sessionId);
    const status = shownStatus(event);
    this.statuses.set(event.sessionId, status);
    if (event.background) this.background.set(event.sessionId, { ...event.background });
    else this.background.delete(event.sessionId);
    if (status === 'processing' || status === 'needs-action') this.busySinceRebuild.add(event.sessionId);
    if (status === 'needs-action' && previous !== 'needs-action') this.needsYouSince.set(event.sessionId, this.now());
    if (status !== 'needs-action') {
      this.needsYouSince.delete(event.sessionId);
      this.pending.delete(event.sessionId);
    }
  }

  private enqueue(work: () => Promise<void>): void {
    this.queue = this.queue.then(work).catch((error: unknown) => {
      this.sources.warn(`WATCH: update failed: ${String(error)}`);
    });
  }

  private async reloadSessions(): Promise<void> {
    this.sessions = await this.sources.listSessions();
  }

  private async readPending(sessionId: string): Promise<void> {
    if (this.statuses.get(sessionId) !== 'needs-action') {
      this.pending.delete(sessionId);
      return;
    }
    // An unreadable session still counts as waiting; it just offers nothing to answer from here.
    const messages = await this.sources.sessionMessages(sessionId).catch((error: unknown) => {
      this.sources.warn(`WATCH: could not read session ${sessionId}: ${String(error)}`);
      return [];
    });
    this.pending.set(sessionId, pendingCallsIn(messages));
  }

  private rebuild(): void {
    if (!this.hostUp) {
      this.publish(UNAVAILABLE_WATCH_SNAPSHOT);
      return;
    }
    const input = {
      sessions: this.sessions,
      statuses: this.statuses,
      background: this.background,
      activity: this.activity,
      pending: this.pending,
      needsYouSince: this.needsYouSince,
      now: this.now(),
    };
    // Done is a transition: a root that was busy and now is not finished since the user last looked.
    const probe = buildWatchSnapshot({ ...input, unacknowledgedDone: new Set() });
    for (const orchestration of probe.orchestrations) {
      // An agent waiting on its background jobs is still busy, so the root does not count as done yet.
      const busyNow = orchestration.sessions.some(session => {
        const status = this.statuses.get(session.id);
        return status === 'processing' || status === 'needs-action' || this.background.has(session.id);
      });
      const workedSinceLast = orchestration.sessions.some(session => this.busySinceRebuild.has(session.id));
      if (busyNow) {
        this.busyRoots.add(orchestration.rootId);
        this.unacknowledgedDone.delete(orchestration.rootId);
      } else if (this.busyRoots.delete(orchestration.rootId) || workedSinceLast) {
        this.unacknowledgedDone.add(orchestration.rootId);
      }
    }
    this.busySinceRebuild.clear();
    this.publish(buildWatchSnapshot({ ...input, unacknowledgedDone: this.unacknowledgedDone }));
  }

  private publish(next: WatchSnapshot): void {
    const key = JSON.stringify(next);
    if (key === this.currentKey) return;
    this.current = next;
    this.currentKey = key;
    for (const listener of this.listeners) listener(next);
  }
}

/**
 * Feeds `service` from this computer's sessions, as registerWatch does: status and stream
 * notifications as they arrive, and a full re-read whenever the local host comes back. Returns a stop.
 */
export function followLocalSessions(
  service: WatchService,
  sessions: Pick<LocalSessions, 'onStatus' | 'onStream' | 'onAvailability'>
): () => void {
  const stops = [
    sessions.onStatus(event => service.observeStatus(event)),
    sessions.onStream(event => service.observeStream(event)),
    sessions.onAvailability(available => (available ? service.hostAvailable() : service.hostUnavailable())),
  ];
  return () => {
    for (const stop of stops) stop();
  };
}
