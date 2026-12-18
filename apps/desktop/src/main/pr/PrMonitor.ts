import type { ChatAutomaticOrigin, ChatToolCall } from '@shared/chat';
import type { AutomaticTurnResult } from '../chat/ChatService';
import {
  isExplicitBinding,
  isBindingCommand,
  isFinishedState,
  isReviewerBinding,
  isPrNumber,
  parsePullRequestTarget,
  parsePullRequestUrl,
  prDisplayState,
  pullRequestFromShell,
  samePrSummary,
  samePullRequest,
  type PrActionResult,
  type PrAutoFixStatus,
  type PrAutoReviewStatus,
  type PrBarSnapshot,
  type PrBarState,
  type PrBindOutcome,
  type PrBinding,
  type PrBindingSource,
  type PrGhStatus,
  type PrOption,
  type PrRef,
  type PrRole,
  type PrSnapshot,
  type PrSummary,
  type PrSummaryEvent,
} from '@shared/pullRequest';
import { needsRepository, resolveReviewTarget, reviewCommandsIn, type ReviewCommand } from '@shared/reviewStatus';
import { GhError } from './gh';
import type { PrBindingStore } from './PrBindingStore';
import type { ReviewTracker } from './ReviewTracker';
import type { PrGithub } from './github';
import { shouldAutoArchive } from './autoArchive';
import { DEFAULT_AUTO_FIX_ATTEMPTS, parseAutoFixAttempts } from '@shared/autoFixSetting';
import {
  PR_AUTOMATION_OPTIONS,
  PR_REVIEW_AUTOMATION_KEYS,
  PR_REVIEW_DEFAULT_OPTION,
  type PrAutomationDefaults,
} from '@shared/prAutomationDefaults';
import { SHELL_TOOLS, autoFixBudget, planAutoFix } from './autoFix';
import { AUTO_REVIEW_SETTLE_MS, autoReviewBudget, planAutoReview } from './autoReview';
import { desktopMergeReadiness } from './autoMerge';
import { MAX_BATCH, mergeMethodFor } from './github';
import { POLL_MS, alignToTick, pollDelay } from './pollSchedule';
import { prIconStatus, type PrIconStatus } from '@shared/prAttention';

/** Branches a PR lookup is never made for: a PR "for main" is someone else's fork, not this session's work. */
const UNOWNED_BRANCHES = new Set(['main', 'master', 'develop', 'HEAD']);

/** How long a branch with no PR is believed to still have none. */
const BRANCH_LOOKUP_TTL_MS = 10 * 60_000;

/** gh processes allowed at once across every conversation, so opening many sessions cannot fork a crowd. */
const MAX_CONCURRENT_GH = 2;

/** After the agent pushes to a bound PR, checks restart; read again once GitHub has noticed. */
const AFTER_PUSH_MS = 15_000;

/** GitHub can take a moment to list a review it just accepted. */
const AFTER_POST_MS = 2_000;

/** A missing or signed-out gh is re-tried on opening a conversation at most this often. */
const GH_RETRY_MS = 60_000;

/** Leave room for the GitHub response time before the dialog's next 30s tick. */
const SELECTED_AGENT_STALE_MS = 25_000;

/**
 * How long after enqueueing a PR missing from the queue with no removal recorded is still
 * taken for GitHub catching up, rather than the queue having let it go.
 */
const ENQUEUE_SETTLE_MS = 60_000;

/** The first read of an armed PR nobody has opened is spread over this window, so a launch does not read them all at once. */
const UNOPENED_JITTER_MS = 60_000;

const PUSH_COMMAND = /(^|[\s;&|(])git\s+push\b/;

/** formatOutcome's footer for a command that exited 0; see shellTools. */
const EXITED_CLEANLY = /\n\[exit 0\](?:\n\[no output\])?\s*$/;

export interface PrTimers {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: PrTimers = {
  set: (callback, ms) => {
    const handle = setTimeout(callback, ms);
    handle.unref?.();
    return handle;
  },
  clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface PrChatHooks {
  /** Whether the conversation is a Code session; a pasted PR binds only there. */
  isCode(sessionId: string): Promise<boolean>;
  /**
   * Where a Code session runs and the branch checked out there; null for anything else. `live`
   * reads the checkout before the recorded branch, which the agent may have renamed since.
   */
  project(
    sessionId: string,
    options?: { live?: boolean }
  ): Promise<{ workingDirectory: string; branch: string | null } | null>;
  /** Move the conversation to the sidebar's Archived section. */
  archive(sessionId: string): Promise<void>;
  /** Whether a turn is running in the conversation. */
  isBusy(sessionId: string): boolean;
  /** Start an auto-fix or auto review turn through the conversation's queue; resolves once it is accepted or refused. */
  startAutoFix(sessionId: string, prompt: string, origin: ChatAutomaticOrigin): Promise<AutomaticTurnResult>;
}

export interface PrMonitorLogger {
  debug(message: string): void;
  warn(message: string): void;
}

export interface PrMonitorDeps {
  store: PrBindingStore;
  github: PrGithub;
  chat: PrChatHooks;
  emit(state: PrBarState): void;
  /** The sidebar's per-conversation PR icon changed. Sent only on a change. */
  emitSummary?(event: PrSummaryEvent): void;
  logger: PrMonitorLogger;
  now?: () => number;
  timers?: PrTimers;
  random?: () => number;
  /** How long a read waits for others to share its query, in ms. */
  batchWindowMs?: number;
  /** The Settings attempt budget, read at start and on each tick of the box; the default without it. */
  autoFixAttempts?: () => Promise<number>;
  /** The Settings defaults a newly bound PR's automations start from; all off without it. */
  automationDefaults?: () => Promise<PrAutomationDefaults>;
  /** Review sub-sessions' GitHub outcome, fed the same tool and turn events; see ReviewTracker. */
  reviews?: ReviewTracker;
}

/** Reads that land within this long of each other go to GitHub as one query; see readTogether. */
const BATCH_WINDOW_MS = 10;

interface QueuedRead {
  ref: PrRef;
  threads: boolean;
  queue: boolean;
  reviews: boolean;
  resolve(snapshot: PrSnapshot): void;
  reject(err: unknown): void;
}

interface Live {
  snapshot: PrSnapshot | null;
  error?: string;
  /** The last read found no such PR: a typo or an issue number, which must not hold a pin. */
  missing?: boolean;
  /** The read in flight, so a second ask joins it rather than starting another gh. */
  inflight: Promise<void> | null;
  failures: number;
  timer?: unknown;
  /** What the bar says about auto-merge while it is on: what it is waiting for, or that it is queued. */
  mergeNote?: string;
  /** Why auto-merge stopped. Kept after the box unchecks itself, so the popover can still say why. */
  mergeError?: string;
  /** Where the PR sits in its base branch's merge queue, while it does. */
  queued?: { position: number };
  /** An option change in progress; a read landing meanwhile leaves the automations alone. */
  changing?: boolean;
  /** A merge this app started and has not heard back on. */
  merging?: boolean;
  /** Read sooner than the cadence says, once: after a push or a merge something is about to change. */
  nudge?: number;
  autoFix?: { status: PrAutoFixStatus; note?: string; conflicts?: boolean };
  /** The auto-fix decision under way; the next one waits for it so two cannot spend one failure twice. */
  autoFixing?: Promise<void>;
  autoReview?: { status: PrAutoReviewStatus; note?: string };
  /** The auto review decision under way; serialised like autoFixing. */
  autoReviewing?: Promise<void>;
  /** The head this launch last read and when it first saw it, for auto review's settle window. */
  headSeen?: { sha: string; at: number };
}

/**
 * Binds conversations to pull requests, keeps what the bar draws, and decides when to read.
 *
 * Nothing here touches GitHub at launch. Only conversations bound to an OPEN PR are ever read
 * on a timer, at the cadence pollDelay sets; a merged or closed PR, a dismissed bar with nothing
 * armed, and an unopened conversation with nothing armed are never read again on their own.
 */
export class PrMonitor {
  protected readonly live = new Map<string, Live>();
  protected gh: PrGhStatus = 'ok';
  /** Which conversation each window has on screen, keyed by its webContents id. */
  protected readonly onScreen = new Map<number, string>();
  /** Conversations opened since launch. */
  protected readonly opened = new Set<string>();
  private readonly branchLookups = new Map<string, number>();
  private running = 0;
  private readonly waiting: (() => void)[] = [];
  protected disposed = false;
  /** Set when GitHub reports a rate limit; every read waits until then. */
  private pausedUntil = 0;
  private ghFailedAt = 0;
  private queuedReads: QueuedRead[] = [];
  private batchTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly timers: PrTimers;
  /** What the sidebar was last told, per conversation; built on first use. */
  private sidebar: Map<string, PrSummary> | null = null;
  /** The Settings budget as last read, so drawing a bar never waits on it. */
  private autoFixLimit = DEFAULT_AUTO_FIX_ATTEMPTS;

  constructor(protected readonly deps: PrMonitorDeps) {
    this.timers = deps.timers ?? realTimers;
  }

  /**
   * Arm the slow timer for PRs that have an automation on and are not known to be finished.
   * No read happens here: the first one is a full unopened interval away.
   */
  async start(): Promise<void> {
    await this.readAutoFixLimit();
    const all = await this.deps.store.all();
    for (const [sessionId, binding] of all) {
      if (isFinishedState(binding.lastState) || !this.armed(binding)) continue;
      const jitter = Math.floor((this.deps.random ?? Math.random)() * UNOPENED_JITTER_MS);
      this.arm(sessionId, POLL_MS.unopenedArmed + jitter);
    }
  }

  protected now(): number {
    return (this.deps.now ?? Date.now)();
  }

  protected entry(sessionId: string): Live {
    let live = this.live.get(sessionId);
    if (!live) {
      live = { snapshot: null, inflight: null, failures: 0 };
      this.live.set(sessionId, live);
    }
    return live;
  }

  protected isOnScreen(sessionId: string): boolean {
    for (const id of this.onScreen.values()) if (id === sessionId) return true;
    return false;
  }

  /**
   * A window now shows `sessionId` (or nothing). Answers with what the bar should draw right
   * away, and starts a read when the one in hand is missing or stale.
   */
  async watch(viewer: number, sessionId: string | null): Promise<PrBarState | null> {
    const previous = this.onScreen.get(viewer);
    if (sessionId) this.onScreen.set(viewer, sessionId);
    else this.onScreen.delete(viewer);
    // The conversation that just left the screen drops to the slower cadence.
    if (previous && previous !== sessionId) void this.schedule(previous);
    if (!sessionId) return null;
    this.opened.add(sessionId);

    if (this.gh !== 'ok' && this.now() - this.ghFailedAt > GH_RETRY_MS) this.gh = 'ok';
    const binding = await this.deps.store.get(sessionId);
    if (!binding) {
      void this.lookUpBranch(sessionId);
      return null;
    }
    if (!binding.dismissed && this.wantsRead(sessionId, binding)) void this.read(sessionId);
    else void this.schedule(sessionId);
    return this.state(sessionId, binding);
  }

  /** Inspect a selected agent without changing the window's conversation watch. */
  async getState(sessionId: string): Promise<PrBarState | null> {
    if (this.gh !== 'ok' && this.now() - this.ghFailedAt > GH_RETRY_MS) this.gh = 'ok';
    const binding = await this.deps.store.get(sessionId);
    if (!binding || binding.dismissed) return null;
    if (this.wantsRead(sessionId, binding, SELECTED_AGENT_STALE_MS)) void this.read(sessionId);
    return this.state(sessionId, binding);
  }

  /** The stored binding as it stands, without reading GitHub or scheduling a poll. */
  async bindingOf(sessionId: string): Promise<PrBinding | null> {
    return (await this.deps.store.get(sessionId)) ?? null;
  }

  /** A window closed. */
  unwatch(viewer: number): void {
    const previous = this.onScreen.get(viewer);
    this.onScreen.delete(viewer);
    if (previous) void this.schedule(previous);
  }

  /** Whether opening this conversation should start a read: nothing in hand, or it went stale. */
  protected wantsRead(sessionId: string, binding: PrBinding, staleMs: number = POLL_MS.onScreenActive): boolean {
    if (this.gh !== 'ok' || this.now() < this.pausedUntil) return false;
    const snapshot = this.live.get(sessionId)?.snapshot ?? binding.finalSnapshot;
    if (!snapshot) return true;
    return snapshot.state === 'OPEN' && this.now() - snapshot.fetchedAt > staleMs;
  }

  /**
   * A tool finished somewhere. Only a shell command that created a PR or pushed a branch with
   * one can bind; see pullRequestFromShell.
   */
  observeToolEnd(sessionId: string, call: ChatToolCall): void {
    this.deps.reviews?.observeToolEnd(sessionId, call);
    if (!SHELL_TOOLS.has(call.name) || call.status !== 'done') return;
    const command = typeof call.input.command === 'string' ? call.input.command : '';
    const ref = pullRequestFromShell(command, call.preview ?? '');
    if (ref) {
      void this.bind(sessionId, ref, 'shell').catch(err => this.deps.logger.warn(`PR: bind failed: ${err}`));
      return;
    }
    const post = EXITED_CLEANLY.test(call.preview ?? '')
      ? reviewCommandsIn(command)
          .filter(found => found.kind === 'post')
          .pop()
      : undefined;
    if (post) {
      void this.bindReview(sessionId, post).catch(err => this.deps.logger.warn(`PR: review bind failed: ${err}`));
    }
    if (PUSH_COMMAND.test(command) && this.live.has(sessionId)) this.nudge(sessionId, AFTER_PUSH_MS);
    if (isBindingCommand(command) && EXITED_CLEANLY.test(call.preview ?? '')) {
      void this.lookUpAfterShell(sessionId).catch(err => this.deps.logger.warn(`PR: branch lookup failed: ${err}`));
    }
  }

  /** A tool call started, or parked at the approval gate. Only review tracking cares. */
  observeToolStart(sessionId: string, call: ChatToolCall): void {
    this.deps.reviews?.observeToolStart(sessionId, call);
  }

  get reviews(): ReviewTracker | undefined {
    return this.deps.reviews;
  }

  /** When the pause GitHub's rate limit set ends (ms since epoch); 0 when none. */
  readsPausedUntil(): number {
    return this.pausedUntil;
  }

  /** The user pasted a URL. Always replaces what was there, unless auto-merge is armed on it. */
  async bindManual(sessionId: string, url: string): Promise<PrActionResult> {
    const outcome = await this.bindExplicit(
      sessionId,
      'manual',
      () => parsePullRequestUrl(url) ?? 'That is not a GitHub pull request URL.'
    );
    return outcome.ok ? { ok: true } : outcome;
  }

  /**
   * The agent, at the user's word: bindManual's guards, plus `owner/repo#N` and a bare `#N`
   * resolved in the repo of the PR bound now.
   */
  async bindForAgent(sessionId: string, target: string, role?: PrRole): Promise<PrBindOutcome> {
    return this.bindExplicit(
      sessionId,
      'agent',
      current => {
        const ref = parsePullRequestTarget(target, current);
        if (ref) return ref;
        const digits = /^#?(\d+)$/.exec(target.trim())?.[1];
        if (!current && digits && isPrNumber(Number(digits))) {
          return 'No pull request is bound yet, so a bare number names no repository. Give the full URL or owner/repo#N.';
        }
        return 'That is not a GitHub pull request URL, owner/repo#N, or #N.';
      },
      role
    );
  }

  private async bindExplicit(
    sessionId: string,
    source: 'manual' | 'agent',
    resolve: (current: PrBinding | null) => PrRef | string,
    role?: PrRole
  ): Promise<PrBindOutcome> {
    if (!(await this.deps.chat.isCode(sessionId))) {
      return { ok: false, error: 'Pull requests can only be added to a Code conversation.' };
    }
    const current = await this.deps.store.get(sessionId);
    const ref = resolve(current);
    if (typeof ref === 'string') return { ok: false, error: ref };
    if (current?.autoMerge) {
      if (!samePullRequest(current, ref)) {
        return { ok: false, error: `Turn off auto-merge on #${current.number} before binding another PR.` };
      }
      if (role && current.role !== role) {
        return { ok: false, error: `Turn off auto-merge on #${current.number} before changing its role.` };
      }
    }
    await this.bind(sessionId, ref, source, role);
    return { ok: true, pr: ref };
  }

  /**
   * Bind, or re-bind. The same PR keeps its options and its dismissal (an explicit bind lifts
   * that, and marks a detected PR as chosen). A detection never replaces a PR with automation
   * armed - it must not silently abandon an auto-merge the user switched on - nor one the user
   * or agent chose, until that one is merged or closed.
   */
  protected async bind(sessionId: string, ref: PrRef, source: PrBindingSource, role?: PrRole): Promise<void> {
    const current = await this.deps.store.get(sessionId);
    const explicit = isExplicitBinding(source);
    const same = current && samePullRequest(current, ref);
    if (source !== 'review' && (role ?? (same ? current.role : undefined)) !== 'reviewer') {
      this.deps.reviews?.observeBinding(sessionId, ref);
    }
    if (current && same && (!role || current.role === role)) {
      if (!explicit) return;
      const undismiss = current.dismissed === true;
      if (undismiss || !isExplicitBinding(current.source)) {
        await this.deps.store.set(sessionId, {
          ...current,
          source: isExplicitBinding(current.source) ? current.source : source,
          dismissed: false,
        });
      }
      if (undismiss) {
        if (current.finalSnapshot) await this.publish(sessionId);
        else void this.read(sessionId);
      }
      return;
    }
    const contested = current && !explicit && !current.dismissed && !this.armed(current);
    // A pin that rests on a state saved before this launch may be stale: the chosen PR can have
    // merged since, and a follow-up PR must then bind. One read settles it.
    if (contested && this.pinned(sessionId, current) && !this.live.get(sessionId)?.snapshot) {
      await this.read(sessionId);
    }
    // A finished PR has nothing left to automate, so its options no longer hold the binding.
    const holding =
      current && (this.armed(current) ? !this.finished(sessionId, current) : this.pinned(sessionId, current));
    if (current && !explicit && !current.dismissed && holding) {
      this.deps.logger.debug(`PR: kept #${current.number} on ${sessionId}; it has automation armed or was chosen`);
      return;
    }
    const binding: PrBinding = { ...ref, source, boundAt: new Date(this.now()).toISOString(), ...(role && { role }) };
    await this.deps.store.set(sessionId, binding);
    this.disarm(sessionId);
    this.live.delete(sessionId);
    this.deps.logger.debug(`PR: bound ${sessionId} to ${ref.url} (${source})`);
    await this.publish(sessionId);
    void this.read(sessionId);
    void this.applyAutomationDefaults(sessionId, binding).catch(err =>
      this.deps.logger.warn(`PR: could not apply automation defaults: ${err}`)
    );
  }

  /**
   * Switch on what Settings says a new PR starts with, through setOption as if each box were
   * ticked. Waits for the first read so a PR already merged or closed gets nothing, and skips a
   * binding replaced meanwhile. A refused auto-merge shows its reason under the unchecked box.
   * The first read also settles the role, which picks the set: the author defaults for the user's
   * own PR, the review defaults for someone else's.
   */
  protected async applyAutomationDefaults(sessionId: string, bound: PrBinding): Promise<void> {
    const read = this.deps.automationDefaults;
    if (!read) return;
    const defaults = await read();
    const authorWanted = PR_AUTOMATION_OPTIONS.filter(option => defaults[option]);
    const reviewWanted = PR_REVIEW_AUTOMATION_KEYS.filter(key => defaults[key]).map(
      key => PR_REVIEW_DEFAULT_OPTION[key]
    );
    if (authorWanted.length === 0 && reviewWanted.length === 0) return;
    await this.read(sessionId);
    const reviewer = isReviewerBinding(await this.deps.store.get(sessionId));
    for (const option of reviewer ? reviewWanted : authorWanted) {
      const current = await this.deps.store.get(sessionId);
      if (!current || current.dismissed || current.boundAt !== bound.boundAt || !samePullRequest(current, bound)) {
        return;
      }
      if (isReviewerBinding(current) !== reviewer || this.finished(sessionId, current)) return;
      if (current[option] === true) continue;
      const result = await this.setOption(sessionId, option, true);
      if (!result.ok && option === 'autoMerge') {
        this.entry(sessionId).mergeError = `Auto-merge was not turned on: ${result.error}`;
        await this.publish(sessionId);
      }
    }
  }

  /**
   * The session posted a review (`gh pr review`, or a POST to the reviews API). Binds that PR only
   * when the session has no unfinished PR of its own, so reviewing from an author's session never
   * takes its bar away. Whose PR it is gets settled by the first read; see roleFor.
   */
  protected async bindReview(sessionId: string, command: ReviewCommand): Promise<void> {
    if (!(await this.deps.chat.isCode(sessionId))) return;
    let repo: { owner: string; repo: string } | null = null;
    if (needsRepository(command)) {
      const project = await this.deps.chat.project(sessionId).catch(() => null);
      repo = project ? await this.deps.github.repositoryAt(project.workingDirectory).catch(() => null) : null;
    }
    const ref = resolveReviewTarget(command, repo);
    if (!ref) return;
    const current = await this.deps.store.get(sessionId);
    if (current && samePullRequest(current, ref)) {
      // The verdict just posted changes what the bar shows.
      if (this.live.has(sessionId)) this.nudge(sessionId, AFTER_POST_MS);
      return;
    }
    if (current && !current.dismissed && !this.finished(sessionId, current)) return;
    await this.bind(sessionId, ref, 'review');
  }

  /** A PR the user or agent chose, and not known to be finished; a follow-up PR may replace a merged one. */
  private pinned(sessionId: string, binding: PrBinding): boolean {
    if (!isExplicitBinding(binding.source)) return false;
    if (this.live.get(sessionId)?.missing) return false;
    return !isFinishedState(this.live.get(sessionId)?.snapshot?.state ?? binding.lastState);
  }

  protected armed(binding: PrBinding): boolean {
    return (
      binding.autoFix === true ||
      binding.autoMerge === true ||
      binding.autoArchive === true ||
      binding.autoReview === true
    );
  }

  /** Close the bar for this conversation. Refused while auto-merge is armed, so it is never armed out of sight. */
  async dismiss(sessionId: string): Promise<PrActionResult> {
    const current = await this.deps.store.get(sessionId);
    if (!current) return { ok: true };
    if (current.autoMerge) return { ok: false, error: 'Turn off auto-merge before closing this bar.' };
    await this.deps.store.set(sessionId, {
      ...current,
      dismissed: true,
      autoFix: false,
      autoArchive: false,
      autoReview: false,
    });
    this.disarm(sessionId);
    await this.publish(sessionId);
    return { ok: true };
  }

  async setOption(sessionId: string, option: PrOption, enabled: boolean): Promise<PrActionResult> {
    const binding = await this.deps.store.get(sessionId);
    if (!binding || binding.dismissed) return { ok: false, error: 'This conversation has no pull request.' };
    const known = this.live.get(sessionId)?.snapshot?.state ?? binding.lastState;
    if (enabled && isFinishedState(known)) {
      return { ok: false, error: `#${binding.number} is ${known.toLowerCase()}; there is nothing left to automate.` };
    }
    const reviewer = isReviewerBinding(binding);
    if (enabled && option === 'autoReview' && !reviewer) {
      return { ok: false, error: 'Auto review is only for a pull request someone else wrote.' };
    }
    // Auto-fix pushes to the PR's branch, which is the author's to change, not the reviewer's.
    if (enabled && option === 'autoFix' && reviewer) {
      return { ok: false, error: 'Auto-fix is only for your own pull request.' };
    }
    let result: PrActionResult = { ok: true };
    if (option === 'autoArchive') {
      await this.deps.store.set(sessionId, { ...binding, autoArchive: enabled });
    } else if (option === 'autoMerge') {
      result = await this.changeAutoMerge(sessionId, enabled);
    } else if (option === 'autoReview') {
      const limit = enabled ? await this.readAutoFixLimit() : 0;
      await this.deps.store.update(sessionId, current => ({
        ...current,
        autoReview: enabled,
        ...(enabled ? { autoReviewAttempts: 0, autoReviewMax: limit } : {}),
      }));
      this.entry(sessionId).autoReview = { status: enabled ? 'watching' : 'off' };
      if (enabled) void this.read(sessionId);
    } else {
      // Checking the box is fresh consent, so the attempt budget refills to the current setting.
      // What was already handled stays handled: the same failure or comment is never sent twice.
      const limit = enabled ? await this.readAutoFixLimit() : 0;
      await this.deps.store.update(sessionId, current => ({
        ...current,
        autoFix: enabled,
        ...(enabled ? { autoFixAttempts: 0, autoFixMax: limit } : {}),
      }));
      const live = this.entry(sessionId);
      live.autoFix = { status: enabled ? 'watching' : 'off' };
      // Threads are only read while auto-fix is on, so turning it on needs a read that has them.
      if (enabled) void this.read(sessionId);
    }
    await this.schedule(sessionId);
    await this.publish(sessionId);
    return result;
  }

  private async readAutoFixLimit(): Promise<number> {
    const read = this.deps.autoFixAttempts;
    if (read) this.autoFixLimit = parseAutoFixAttempts(await read().catch(() => this.autoFixLimit));
    return this.autoFixLimit;
  }

  /**
   * A new Settings budget. Raising it raises every open PR with auto-fix on, so one that gave up
   * carries on without a re-check. Lowering it leaves those PRs on the budget they were ticked
   * for, so none is stopped under a count it already started on; each takes the lower value the
   * next time its box is ticked. One store write however many PRs change.
   */
  async setAutoFixAttempts(attempts: number): Promise<void> {
    const limit = parseAutoFixAttempts(attempts);
    this.autoFixLimit = limit;
    const raised = await this.deps.store.updateEach(binding =>
      binding.autoFix && !binding.dismissed && !isFinishedState(binding.lastState) && autoFixBudget(binding) < limit
        ? { ...binding, autoFixMax: limit }
        : null
    );
    const changed = new Set(raised);
    for (const [sessionId, live] of this.live) {
      if (live.autoFix?.status !== 'exhausted') continue;
      if (changed.has(sessionId)) {
        live.autoFix = { status: 'watching' };
        // Whatever it gave up on is still unhandled, so a read now picks it back up.
        void this.read(sessionId);
        continue;
      }
      // Its note names what a re-check would grant, which just changed.
      const binding = await this.deps.store.get(sessionId);
      if (!binding?.autoFix) continue;
      live.autoFix = this.exhaustedStatus(autoFixBudget(binding));
      changed.add(sessionId);
    }
    for (const sessionId of this.onScreen.values()) {
      if (await this.deps.store.get(sessionId)) changed.add(sessionId);
    }
    for (const sessionId of changed) await this.publish(sessionId);
  }

  private exhaustedStatus(budget: number): { status: 'exhausted'; note: string } {
    return {
      status: 'exhausted',
      note: `Auto-fix gave up after ${budget} attempts. Re-check the box to allow ${this.autoFixLimit} more.`,
    };
  }

  /**
   * Arm or disarm auto-merge for this PR. Merging is irreversible, so the box only ever moves
   * after the change has actually happened: arming waits for GitHub to accept `--auto`, and
   * disarming waits for `--disable-auto` to succeed (or for GitHub to show nothing armed).
   */
  private async changeAutoMerge(sessionId: string, enabled: boolean): Promise<PrActionResult> {
    const live = this.entry(sessionId);
    if (live.changing) return { ok: false, error: 'Still applying the last change.' };
    live.changing = true;
    try {
      // A read already under way answers for the state before this change; let it land first.
      await live.inflight;
      return enabled ? await this.armAutoMerge(sessionId) : await this.disarmAutoMerge(sessionId);
    } finally {
      live.changing = false;
    }
  }

  private async armAutoMerge(sessionId: string): Promise<PrActionResult> {
    await this.read(sessionId);
    const live = this.entry(sessionId);
    const snapshot = live.snapshot;
    const binding = await this.deps.store.get(sessionId);
    if (!binding || !snapshot) return { ok: false, error: live.error ?? 'Could not read the pull request.' };
    if (snapshot.state !== 'OPEN') return { ok: false, error: 'The pull request is not open.' };
    const method = mergeMethodFor(snapshot);
    if (!method && !snapshot.mergeQueue?.enabled)
      return { ok: false, error: 'This repository allows no merge method.' };

    if (snapshot.repoSettings.autoMergeAllowed && method) {
      try {
        await this.withGh(() => this.deps.github.enableAutoMerge(binding, method));
      } catch (err) {
        return { ok: false, error: `GitHub refused auto-merge: ${this.noteGhFailure(err)}` };
      }
      await this.deps.store.update(sessionId, current => ({ ...current, autoMerge: true, autoMergeMode: 'github' }));
      delete live.mergeNote;
      delete live.mergeError;
      // Not `changing` any more: this read should reconcile, which covers GitHub having merged
      // straight away because the PR was already clean.
      live.changing = false;
      await this.read(sessionId);
      return { ok: true };
    }

    await this.deps.store.update(sessionId, current => ({ ...current, autoMerge: true, autoMergeMode: 'desktop' }));
    delete live.mergeError;
    live.changing = false;
    await this.reconcileAutoMerge(sessionId, snapshot);
    return { ok: true };
  }

  private async disarmAutoMerge(sessionId: string): Promise<PrActionResult> {
    const live = this.entry(sessionId);
    const binding = await this.deps.store.get(sessionId);
    if (!binding?.autoMerge) return { ok: true };
    if (live.merging) return { ok: false, error: 'A merge is already under way and cannot be called back.' };
    if (binding.autoMergeMode !== 'github' && live.queued) {
      return { ok: false, error: 'It is in the merge queue. Remove it from the queue on GitHub to stop the merge.' };
    }
    if (binding.autoMergeMode === 'github') {
      try {
        await this.withGh(() => this.deps.github.disableAutoMerge(binding));
      } catch (err) {
        // `--disable-auto` fails when nothing is armed any more; only that case may uncheck the box.
        await this.read(sessionId);
        if (live.snapshot?.autoMergeArmed !== false) {
          return { ok: false, error: `Could not turn off auto-merge: ${this.noteGhFailure(err)}` };
        }
      }
    }
    await this.deps.store.update(sessionId, current => withoutQueueMark({ ...current, autoMerge: false }));
    delete live.mergeNote;
    delete live.mergeError;
    return { ok: true };
  }

  /**
   * After a read: keep the stored auto-merge flag honest, and in desktop mode merge - or, on a
   * base branch with a merge queue, enqueue - once the PR is ready. Skipped while the user is
   * mid-change, whose own path does this afterwards.
   */
  private async reconcileAutoMerge(sessionId: string, snapshot: PrSnapshot): Promise<void> {
    const live = this.entry(sessionId);
    if (live.changing || live.merging) return;
    const entry = snapshot.state === 'OPEN' ? snapshot.mergeQueue?.entry : undefined;
    live.queued = entry ? { position: entry.position } : undefined;
    const binding = await this.deps.store.get(sessionId);
    if (!binding?.autoMerge) return;

    if (snapshot.state !== 'OPEN') {
      await this.deps.store.update(sessionId, current => withoutQueueMark({ ...current, autoMerge: false }));
      delete live.mergeNote;
      return;
    }

    if (entry) {
      live.mergeNote = queuedNote(entry.position);
      if (binding.autoMergeMode !== 'github' && !binding.mergeQueuedAt) {
        await this.deps.store.update(sessionId, current => ({ ...current, mergeQueuedAt: this.isoNow() }));
      }
      return;
    }

    if (binding.autoMergeMode === 'github') {
      if (snapshot.autoMergeArmed) {
        delete live.mergeNote;
        return;
      }
      // GitHub disarms it on its own - a push from someone without write access, a base change.
      await this.deps.store.update(sessionId, current => ({ ...current, autoMerge: false }));
      live.mergeNote = 'GitHub turned auto-merge off for this PR.';
      return;
    }

    if (binding.mergeQueuedAt) {
      const ejection = queueEjection(binding.mergeQueuedAt, snapshot, this.now());
      if (ejection === 'settling') {
        live.mergeNote = queuedNote(0);
        return;
      }
      // Not queued again: the queue ejecting it is GitHub saying the merged result failed, and
      // this PR's own checks, which are what readiness reads, may well still be green.
      await this.deps.store.update(sessionId, current => withoutQueueMark({ ...current, autoMerge: false }));
      delete live.mergeNote;
      live.mergeError = `Auto-merge stopped: the merge queue removed this PR${ejection.reason ? `: ${ejection.reason}` : '.'}`;
      return;
    }

    const readiness = desktopMergeReadiness(snapshot);
    if (!readiness.ready) {
      live.mergeNote = readiness.reason;
      return;
    }
    live.merging = true;
    live.mergeNote = readiness.via === 'queue' ? 'Adding to the merge queue...' : 'Merging...';
    void this.publish(sessionId);
    try {
      if (readiness.via === 'queue') {
        const nodeId = snapshot.nodeId;
        if (!nodeId) throw new Error('GitHub did not say which pull request to queue.');
        const position = await this.withGh(() => this.deps.github.enqueue(nodeId, snapshot.headSha));
        await this.deps.store.update(sessionId, current => ({ ...current, mergeQueuedAt: this.isoNow() }));
        live.queued = { position };
        live.mergeNote = queuedNote(position);
        this.deps.logger.debug(`PR: queued #${snapshot.number} at ${position} for ${sessionId}`);
      } else {
        await this.withGh(() => this.deps.github.merge(binding, readiness.method, snapshot.headSha));
        this.deps.logger.debug(`PR: merged #${snapshot.number} (${readiness.method}) for ${sessionId}`);
        delete live.mergeNote;
      }
    } catch (err) {
      // Disarmed rather than retried: a refused merge is GitHub saying something changed, and
      // trying again on every poll would be this app pushing at a door the user did not open.
      await this.deps.store.update(sessionId, current => ({ ...current, autoMerge: false }));
      delete live.mergeNote;
      const refused = readiness.via === 'queue' ? 'GitHub would not queue it' : 'GitHub refused the merge';
      live.mergeError = `Auto-merge stopped: ${refused}: ${this.noteGhFailure(err)}`;
    } finally {
      live.merging = false;
    }
    live.nudge = 2_000;
  }

  private isoNow(): string {
    return new Date(this.now()).toISOString();
  }

  async refresh(sessionId: string): Promise<void> {
    // A refresh is the user's way to say they have installed or signed in to gh.
    if (this.gh !== 'ok') this.gh = 'ok';
    await this.read(sessionId);
  }

  /**
   * A turn ended in this conversation. An auto-fix that was waiting for it goes now, from the
   * read already in hand; and since the turn may have pushed, the next read comes soon.
   */
  turnSettled(sessionId: string): void {
    this.deps.reviews?.turnSettled(sessionId);
    const live = this.live.get(sessionId);
    if (!live) return;
    if (live.autoReview?.status === 'started') {
      // The review it posted shows on the next read.
      live.autoReview = { status: 'watching' };
      this.nudge(sessionId, AFTER_POST_MS);
      void this.publish(sessionId);
    } else if (live.autoReview?.status === 'waiting' && live.snapshot) {
      const snapshot = live.snapshot;
      void this.evaluateAutoReview(sessionId, snapshot).then(() => this.publish(sessionId));
    }
    if (live.autoFix?.status === 'waiting' && live.snapshot) {
      const snapshot = live.snapshot;
      void this.evaluateAutoFix(sessionId, snapshot).then(() => this.publish(sessionId));
      return;
    }
    if (live.autoFix?.status === 'started') {
      live.autoFix = { status: 'watching', note: 'Waiting for checks on the pushed fix.' };
      this.nudge(sessionId, AFTER_PUSH_MS);
      void this.publish(sessionId);
    }
  }

  /** The conversation was deleted. */
  async forget(sessionId: string): Promise<void> {
    await this.deps.reviews?.forget(sessionId);
    this.disarm(sessionId);
    this.live.delete(sessionId);
    this.branchLookups.delete(sessionId);
    await this.deps.store.set(sessionId, null);
    await this.pushSummary(sessionId, null);
  }

  dispose(): void {
    this.disposed = true;
    this.deps.reviews?.dispose();
    for (const sessionId of this.live.keys()) this.disarm(sessionId);
    if (this.batchTimer) clearTimeout(this.batchTimer);
    this.batchTimer = undefined;
    for (const read of this.queuedReads.splice(0)) read.reject(new GhError('failed', 'The app is closing.'));
  }

  /** Read again in `ms`, replacing whatever timer was set. */
  protected arm(sessionId: string, ms: number): void {
    if (this.disposed) return;
    const live = this.entry(sessionId);
    if (live.timer !== undefined) this.timers.clear(live.timer);
    // On the shared grid, so reads due around the same time fire together and share a query.
    const wait = alignToTick(this.now(), Math.max(ms, this.pausedUntil - this.now()));
    live.timer = this.timers.set(() => {
      live.timer = undefined;
      void this.read(sessionId);
    }, wait);
  }

  /** Read again within `ms`, unless reading has stopped. Applied by the next schedule, which a running read will make. */
  protected nudge(sessionId: string, ms: number): void {
    const live = this.entry(sessionId);
    live.nudge = Math.min(live.nudge ?? ms, ms);
    if (!live.inflight) void this.schedule(sessionId);
  }

  protected disarm(sessionId: string): void {
    const live = this.live.get(sessionId);
    if (live?.timer === undefined) return;
    this.timers.clear(live.timer);
    live.timer = undefined;
  }

  /** Set the next read from what is known now, or stop reading. */
  protected async schedule(sessionId: string): Promise<void> {
    const binding = await this.deps.store.get(sessionId);
    const live = this.live.get(sessionId);
    if (!binding || this.gh !== 'ok') {
      this.disarm(sessionId);
      return;
    }
    const snapshot = live?.snapshot;
    const delay = pollDelay({
      state: snapshot?.state ?? binding.lastState,
      dismissed: binding.dismissed === true,
      onScreen: this.isOnScreen(sessionId),
      opened: this.opened.has(sessionId),
      armed: this.armed(binding),
      active:
        !snapshot ||
        snapshot.mergeable === 'UNKNOWN' ||
        !!live?.queued ||
        snapshot.checks.some(check => check.bucket === 'pending'),
      failures: live?.failures ?? 0,
    });
    const nudge = live?.nudge;
    if (live) delete live.nudge;
    if (delay === null) this.disarm(sessionId);
    else this.arm(sessionId, nudge === undefined ? delay : Math.min(delay, nudge));
  }

  /**
   * Binding (b): the Code session's branch already has an open PR. Asked once per conversation
   * per launch (and again after a quiet spell), only when it is opened, never at startup.
   */
  protected async lookUpBranch(sessionId: string): Promise<void> {
    const last = this.branchLookups.get(sessionId);
    if (last !== undefined && this.now() - last < BRANCH_LOOKUP_TTL_MS) return;
    if (this.gh !== 'ok') return;
    this.branchLookups.set(sessionId, this.now());
    const project = await this.deps.chat.project(sessionId).catch(() => null);
    const branch = project?.branch;
    if (!project || !branch || UNOWNED_BRANCHES.has(branch)) return;
    try {
      const url = await this.withGh(() => this.deps.github.findOpenForBranch(project.workingDirectory, branch));
      const ref = url ? parsePullRequestUrl(url) : null;
      if (ref && !(await this.deps.store.get(sessionId))) await this.bind(sessionId, ref, 'branch');
    } catch (err) {
      this.noteGhFailure(err);
    }
  }

  /**
   * A push or `gh pr create` succeeded but its output, cut for length, carried no PR URL. Asks
   * for the branch's PR at once, past the TTL. Skipped while an unfinished PR is bound: a push
   * to it prints no URL, and asking would only find it again.
   */
  protected async lookUpAfterShell(sessionId: string): Promise<void> {
    if (this.gh !== 'ok') return;
    const before = await this.deps.store.get(sessionId);
    if (before && !this.finished(sessionId, before)) return;
    this.branchLookups.set(sessionId, this.now());
    const project = await this.deps.chat.project(sessionId, { live: true }).catch(() => null);
    const branch = project?.branch;
    if (!project || !branch || UNOWNED_BRANCHES.has(branch)) return;
    try {
      const url = await this.withGh(() => this.deps.github.findOpenForBranch(project.workingDirectory, branch));
      const ref = url ? parsePullRequestUrl(url) : null;
      if (!ref) return;
      // Another bind may have landed while gh ran; bind keeps its own guards for the rest.
      const current = await this.deps.store.get(sessionId);
      if (current && !samePullRequest(current, before) && !this.finished(sessionId, current)) return;
      await this.bind(sessionId, ref, 'branch');
    } catch (err) {
      this.noteGhFailure(err);
    }
  }

  private finished(sessionId: string, binding: PrBinding): boolean {
    return isFinishedState(this.live.get(sessionId)?.snapshot?.state ?? binding.lastState);
  }

  /** One gh process per conversation at a time, and a small cap across all of them. */
  protected async withGh<T>(work: () => Promise<T>): Promise<T> {
    // A finished run hands its slot straight to the next waiter, so no third caller can slip
    // in between the release and the waiter waking.
    if (this.running >= MAX_CONCURRENT_GH) await new Promise<void>(resolve => this.waiting.push(resolve));
    else this.running += 1;
    try {
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.running -= 1;
    }
  }

  /**
   * One PR's snapshot, read in the same query as any other read asked for within the batch
   * window: with ten bound PRs whose timers share the grid, that is one gh process and one
   * GraphQL call per tick instead of ten.
   */
  protected readTogether(ref: PrRef, threads: boolean, queue = false, reviews = false): Promise<PrSnapshot> {
    return new Promise<PrSnapshot>((resolve, reject) => {
      this.queuedReads.push({ ref, threads, queue, reviews, resolve, reject });
      this.batchTimer ??= setTimeout(() => this.sendQueuedReads(), this.deps.batchWindowMs ?? BATCH_WINDOW_MS);
    });
  }

  private sendQueuedReads(): void {
    this.batchTimer = undefined;
    const queued = this.queuedReads.splice(0);
    for (let start = 0; start < queued.length; start += MAX_BATCH) {
      const chunk = queued.slice(start, start + MAX_BATCH);
      this.withGh(() =>
        this.deps.github.snapshots(chunk.map(({ ref, threads, queue, reviews }) => ({ ref, threads, queue, reviews })))
      ).then(
        results =>
          chunk.forEach((read, index) => {
            const result = results[index];
            if (result && !(result instanceof GhError)) read.resolve(result);
            else read.reject(result ?? new GhError('failed', 'GitHub sent no answer for this pull request'));
          }),
        err => chunk.forEach(read => read.reject(err))
      );
    }
  }

  /** Read the PR now, joining a read already running for this conversation. */
  protected read(sessionId: string): Promise<void> {
    const live = this.entry(sessionId);
    if (live.inflight) return live.inflight;
    // Published only once inflight is clear: a push from inside the read says `refreshing`, and
    // with nothing pushed after it the bar's spinner would turn forever.
    live.inflight = this.readOnce(sessionId).finally(() => {
      live.inflight = null;
      return this.publish(sessionId);
    });
    void this.publish(sessionId);
    return live.inflight;
  }

  private async readOnce(sessionId: string): Promise<void> {
    const binding = await this.deps.store.get(sessionId);
    if (!binding || this.disposed) return;
    const live = this.entry(sessionId);
    if (this.now() < this.pausedUntil) {
      await this.schedule(sessionId);
      return;
    }
    try {
      const ref: PrRef = { owner: binding.owner, repo: binding.repo, number: binding.number, url: binding.url };
      const snapshot = await this.readTogether(
        ref,
        this.wantsThreads(binding),
        binding.mergeQueuedAt !== undefined,
        wantsReviews(binding)
      );
      this.gh = 'ok';
      const current = await this.deps.store.get(sessionId);
      if (this.live.get(sessionId) !== live || !samePullRequest(current, binding) || current?.role !== binding.role) {
        return;
      }
      live.snapshot = snapshot;
      live.failures = 0;
      delete live.error;
      delete live.missing;
      await this.afterRead(sessionId, binding, snapshot);
    } catch (err) {
      live.error = this.noteGhFailure(err);
      live.failures += 1;
      live.missing = err instanceof GhError && err.kind === 'not-found';
      if (err instanceof GhError && err.kind === 'rate-limited') {
        this.pausedUntil = this.now() + POLL_MS.rateLimitPause;
        this.deps.logger.warn('PR: GitHub rate limit hit; pausing every PR read');
      }
    }
    await this.schedule(sessionId);
  }

  protected wantsThreads(binding: PrBinding): boolean {
    return binding.autoFix === true;
  }

  protected async afterRead(sessionId: string, binding: PrBinding, snapshot: PrSnapshot): Promise<void> {
    const live = this.entry(sessionId);
    if (live.headSeen?.sha !== snapshot.headSha) live.headSeen = { sha: snapshot.headSha, at: this.now() };
    // Re-read, not the copy the read started with: the user may have changed an option while gh ran.
    let current = (await this.deps.store.get(sessionId)) ?? binding;
    if (!current.role) {
      const role = roleFor(current, snapshot);
      await this.deps.store.update(sessionId, stored => ({ ...stored, role }));
      current = { ...current, role };
      // This read did not ask for the viewer's reviews, which the review bar draws.
      if (role === 'reviewer' && snapshot.viewerReview === undefined) this.nudge(sessionId, 0);
    }
    const archiving = shouldAutoArchive(current, snapshot.state);
    const finished = isFinishedState(snapshot.state);
    const draftChanged = (current.lastDraft === true) !== snapshot.isDraft;
    const icon = storedIcon(snapshot);
    if (
      current.lastState !== snapshot.state ||
      draftChanged ||
      !sameStoredIcon(current, icon) ||
      archiving ||
      finished ||
      current.finalSnapshot
    ) {
      const { finalSnapshot: _previous, lastAttention: _a, lastBehind: _b, lastAutoMerge: _m, ...rest } = current;
      // Recorded before archiving, so a crash in between errs toward not archiving twice.
      await this.deps.store.set(sessionId, {
        ...rest,
        lastState: snapshot.state,
        lastDraft: snapshot.isDraft,
        ...icon,
        ...(archiving ? { archivedOnClose: true } : {}),
        // Without checks: a finished bar draws none, and every launch reads this file whole.
        ...(finished ? { finalSnapshot: { ...forTheBar(snapshot), checks: [] } } : {}),
      });
    }
    if (archiving) {
      this.deps.logger.debug(`PR: #${snapshot.number} is ${snapshot.state.toLowerCase()}; archiving ${sessionId}`);
      await this.deps.chat.archive(sessionId).catch(err => this.deps.logger.warn(`PR: archive failed: ${err}`));
    }
    await this.reconcileAutoMerge(sessionId, snapshot);
    await this.evaluateAutoFix(sessionId, snapshot);
    await this.evaluateAutoReview(sessionId, snapshot);
  }

  /** Start an auto review turn if this read calls for one; see planAutoReview. One decision at a time, like auto-fix. */
  protected evaluateAutoReview(sessionId: string, snapshot: PrSnapshot): Promise<void> {
    const live = this.entry(sessionId);
    const next = (live.autoReviewing ?? Promise.resolve()).then(() => this.decideAutoReview(sessionId, snapshot));
    const settled = next.catch(err => this.deps.logger.warn(`PR: auto review failed: ${err}`));
    live.autoReviewing = settled;
    void settled.then(() => {
      if (live.autoReviewing === settled) delete live.autoReviewing;
    });
    return settled;
  }

  /** Records the attempt and its trigger before the turn starts, and gives both back if it is refused. */
  private async decideAutoReview(sessionId: string, snapshot: PrSnapshot): Promise<void> {
    const binding = await this.deps.store.get(sessionId);
    const live = this.entry(sessionId);
    if (!binding?.autoReview || !isReviewerBinding(binding)) {
      delete live.autoReview;
      return;
    }
    const budget = autoReviewBudget(binding);
    const headSeenAt = live.headSeen?.sha === snapshot.headSha ? live.headSeen.at : undefined;
    const plan = planAutoReview(binding, snapshot, {
      busy: this.deps.chat.isBusy(sessionId),
      now: this.now(),
      headSeenAt,
    });
    if (plan.kind === 'none') {
      if (live.autoReview?.status === 'started') return;
      if (live.autoReview?.status === 'exhausted' && (binding.autoReviewAttempts ?? 0) >= budget) return;
      live.autoReview = { status: 'watching' };
      return;
    }
    if (plan.kind === 'exhausted') {
      live.autoReview = {
        status: 'exhausted',
        note: `Auto review stopped after ${budget} reviews. Re-check the box to allow ${this.autoFixLimit} more.`,
      };
      return;
    }
    if (plan.kind === 'wait') {
      live.autoReview = { status: 'waiting', note: plan.note };
      const settleLeft = AUTO_REVIEW_SETTLE_MS - (this.now() - (headSeenAt ?? this.now()));
      if (settleLeft > 0) this.nudge(sessionId, settleLeft);
      return;
    }

    const attempts = (binding.autoReviewAttempts ?? 0) + 1;
    await this.deps.store.update(sessionId, current => ({
      ...current,
      autoReviewAttempts: attempts,
      autoReviewHandled: [...(current.autoReviewHandled ?? []), plan.fingerprint],
    }));
    live.autoReview = { status: 'started', note: `Reviewing: ${plan.summary} (attempt ${attempts} of ${budget}).` };
    const started = await this.deps.chat.startAutoFix(sessionId, plan.prompt, {
      kind: 'auto-review',
      prUrl: snapshot.url,
      prNumber: snapshot.number,
      summary: plan.summary,
    });
    if (started.ok) {
      this.deps.logger.debug(`PR: auto review attempt ${attempts} on #${snapshot.number} for ${sessionId}`);
      return;
    }
    await this.deps.store.update(sessionId, current => ({
      ...current,
      autoReviewAttempts: Math.max(0, (current.autoReviewAttempts ?? 0) - 1),
      autoReviewHandled: (current.autoReviewHandled ?? []).filter(key => key !== plan.fingerprint),
    }));
    live.autoReview = started.busy
      ? { status: 'waiting', note: 'Waiting for the current turn to finish.' }
      : { status: 'waiting', note: `Could not start auto review: ${started.error} Retrying on the next check.` };
  }

  /**
   * Start an auto-fix turn if this read calls for one; see planAutoFix for when it does. One
   * decision at a time per conversation: a read and a turn ending can both ask at once, and
   * the second must see what the first recorded.
   */
  protected evaluateAutoFix(sessionId: string, snapshot: PrSnapshot): Promise<void> {
    const live = this.entry(sessionId);
    const next = (live.autoFixing ?? Promise.resolve()).then(() => this.decideAutoFix(sessionId, snapshot));
    const settled = next.catch(err => this.deps.logger.warn(`PR: auto-fix failed: ${err}`));
    live.autoFixing = settled;
    void settled.then(() => {
      if (live.autoFixing === settled) delete live.autoFixing;
    });
    return settled;
  }

  /**
   * The attempt and what it covers are recorded BEFORE the turn starts, so a crash or a relaunch
   * can never send the same failure twice; a start that is refused gives both back.
   */
  private async decideAutoFix(sessionId: string, snapshot: PrSnapshot): Promise<void> {
    const binding = await this.deps.store.get(sessionId);
    const live = this.entry(sessionId);
    if (!binding?.autoFix) {
      delete live.autoFix;
      return;
    }
    const budget = autoFixBudget(binding);
    const exhausted = this.exhaustedStatus(budget);
    const plan = planAutoFix(binding, snapshot, this.deps.chat.isBusy(sessionId));
    if (plan.kind === 'none') {
      if (live.autoFix?.status === 'started') return;
      if (live.autoFix?.status === 'exhausted' && (binding.autoFixAttempts ?? 0) >= budget) return;
      // The post-push note stays only while the pushed fix's checks are still running.
      const running = snapshot.checks.some(check => check.bucket === 'pending');
      live.autoFix = {
        status: 'watching',
        note: running && live.autoFix?.status === 'watching' ? live.autoFix.note : undefined,
      };
      return;
    }
    if (plan.kind === 'exhausted') {
      live.autoFix = exhausted;
      return;
    }
    if (plan.kind === 'wait') {
      live.autoFix = { status: 'waiting', note: 'Waiting for the current turn to finish.' };
      return;
    }

    const attempts = (binding.autoFixAttempts ?? 0) + 1;
    await this.deps.store.update(sessionId, current => ({
      ...current,
      autoFixAttempts: attempts,
      autoFixHandled: [...(current.autoFixHandled ?? []), ...plan.fingerprints],
    }));
    live.autoFix = {
      status: 'started',
      note: `Fixing ${plan.summary} (attempt ${attempts} of ${budget}).`,
      ...(plan.fingerprints.some(key => key.startsWith('conflict:')) ? { conflicts: true } : {}),
    };
    const started = await this.deps.chat.startAutoFix(sessionId, plan.prompt, {
      kind: 'auto-fix',
      prUrl: snapshot.url,
      prNumber: snapshot.number,
      summary: plan.summary,
    });
    if (started.ok) {
      this.deps.logger.debug(`PR: auto-fix attempt ${attempts} on #${snapshot.number} for ${sessionId}`);
      return;
    }
    // Nothing was sent, so nothing is spent.
    const given = new Set(plan.fingerprints);
    await this.deps.store.update(sessionId, current => ({
      ...current,
      autoFixAttempts: Math.max(0, (current.autoFixAttempts ?? 0) - 1),
      autoFixHandled: (current.autoFixHandled ?? []).filter(key => !given.has(key)),
    }));
    live.autoFix = started.busy
      ? { status: 'waiting', note: 'Waiting for the current turn to finish.' }
      : { status: 'waiting', note: `Could not start auto-fix: ${started.error} Retrying on the next check.` };
  }

  /** Records a missing or signed-out gh as app-wide state, and returns the line to show. */
  protected noteGhFailure(err: unknown): string {
    if (err instanceof GhError) {
      if (err.kind === 'missing') this.gh = 'missing';
      if (err.kind === 'unauthenticated') this.gh = 'unauthenticated';
      if (err.kind === 'missing' || err.kind === 'unauthenticated') this.ghFailedAt = this.now();
      return err.message;
    }
    return err instanceof Error ? err.message : String(err);
  }

  /** What the bar draws. */
  protected async state(sessionId: string, known?: PrBinding | null): Promise<PrBarState> {
    const binding = known === undefined ? await this.deps.store.get(sessionId) : known;
    const live = this.live.get(sessionId);
    const snapshot = this.snapshotFor(sessionId, binding);
    return {
      sessionId,
      binding: binding && !binding.dismissed ? withoutFinal(binding) : null,
      ...(binding?.dismissed ? { dismissed: true } : {}),
      snapshot: snapshot ? forTheBar(snapshot) : null,
      gh: this.gh,
      ...(live?.error ? { error: live.error } : {}),
      refreshing: !!live?.inflight,
      autoMerge: {
        mode: binding?.autoMerge ? (binding.autoMergeMode ?? 'github') : null,
        ...(live?.mergeNote ? { note: live.mergeNote } : {}),
        ...(live?.mergeError ? { error: live.mergeError } : {}),
        ...(live?.queued ? { queued: live.queued } : {}),
      },
      autoFix: {
        status: binding?.autoFix ? (live?.autoFix?.status ?? 'watching') : 'off',
        attempts: binding?.autoFixAttempts ?? 0,
        max: binding?.autoFix ? autoFixBudget(binding) : this.autoFixLimit,
        ...(binding?.autoFix && live?.autoFix?.note ? { note: live.autoFix.note } : {}),
        ...(binding?.autoFix && live?.autoFix?.status === 'started' && live.autoFix.conflicts
          ? { conflicts: true }
          : {}),
      },
      autoReview: {
        status: binding?.autoReview ? (live?.autoReview?.status ?? 'watching') : 'off',
        attempts: binding?.autoReviewAttempts ?? 0,
        max: binding?.autoReview ? autoReviewBudget(binding) : this.autoFixLimit,
        ...(binding?.autoReview && live?.autoReview?.note ? { note: live.autoReview.note } : {}),
      },
    };
  }

  /** The read the bar draws from; the sidebar's summary reads the same one so the two agree. */
  private snapshotFor(sessionId: string, binding: PrBinding | null): PrBarSnapshot | null {
    return this.live.get(sessionId)?.snapshot ?? binding?.finalSnapshot ?? null;
  }

  /**
   * The sidebar's view of a conversation's PR, from what is already in hand. Falls back to the
   * state stored at the last read for a conversation not read since launch, and to nothing for
   * one never read at all. A dismissed bar has no icon either, so the two agree.
   */
  private summaryOf(sessionId: string, binding: PrBinding | null): PrSummary | null {
    if (!binding || binding.dismissed) return null;
    const snapshot = this.snapshotFor(sessionId, binding);
    // live.queued, which the bar's icon and chip also read: set from this launch's reads and the
    // app's own enqueue, never from the binding file. A PR sits in the queue for minutes, so a
    // stored flag would keep a row the app has not re-read queued long after it left.
    const queued = !!this.live.get(sessionId)?.queued;
    const repo = `${binding.owner}/${binding.repo}`;
    const appAutoMerge = binding.autoMerge === true;
    const reviewing = isReviewerBinding(binding) ? { reviewing: true } : {};
    if (snapshot) {
      return { number: binding.number, ...prIconStatus(snapshot, { queued, appAutoMerge }), repo, ...reviewing };
    }
    if (!binding.lastState) return null;
    const state = prDisplayState(binding.lastState, binding.lastDraft);
    // A finished PR will not change again, so its stored state is not merely last known.
    if (isFinishedState(binding.lastState)) return { number: binding.number, state, repo, ...reviewing };
    return {
      number: binding.number,
      state,
      ...storedExtras(binding, state === 'open'),
      stale: true,
      repo,
      ...reviewing,
    };
  }

  private async sidebarSummaries(): Promise<Map<string, PrSummary>> {
    if (this.sidebar) return this.sidebar;
    const built = new Map<string, PrSummary>();
    for (const [sessionId, binding] of await this.deps.store.all()) {
      const summary = this.summaryOf(sessionId, binding);
      if (summary) built.set(sessionId, summary);
    }
    this.sidebar ??= built;
    return this.sidebar;
  }

  /** Every conversation's PR icon, for a window that just opened. Reads the binding file, never GitHub. */
  async summaries(): Promise<PrSummaryEvent[]> {
    return [...(await this.sidebarSummaries())].map(([sessionId, summary]) => ({ sessionId, summary }));
  }

  private async pushSummary(sessionId: string, binding: PrBinding | null): Promise<void> {
    const known = await this.sidebarSummaries();
    const next = this.summaryOf(sessionId, binding);
    if (samePrSummary(known.get(sessionId), next)) return;
    if (next) known.set(sessionId, next);
    else known.delete(sessionId);
    this.deps.emitSummary?.({ sessionId, summary: next });
  }

  protected async publish(sessionId: string): Promise<void> {
    if (this.disposed) return;
    const binding = await this.deps.store.get(sessionId);
    this.deps.emit(await this.state(sessionId, binding));
    await this.pushSummary(sessionId, binding);
  }
}

/** The viewer's reviews ride along for a PR the conversation reviews, or may review: see roleFor. */
function wantsReviews(binding: PrBinding): boolean {
  return binding.role === 'reviewer' || (binding.role === undefined && binding.source === 'review');
}

/**
 * Whose PR this is, from its first read. A reviewer's only when someone else wrote it and the
 * session did not take it up as its own work: a PR found from its own push or `gh pr create`, or
 * one with auto-fix on, stays the author's bar.
 */
export function roleFor(binding: PrBinding, snapshot: PrSnapshot): PrRole {
  const { author, viewer } = snapshot;
  if (!author || !viewer || author.toLowerCase() === viewer.toLowerCase()) return 'author';
  if (binding.source === 'shell' || binding.source === 'branch' || binding.autoFix) return 'author';
  return 'reviewer';
}

type StoredIcon = Pick<PrBinding, 'lastAttention' | 'lastBehind' | 'lastAutoMerge'>;

/** The icon extras a read found, as the binding file keeps them: absent rather than false. */
function storedIcon(snapshot: PrSnapshot): StoredIcon {
  const icon = prIconStatus(snapshot, { queued: false, appAutoMerge: false });
  return {
    ...(icon.attention ? { lastAttention: icon.attention } : {}),
    ...(icon.behind ? { lastBehind: true } : {}),
    ...(icon.autoMerge ? { lastAutoMerge: true } : {}),
  };
}

function storedExtras(binding: PrBinding, open: boolean): Omit<PrIconStatus, 'state' | 'stale'> {
  if (!open) return {};
  return {
    ...(binding.lastAttention ? { attention: binding.lastAttention } : {}),
    ...(binding.lastBehind ? { behind: true } : {}),
    ...(binding.lastAutoMerge || binding.autoMerge ? { autoMerge: true } : {}),
  };
}

function sameStoredIcon(binding: PrBinding, icon: StoredIcon): boolean {
  return (
    binding.lastAttention === icon.lastAttention &&
    binding.lastBehind === icon.lastBehind &&
    binding.lastAutoMerge === icon.lastAutoMerge
  );
}

function forTheBar(snapshot: PrSnapshot): PrBarSnapshot {
  const { threads: _threads, changeRequests: _changeRequests, ...rest } = snapshot;
  return rest;
}

/** The bar already gets the snapshot on its own; no need to send it twice. */
function withoutFinal(binding: PrBinding): PrBinding {
  const { finalSnapshot: _finalSnapshot, ...rest } = binding;
  return rest;
}

function queuedNote(position: number): string {
  return position > 0 ? `Queued to merge (position ${position}).` : 'Queued to merge.';
}

function withoutQueueMark(binding: PrBinding): PrBinding {
  const { mergeQueuedAt: _mergeQueuedAt, ...rest } = binding;
  return rest;
}

/**
 * A PR this app queued is no longer in the queue and still open: the queue let it go, with the
 * reason GitHub recorded when there is one. Right after the enqueue GitHub may not list it yet,
 * which only a removal recorded since then, or the settling window running out, overrules.
 */
export function queueEjection(
  queuedAt: string,
  snapshot: PrSnapshot,
  now: number
): 'settling' | { reason: string | null } {
  const since = Date.parse(queuedAt);
  const removed = snapshot.mergeQueue?.removed;
  // A minute of slack for the local clock running ahead of GitHub's.
  if (removed && Date.parse(removed.at) >= since - 60_000) return { reason: removed.reason || null };
  if (!Number.isNaN(since) && now - since < ENQUEUE_SETTLE_MS) return 'settling';
  return { reason: null };
}
