import type { ChatToolCall } from '@shared/chat';
import { isFinishedState, parsePullRequestTarget, samePullRequest, type PrRef } from '@shared/pullRequest';
import {
  REVIEW_LINK_RANK,
  createdPullRequest,
  needsRepository,
  prNumberInTitle,
  resolveReviewTarget,
  reviewCommandsIn,
  reviewPostFailure,
  sameReviewRecord,
  type ReviewCommand,
  type ReviewLinkSource,
  type ReviewRecord,
  type ReviewRecordEvent,
} from '@shared/reviewStatus';
import { SHELL_TOOLS } from './autoFix';
import { GhError } from './gh';
import { MAX_BATCH, type PrGithub } from './github';
import type { PrMonitorLogger, PrTimers } from './PrMonitor';
import { reviewPollDelay } from './pollSchedule';
import type { ReviewStore, StoredReview } from './ReviewStore';

/** GitHub can take a moment to list a review it just accepted; the read after a post waits this long (ms). */
const AFTER_POST_MS = 2_000;

/** A read older than this (ms) is refreshed when a window asks for every record. */
const STALE_ON_ASK_MS = 2 * 60_000;

/** What the tracker needs to know about a session. Read fresh each time; titles and archive flags change. */
export interface ReviewSessionInfo {
  /** Set only on a sub-session. */
  parentSessionId?: string;
  sideChat: boolean;
  /** ISO; a review counts as this agent's only if submitted since. */
  createdAt: string;
  title: string;
  archived: boolean;
  /** A Code session's folder, whose git remote names the repo of a bare `#N`. */
  workingDirectory?: string;
}

export interface ReviewTrackerDeps {
  store: ReviewStore;
  github: Pick<PrGithub, 'reviews' | 'repositoryAt'>;
  session(sessionId: string): Promise<ReviewSessionInfo | null>;
  /** The PR this session is bound to as its author (PrBindingStore), if any. */
  authoredBinding(sessionId: string): Promise<PrRef | null>;
  emit(event: ReviewRecordEvent): void;
  logger: PrMonitorLogger;
  now?: () => number;
  timers?: PrTimers;
}

interface Entry {
  record?: ReviewRecord;
  authored: Set<string>;
  /** When to read next (ms); undefined for no timed read. */
  nextAt?: number;
  failures: number;
}

const realTimers: PrTimers = {
  set: (callback, ms) => {
    const handle = setTimeout(callback, ms);
    handle.unref?.();
    return handle;
  },
  clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const prKey = (ref: Pick<PrRef, 'owner' | 'repo' | 'number'>) =>
  `${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}#${ref.number}`;

/**
 * Links each review sub-session to the PR it reviews and keeps GitHub's word on whether it posted.
 *
 * Linking, strongest first: a PR the child posts a review to (`gh pr review`, or a POST to the
 * reviews API), one it reads (`gh pr diff|view|checkout`, or a GET on the PR's API path), and
 * `PR#n` in its title. Only sub-sessions that are not side chats qualify, and never for a PR the
 * session authored (bound to it, or created it with `gh pr create`).
 *
 * Reads go out batched, one `gh api graphql` per tick, at the cadence reviewPollDelay sets, and at
 * once after a review-post command finishes or the child's turn ends. Nothing reads an archived
 * child's or a finished PR's review.
 */
export class ReviewTracker {
  private readonly entries = new Map<string, Entry>();
  private readonly sent = new Map<string, ReviewRecord>();
  private readonly repositories = new Map<string, Promise<{ owner: string; repo: string } | null>>();
  private loaded: Promise<void> | null = null;
  private timer: unknown;
  private reading = false;
  private disposed = false;
  private readonly timers: PrTimers;

  constructor(private readonly deps: ReviewTrackerDeps) {
    this.timers = deps.timers ?? realTimers;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Load the stored records and arm reads for those still open; none is read before its delay. */
  start(): Promise<void> {
    this.loaded ??= this.deps.store.all().then(all => {
      for (const [sessionId, stored] of all) {
        const entry: Entry = { authored: new Set(stored.authored ?? []), failures: 0 };
        if (stored.record) entry.record = { ...stored.record };
        this.entries.set(sessionId, entry);
        if (entry.record) this.sent.set(sessionId, entry.record);
        this.plan(entry);
      }
      this.arm();
    });
    return this.loaded;
  }

  /** Every record, for a window that just opened. Open PRs whose last read went stale are re-read. */
  async records(): Promise<ReviewRecordEvent[]> {
    await this.start();
    const events: ReviewRecordEvent[] = [];
    let due = false;
    for (const [sessionId, entry] of this.entries) {
      if (!entry.record) continue;
      events.push({ sessionId, record: entry.record });
      const fetchedAt = entry.record.github?.fetchedAt ?? 0;
      // Includes a child read last while archived: if it was restored since, this picks it up again.
      if (!isFinishedState(entry.record.github?.prState) && this.now() - fetchedAt > STALE_ON_ASK_MS) {
        entry.nextAt = this.now();
        due = true;
      }
    }
    if (due) this.arm();
    return events;
  }

  /** The record for one session, for the archive guard. */
  async recordOf(sessionId: string): Promise<ReviewRecord | null> {
    await this.start();
    return this.entries.get(sessionId)?.record ?? null;
  }

  /** A tool call was shown to the user for approval: a review post parked there is not posted. */
  observeToolStart(sessionId: string, call: ChatToolCall): void {
    if (!SHELL_TOOLS.has(call.name) || call.status !== 'awaiting-approval') return;
    const posts = reviewCommandsIn(commandOf(call)).filter(command => command.kind === 'post');
    if (posts.length === 0) return;
    void this.onParked(sessionId, posts[posts.length - 1]).catch(err =>
      this.deps.logger.warn(`REVIEW: could not record a parked post: ${err}`)
    );
  }

  /** A tool finished: link the session to the PR it names, and record how a review post went. */
  observeToolEnd(sessionId: string, call: ChatToolCall): void {
    if (!SHELL_TOOLS.has(call.name)) return;
    if (call.status !== 'done' && call.status !== 'error' && call.status !== 'denied') return;
    void this.onToolEnd(sessionId, call).catch(err => this.deps.logger.warn(`REVIEW: tool end failed: ${err}`));
  }

  /** A turn ended. A review child that just stopped is the moment its verdict should be on GitHub. */
  turnSettled(sessionId: string): void {
    void (async () => {
      await this.start();
      const entry = this.entries.get(sessionId);
      if (entry?.record) this.readSoon(sessionId, 0);
      else await this.linkFromTitle(sessionId);
    })().catch(err => this.deps.logger.warn(`REVIEW: turn end failed: ${err}`));
  }

  /** The session was deleted. */
  async forget(sessionId: string): Promise<void> {
    await this.start();
    if (!this.entries.delete(sessionId)) return;
    await this.deps.store.set(sessionId, null);
    this.publish(sessionId);
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) this.timers.clear(this.timer);
    this.timer = undefined;
  }

  private entry(sessionId: string): Entry {
    let entry = this.entries.get(sessionId);
    if (!entry) {
      entry = { authored: new Set(), failures: 0 };
      this.entries.set(sessionId, entry);
    }
    return entry;
  }

  private async onParked(sessionId: string, command: ReviewCommand): Promise<void> {
    await this.start();
    const ref = await this.resolve(sessionId, command);
    if (!ref || !(await this.link(sessionId, ref, 'posted'))) return;
    const record = this.entries.get(sessionId)?.record;
    if (!record) return;
    record.parked = true;
    this.publish(sessionId);
  }

  private async onToolEnd(sessionId: string, call: ChatToolCall): Promise<void> {
    await this.start();
    const command = commandOf(call);
    const preview = call.preview ?? '';
    const existing = this.entries.get(sessionId)?.record;
    if (existing?.parked) {
      delete existing.parked;
      this.publish(sessionId);
    }

    const created = call.status === 'done' ? createdPullRequest(command, preview) : null;
    if (created) await this.markAuthored(sessionId, created);

    const commands = reviewCommandsIn(command);
    for (const found of commands) {
      const ref = await this.resolve(sessionId, found);
      if (!ref || !(await this.link(sessionId, ref, found.kind === 'post' ? 'posted' : 'read'))) continue;
      if (found.kind === 'post') await this.recordPost(sessionId, call, preview);
    }
    if (commands.length === 0 && !this.entries.get(sessionId)?.record) await this.linkFromTitle(sessionId);
  }

  private async recordPost(sessionId: string, call: ChatToolCall, preview: string): Promise<void> {
    const record = this.entries.get(sessionId)?.record;
    if (!record) return;
    const reason =
      call.status === 'denied'
        ? 'The command that posts the review was denied.'
        : call.status === 'error'
          ? call.error?.trim() || 'The command that posts the review failed.'
          : reviewPostFailure(preview);
    if (reason) record.failure = { reason, at: new Date(this.now()).toISOString() };
    else delete record.failure;
    await this.save(sessionId);
    this.publish(sessionId);
    this.readSoon(sessionId, AFTER_POST_MS);
  }

  private async markAuthored(sessionId: string, ref: PrRef): Promise<void> {
    const entry = this.entry(sessionId);
    entry.authored.add(prKey(ref));
    if (entry.record && samePullRequest(entry.record.target, ref)) delete entry.record;
    await this.save(sessionId);
    this.publish(sessionId);
  }

  private async linkFromTitle(sessionId: string): Promise<void> {
    const info = await this.deps.session(sessionId);
    const number = info && eligible(info) ? prNumberInTitle(info.title) : null;
    if (number === null) return;
    const repo = await this.repositoryOf(info?.workingDirectory);
    const ref = parsePullRequestTarget(String(number), repo);
    if (ref) await this.link(sessionId, ref, 'title');
  }

  private async resolve(sessionId: string, command: ReviewCommand): Promise<PrRef | null> {
    if (!needsRepository(command)) return resolveReviewTarget(command);
    const info = await this.deps.session(sessionId);
    return resolveReviewTarget(command, await this.repositoryOf(info?.workingDirectory));
  }

  private repositoryOf(directory: string | undefined): Promise<{ owner: string; repo: string } | null> {
    if (!directory) return Promise.resolve(null);
    let found = this.repositories.get(directory);
    if (!found) {
      found = this.deps.github.repositoryAt(directory).catch(() => null);
      this.repositories.set(directory, found);
    }
    return found;
  }

  /**
   * Point the session at `ref` when `source` is stronger than its current link, or both are posts
   * (the latest post wins). A second read or title match never moves it off the first.
   * Answers whether the session now reviews `ref`.
   */
  private async link(sessionId: string, ref: PrRef, source: ReviewLinkSource): Promise<boolean> {
    const info = await this.deps.session(sessionId);
    if (!info || !eligible(info)) return false;
    const entry = this.entry(sessionId);
    if (entry.authored.has(prKey(ref))) return false;
    if (samePullRequest(await this.deps.authoredBinding(sessionId).catch(() => null), ref)) return false;

    const existing = entry.record;
    const current = existing?.target;
    if (existing && current && samePullRequest(current, ref)) {
      if (REVIEW_LINK_RANK[source] > REVIEW_LINK_RANK[current.source]) {
        entry.record = { ...existing, target: { ...current, source } };
        await this.save(sessionId);
        this.publish(sessionId);
      }
      return true;
    }
    const stronger = !current || REVIEW_LINK_RANK[source] > REVIEW_LINK_RANK[current.source];
    if (!stronger && !(source === 'posted' && current?.source === 'posted')) return false;

    entry.record = {
      target: { owner: ref.owner, repo: ref.repo, number: ref.number, url: ref.url, startedAt: info.createdAt, source },
    };
    entry.failures = 0;
    await this.save(sessionId);
    this.publish(sessionId);
    this.readSoon(sessionId, 0);
    return true;
  }

  private readSoon(sessionId: string, ms: number): void {
    const entry = this.entries.get(sessionId);
    if (!entry?.record || this.disposed) return;
    entry.nextAt = Math.min(entry.nextAt ?? Infinity, this.now() + ms);
    this.arm();
  }

  /** Set the next timed read from the last answer. */
  private plan(entry: Entry, archived = false): void {
    const record = entry.record;
    const delay = record
      ? reviewPollDelay({
          finished: isFinishedState(record.github?.prState),
          archived,
          posted: !!record.github?.review,
          failures: entry.failures,
        })
      : null;
    entry.nextAt = delay === null ? undefined : this.now() + delay;
  }

  /** One timer for every record: the soonest due read. */
  private arm(): void {
    if (this.disposed || this.reading) return;
    if (this.timer !== undefined) this.timers.clear(this.timer);
    this.timer = undefined;
    let soonest = Infinity;
    for (const entry of this.entries.values())
      if (entry.nextAt !== undefined) soonest = Math.min(soonest, entry.nextAt);
    if (soonest === Infinity) return;
    this.timer = this.timers.set(
      () => {
        this.timer = undefined;
        void this.tick().catch(err => this.deps.logger.warn(`REVIEW: read failed: ${err}`));
      },
      Math.max(0, soonest - this.now())
    );
  }

  private async tick(): Promise<void> {
    if (this.disposed || this.reading) return;
    this.reading = true;
    try {
      const due: [string, Entry & { record: ReviewRecord }][] = [];
      for (const [sessionId, entry] of this.entries) {
        if (!entry.record || entry.nextAt === undefined || entry.nextAt > this.now()) continue;
        const info = await this.deps.session(sessionId);
        if (!info || info.archived) {
          this.plan(entry, true);
          continue;
        }
        due.push([sessionId, entry as Entry & { record: ReviewRecord }]);
      }
      for (let start = 0; start < due.length; start += MAX_BATCH)
        await this.readBatch(due.slice(start, start + MAX_BATCH));
    } finally {
      this.reading = false;
      this.arm();
    }
  }

  private async readBatch(batch: [string, Entry & { record: ReviewRecord }][]): Promise<void> {
    let results: Awaited<ReturnType<ReviewTrackerDeps['github']['reviews']>>;
    try {
      results = await this.deps.github.reviews(
        batch.map(([, entry]) => ({ ref: entry.record.target, since: entry.record.target.startedAt }))
      );
    } catch (err) {
      this.deps.logger.warn(`REVIEW: could not read reviews: ${err instanceof Error ? err.message : String(err)}`);
      for (const [, entry] of batch) {
        entry.failures += 1;
        this.plan(entry);
      }
      return;
    }
    for (const [index, [sessionId, entry]] of batch.entries()) {
      const result = results[index];
      // The session may have been re-linked or forgotten while gh ran.
      if (this.entries.get(sessionId) !== entry || !entry.record) continue;
      if (!result || result instanceof GhError) {
        entry.failures += 1;
        this.plan(entry);
        if (result instanceof GhError && result.kind === 'not-found') entry.nextAt = undefined;
        continue;
      }
      entry.failures = 0;
      entry.record = {
        ...entry.record,
        github: {
          headSha: result.headSha,
          prState: result.prState,
          ...(result.review && { review: result.review }),
          fetchedAt: this.now(),
        },
      };
      // A review GitHub has now is the answer to any earlier failed attempt.
      if (result.review) delete entry.record.failure;
      this.plan(entry);
      await this.save(sessionId);
      this.publish(sessionId);
    }
  }

  private async save(sessionId: string): Promise<void> {
    const entry = this.entries.get(sessionId);
    let stored: StoredReview | null = null;
    if (entry) {
      const record = entry.record && withoutParked(entry.record);
      stored = {
        ...(record && { record }),
        ...(entry.authored.size > 0 && { authored: [...entry.authored] }),
      };
    }
    await this.deps.store.set(sessionId, stored);
  }

  private publish(sessionId: string): void {
    const record = this.entries.get(sessionId)?.record ?? null;
    if (sameReviewRecord(this.sent.get(sessionId), record)) return;
    if (record) this.sent.set(sessionId, { ...record });
    else this.sent.delete(sessionId);
    this.deps.emit({ sessionId, record: record && { ...record } });
  }
}

function withoutParked({ parked: _parked, ...record }: ReviewRecord): Omit<ReviewRecord, 'parked'> {
  return record;
}

function commandOf(call: ChatToolCall): string {
  return typeof call.input.command === 'string' ? call.input.command : '';
}

function eligible(info: ReviewSessionInfo): boolean {
  return !!info.parentSessionId && !info.sideChat;
}
