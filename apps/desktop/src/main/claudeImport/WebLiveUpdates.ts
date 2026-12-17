import { readLiveQuestFrame, type LiveQuestUpdate } from './webLiveFrames';
import type { WebLiveSocket } from './WebLiveSocket';

/**
 * Live updates for synced web chats: turns run from the web or another device show up in an open
 * Desktop chat within seconds rather than on the next web sync poll, which stays as the fallback.
 *
 * The socket is open only while a synced chat is watched: the one on screen, plus the last few left
 * within WATCH_LINGER_MS (so flipping between two chats does not churn the socket). The server
 * pushes every notebook's frames to every connection of the user; frames for other notebooks are
 * dropped here.
 *
 * Network reads are bounded by design: a notebook is re-read when a turn is first seen and when it
 * settles, once per notebook on each (re)open, and never more than one read in flight per notebook
 * (a request during one runs once after it). In between, the reply text is written from the frames
 * alone, with no request.
 */

/** How long a chat stays watched after the user moved off it. */
export const WATCH_LINGER_MS = 5 * 60_000;
/** Watched chats at most, the open one included. */
export const MAX_WATCHED = 3;
/** Local writes of a streaming reply, at most one per quest this often (ms). */
export const LIVE_REPLY_WRITE_MS = 400;

export interface WebLiveUpdatesDeps {
  socket: Pick<WebLiveSocket, 'start' | 'stop' | 'wake'>;
  /** The notebook a Desktop session mirrors, when it is a synced web chat that live updates can follow. */
  notebookOf(sessionId: string): Promise<string | null>;
  /** True while Desktop itself runs a turn in that session; its own SSE stream carries it. */
  isReplying(sessionId: string): boolean;
  /** Re-read one notebook from the server into its Desktop copy. */
  refreshNotebook(notebookId: string, sessionId: string): Promise<void>;
  /**
   * Write a streaming reply (text, tool steps, media) from a frame's quest into the Desktop copy
   * without a request; a no-op before its prompt is there.
   */
  writeLiveReply(sessionId: string, questId: string, quest: LiveQuest): Promise<void>;
  logger: { warn(message: string): void };
}

type Watched = { sessionId: string; notebookId: string; lingerTimer: NodeJS.Timeout | null };

type LiveQuest = LiveQuestUpdate['quest'];

/** `quest` is the latest frame's; frames are cumulative, so only the newest is ever written. */
type PendingReply = { sessionId: string; quest: LiveQuest; timer: NodeJS.Timeout | null };

/** Settled quests remembered, so a frame arriving after the last one cannot reopen its reply. */
const SETTLED_MEMORY = 200;

export class WebLiveUpdates {
  /** By notebook id, oldest first. */
  private readonly watched = new Map<string, Watched>();
  private openSessionId: string | null = null;
  /** The renderer's latest watch() request; kept through suspend() so resume() can replay it. */
  private requestedSessionId: string | null = null;
  /** Bumped per watch() call, so a slow notebook lookup for a chat already left is dropped. */
  private watchTicket = 0;
  private readonly refreshing = new Map<string, Promise<void>>();
  private readonly refreshAgain = new Set<string>();
  /** Quests whose first frame already asked for a re-read. */
  private readonly seenQuests = new Set<string>();
  private readonly replies = new Map<string, PendingReply>();
  private readonly settledQuests = new Set<string>();
  /**
   * Live writes per session, chained. A re-read waits for the chain, so a partial reply written
   * from a frame can never land on top of the server's settled copy.
   */
  private readonly writes = new Map<string, Promise<void>>();
  private socketOpen = false;
  private disposed = false;

  constructor(private readonly deps: WebLiveUpdatesDeps) {}

  /** The chat now on screen, or null. Called by the renderer whenever it changes. */
  async watch(sessionId: string | null): Promise<void> {
    if (this.disposed) return;
    this.requestedSessionId = sessionId;
    if (sessionId === this.openSessionId) return;
    const ticket = ++this.watchTicket;
    const previous = this.openSessionId;
    this.openSessionId = sessionId;
    if (previous) this.startLinger(previous);
    if (!sessionId) return this.applySocket();

    const notebookId = await this.deps.notebookOf(sessionId).catch(() => null);
    if (ticket !== this.watchTicket || this.disposed) return;
    if (!notebookId) return this.applySocket();
    const existing = this.watched.get(notebookId);
    if (existing?.lingerTimer) clearTimeout(existing.lingerTimer);
    this.watched.delete(notebookId);
    this.watched.set(notebookId, { sessionId, notebookId, lingerTimer: null });
    this.evictOverflow();
    this.applySocket();
    // Opening a chat is a wake too: start() does nothing once the socket has given up.
    this.deps.socket.wake();
    // Opening a chat catches it up once; the poll may be minutes old.
    if (this.socketOpen) this.refresh(notebookId);
  }

  /** The window came back to the front: let a socket that gave up try again. */
  wake(): void {
    if (this.watched.size > 0) this.deps.socket.wake();
  }

  /** Signed out or account switched: forget everything and close. */
  reset(keepSettled = false): void {
    for (const entry of this.watched.values()) if (entry.lingerTimer) clearTimeout(entry.lingerTimer);
    for (const reply of this.replies.values()) if (reply.timer) clearTimeout(reply.timer);
    this.watched.clear();
    this.replies.clear();
    this.seenQuests.clear();
    if (!keepSettled) this.settledQuests.clear();
    this.openSessionId = null;
    this.requestedSessionId = null;
    this.watchTicket++;
    this.applySocket();
  }

  /** Web sync turned off: close like reset(), but remember the chat on screen for resume(). */
  suspend(): void {
    const requested = this.requestedSessionId;
    this.reset(true);
    this.requestedSessionId = requested;
  }

  /**
   * Web sync turned back on: follow the chat on screen again. The renderer re-watches only when its
   * chat changes, and a watch() made while sync was off found nothing to follow.
   */
  resume(): Promise<void> {
    this.openSessionId = null;
    return this.watch(this.requestedSessionId);
  }

  dispose(): void {
    this.reset();
    this.disposed = true;
  }

  /** WebLiveSocket.onOpen: every open misses what was sent while closed, so catch each chat up once. */
  onSocketOpen(): void {
    this.socketOpen = true;
    for (const { notebookId } of this.watched.values()) this.refresh(notebookId);
  }

  onSocketMessage(data: string): void {
    const update = readLiveQuestFrame(data);
    if (!update) return;
    const entry = this.watched.get(update.notebookId);
    if (!entry) return;
    if (this.deps.isReplying(entry.sessionId)) {
      // Desktop's own turn owns the copy, but a settle must still be remembered so a reordered running frame is ignored.
      if (update.settled) {
        const key = `${entry.notebookId}:${update.questId}`;
        this.dropReply(key);
        this.seenQuests.delete(key);
        this.rememberSettled(key);
      }
      return;
    }
    this.apply(entry, update);
  }

  private apply(entry: Watched, update: LiveQuestUpdate): void {
    const key = `${entry.notebookId}:${update.questId}`;
    if (update.settled) {
      this.dropReply(key);
      this.seenQuests.delete(key);
      this.rememberSettled(key);
      this.refresh(entry.notebookId);
      return;
    }
    if (this.settledQuests.has(key)) return;
    if (!this.seenQuests.has(key)) {
      // The prompt is not in the Desktop copy yet; only the server has it.
      this.seenQuests.add(key);
      this.refresh(entry.notebookId);
    }
    if (update.replyText || update.hasParts) this.queueReply(key, entry.sessionId, update.questId, update.quest);
  }

  private queueReply(key: string, sessionId: string, questId: string, quest: LiveQuest): void {
    const pending = this.replies.get(key);
    if (pending) {
      pending.quest = quest;
      return;
    }
    const reply: PendingReply = { sessionId, quest, timer: null };
    this.replies.set(key, reply);
    const flush = (): void => {
      reply.timer = null;
      if (this.replies.get(key) !== reply) return;
      const quest = reply.quest;
      void this.chainWrite(sessionId, () => this.deps.writeLiveReply(sessionId, questId, quest)).finally(() => {
        if (this.replies.get(key) !== reply) return;
        // A newer frame came in during the write: write again after the interval, else stop.
        if (reply.quest !== quest) reply.timer = setTimeout(flush, LIVE_REPLY_WRITE_MS);
        else this.replies.delete(key);
      });
    };
    reply.timer = setTimeout(flush, LIVE_REPLY_WRITE_MS);
  }

  private chainWrite(sessionId: string, write: () => Promise<void>): Promise<void> {
    const previous = this.writes.get(sessionId) ?? Promise.resolve();
    const next = previous
      .then(write)
      .catch(error => this.deps.logger.warn(`WEB LIVE: could not write a live reply: ${String(error)}`));
    this.writes.set(sessionId, next);
    void next.finally(() => {
      if (this.writes.get(sessionId) === next) this.writes.delete(sessionId);
    });
    return next;
  }

  private rememberSettled(key: string): void {
    this.settledQuests.add(key);
    if (this.settledQuests.size <= SETTLED_MEMORY) return;
    const oldest = this.settledQuests.values().next().value;
    if (oldest !== undefined) this.settledQuests.delete(oldest);
  }

  private dropReply(key: string): void {
    const reply = this.replies.get(key);
    if (reply?.timer) clearTimeout(reply.timer);
    this.replies.delete(key);
  }

  /** One read in flight per notebook; a request made during it runs once more when it ends. */
  private refresh(notebookId: string): void {
    if (this.refreshing.has(notebookId)) {
      this.refreshAgain.add(notebookId);
      return;
    }
    const run = (async () => {
      do {
        this.refreshAgain.delete(notebookId);
        const entry = this.watched.get(notebookId);
        if (!entry || this.disposed) return;
        // A turn Desktop is running owns the chat; the sync after it brings the server's copy.
        if (this.deps.isReplying(entry.sessionId)) return;
        await this.writes.get(entry.sessionId);
        try {
          await this.deps.refreshNotebook(notebookId, entry.sessionId);
        } catch (error) {
          this.deps.logger.warn(`WEB LIVE: could not refresh a synced chat: ${String(error)}`);
          return;
        }
      } while (this.refreshAgain.has(notebookId));
    })().finally(() => {
      this.refreshing.delete(notebookId);
      this.refreshAgain.delete(notebookId);
    });
    this.refreshing.set(notebookId, run);
  }

  private startLinger(sessionId: string): void {
    for (const entry of this.watched.values()) {
      if (entry.sessionId !== sessionId) continue;
      entry.lingerTimer = setTimeout(() => {
        if (this.watched.get(entry.notebookId) !== entry) return;
        this.watched.delete(entry.notebookId);
        this.applySocket();
      }, WATCH_LINGER_MS);
      entry.lingerTimer.unref?.();
    }
  }

  private evictOverflow(): void {
    for (const entry of this.watched.values()) {
      if (this.watched.size <= MAX_WATCHED) return;
      if (entry.sessionId === this.openSessionId) continue;
      if (entry.lingerTimer) clearTimeout(entry.lingerTimer);
      this.watched.delete(entry.notebookId);
    }
  }

  private applySocket(): void {
    if (this.watched.size > 0 && !this.disposed) {
      this.deps.socket.start();
      return;
    }
    this.socketOpen = false;
    this.deps.socket.stop();
  }

  /** For tests: whether a notebook is being followed. */
  isWatching(notebookId: string): boolean {
    return this.watched.has(notebookId);
  }
}
