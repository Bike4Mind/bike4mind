/**
 * A conversation's pull request: which one it is bound to, what GitHub last said about it, and
 * what the user has asked the app to do with it.
 *
 * Everything GitHub reports here (titles, branch names, check names) is untrusted text. The
 * renderer draws it as text and never as markup; see PrStatusBar.
 */

import type { PrAttention, PrIconStatus } from './prAttention';

export type PrState = 'OPEN' | 'MERGED' | 'CLOSED';

export interface PrRef {
  owner: string;
  repo: string;
  number: number;
  /** Canonical https://github.com/<owner>/<repo>/pull/<number>, rebuilt from the parts. */
  url: string;
}

/**
 * How a binding was made. 'manual' is the user's /pr or pasted URL, 'agent' the agent at the
 * user's word; both are explicit, and a later automatic detection never overrides them by
 * surprise. See isExplicitBinding. 'review' is a review this conversation posted on someone
 * else's PR (`gh pr review`); it binds that PR as a reviewer's, never over one the session authored.
 */
export type PrBindingSource = 'shell' | 'branch' | 'manual' | 'agent' | 'review';

export function isExplicitBinding(source: PrBindingSource): boolean {
  return source === 'manual' || source === 'agent';
}

/** The automations the CI popover offers, each opt-in for this one PR. */
export type PrOption = 'autoFix' | 'autoMerge' | 'autoArchive' | 'autoReview';

/**
 * Whose PR this is to the conversation. 'reviewer': the viewer reviews someone else's PR, so the
 * bar offers auto review instead of auto-fix. Unset on bindings saved before roles, which are 'author'.
 */
export type PrRole = 'author' | 'reviewer';

export function isReviewerBinding(binding: Pick<PrBinding, 'role'> | null | undefined): boolean {
  return binding?.role === 'reviewer';
}

/**
 * What is stored per conversation, in main's pull-requests.json. See PrBindingStore.
 *
 * The three options are consent for THIS pull request only: binding a different one starts with
 * all of them off, and nothing here is ever copied to another conversation as a default.
 */
export interface PrBinding extends PrRef {
  source: PrBindingSource;
  boundAt: string;
  /** The user closed the bar. The binding is kept so the same PR detected again stays hidden. */
  dismissed?: boolean;
  autoFix?: boolean;
  autoMerge?: boolean;
  /**
   * Who merges: GitHub's own auto-merge, armed with `gh pr merge --auto`, or this app, for a repo
   * that does not allow it. See desktopMergeReadiness for the rules the second one follows.
   */
  autoMergeMode?: 'github' | 'desktop';
  /**
   * When this app last saw the PR in its base branch's merge queue (ISO). Persisted so a PR the
   * queue ejected is not queued again after a relaunch; cleared when auto-merge is turned off.
   */
  mergeQueuedAt?: string;
  autoArchive?: boolean;
  /** Auto-fix turns started for this PR, persisted so a relaunch does not refill the budget. */
  autoFixAttempts?: number;
  /** The attempt budget granted when the auto-fix box was last ticked. See autoFixBudget. */
  autoFixMax?: number;
  /** Fingerprints of failures, conflicts and comments auto-fix has already acted on. See autoFix.ts. */
  autoFixHandled?: string[];
  /** Set from the first read; see PrRole. */
  role?: PrRole;
  /** Re-review when the author acts on the viewer's review. Reviewer bindings only; see autoReview.ts. */
  autoReview?: boolean;
  /** Auto review turns started for this PR, persisted like autoFixAttempts. */
  autoReviewAttempts?: number;
  /** The budget granted when the auto review box was last ticked. */
  autoReviewMax?: number;
  /** Triggers auto review has already acted on. */
  autoReviewHandled?: string[];
  /** The state at the last successful read; what an auto-archive transition is measured from. */
  lastState?: PrState;
  /** Whether that read found a draft, so the sidebar can tell draft from open without a read. */
  lastDraft?: boolean;
  /** That read's attention and badges, so the sidebar can draw them, marked stale, before a re-read. See prIconStatus. */
  lastAttention?: PrAttention;
  lastBehind?: boolean;
  lastAutoMerge?: boolean;
  /** Set when auto-archive has fired, so it fires once even if the user unarchives. */
  archivedOnClose?: boolean;
  /**
   * The read that found the PR merged or closed, kept so the bar can draw it after a relaunch
   * without reading a PR that will not change again. Dropped if a closed PR is reopened.
   */
  finalSnapshot?: PrBarSnapshot;
}

export type PrCheckBucket = 'pending' | 'pass' | 'fail' | 'skipped';

export interface PrCheck {
  name: string;
  bucket: PrCheckBucket;
  required: boolean;
  url?: string;
  workflow?: string;
}

export type PrMergeable = 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
export type PrReviewDecision = 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null;
export type PrMergeMethod = 'squash' | 'merge' | 'rebase';

/**
 * The base branch's merge queue, from the PR's own fields. A base with one takes merges only
 * through it: a direct merge is refused, so the app enqueues instead.
 */
export interface PrMergeQueue {
  enabled: boolean;
  /** Present while the PR is in the queue. `state` is GitHub's MergeQueueEntryState. */
  entry?: { state: string; position: number };
  /** The latest time GitHub took the PR out of the queue unmerged, read only while the app has it queued. */
  removed?: { at: string; reason: string };
}

export interface PrRepoSettings {
  autoMergeAllowed: boolean;
  allowedMethods: PrMergeMethod[];
  /** GitHub's own default for this viewer, when it is one of the allowed methods. */
  defaultMethod?: PrMergeMethod;
}

/** One unresolved review thread, reduced to its latest comment. Only read while auto-fix is on. */
export interface PrReviewThread {
  id: string;
  path?: string;
  line?: number;
  commentId: number;
  author: string;
  /** GitHub's authorAssociation: OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR, NONE, ... */
  association: string;
  body: string;
  url: string;
  outdated: boolean;
}

/**
 * A reviewer's latest review, when it requests changes. Often the whole request lives in its
 * body with no inline threads at all. Only read while auto-fix is on.
 */
export interface PrChangeRequest {
  reviewId: number;
  author: string;
  association: string;
  body: string;
  url: string;
}

export type PrViewerReviewState = 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED';

/** The viewer's own latest submitted review. Only read for a reviewer binding. */
export interface PrViewerReview {
  state: PrViewerReviewState;
  /** The head commit the review was made on. */
  commitSha: string;
  submittedAt: string;
  url: string;
}

/** One read of a pull request. Main holds the latest in memory; only a finished one is stored (see PrBinding.finalSnapshot). */
export interface PrSnapshot extends PrRef {
  title: string;
  author: string;
  state: PrState;
  isDraft: boolean;
  headRefName: string;
  headSha: string;
  baseRefName: string;
  /** The base branch's head commit; with headSha it fingerprints a merge conflict for auto-fix. */
  baseSha: string;
  additions: number;
  deletions: number;
  mergeable: PrMergeable;
  /** GitHub's mergeStateStatus: CLEAN, BLOCKED, BEHIND, DIRTY, UNSTABLE, HAS_HOOKS, DRAFT, UNKNOWN. */
  mergeStateStatus: string;
  reviewDecision: PrReviewDecision;
  autoMergeArmed: boolean;
  /** GitHub's node id for the PR, which the enqueue mutation takes. */
  nodeId?: string;
  mergeQueue?: PrMergeQueue;
  /** The latest run of each check, as GitHub's own checks list shows them; see latestCheckRuns. */
  checks: PrCheck[];
  repoSettings: PrRepoSettings;
  viewer: string;
  /** ISO time, for a merged PR. */
  mergedAt?: string;
  /** Present only when the read asked for threads, which it does only while auto-fix is on. */
  threads?: PrReviewThread[];
  /** Read with the threads, for the same reason. */
  changeRequests?: PrChangeRequest[];
  /** Present only when the read asked for the viewer's reviews, which it does only for a reviewer binding. */
  viewerReview?: PrViewerReview | null;
  /** The author asked the viewer to review (again); read with viewerReview. */
  reviewRequestedFromViewer?: boolean;
  fetchedAt: number;
}

/** A snapshot without the review data only auto-fix reads. */
export type PrBarSnapshot = Omit<PrSnapshot, 'threads' | 'changeRequests'>;

/** Merged or closed: nothing reads it on its own any more. A closed PR can still be refreshed by hand. */
export function isFinishedState(state: PrState | undefined): state is 'MERGED' | 'CLOSED' {
  return state === 'MERGED' || state === 'CLOSED';
}

/**
 * The states the bar and the sidebar draw. Both derive it here from the same snapshot, so a
 * conversation's sidebar icon and its bar cannot disagree. A closed draft is closed. `queued` is
 * an open PR in its base branch's merge queue; it reads as open again once the queue lets it go.
 */
export type PrDisplayState = 'open' | 'draft' | 'queued' | 'merged' | 'closed';

export function prDisplayState(state: PrState, isDraft = false, queued = false): PrDisplayState {
  if (state === 'MERGED') return 'merged';
  if (state === 'CLOSED') return 'closed';
  if (isDraft) return 'draft';
  return queued ? 'queued' : 'open';
}

/** What the sidebar shows for one conversation's PR. Built from stored and in-memory state only. */
export interface PrSummary extends PrIconStatus {
  number: number;
  /** `owner/repo`, so a search for `owner/repo#N` can tell this PR from another repo's. */
  repo?: string;
}

/** main -> renderer push; `summary` null means the conversation no longer has a PR to show. */
export interface PrSummaryEvent {
  sessionId: string;
  summary: PrSummary | null;
}

export function samePrSummary(a: PrSummary | null | undefined, b: PrSummary | null | undefined): boolean {
  return (
    a?.number === b?.number &&
    a?.state === b?.state &&
    a?.repo === b?.repo &&
    a?.attention === b?.attention &&
    a?.behind === b?.behind &&
    a?.autoMerge === b?.autoMerge &&
    a?.stale === b?.stale &&
    a?.reviewing === b?.reviewing
  );
}

/** Whether `gh` can be used at all. Anything but 'ok' replaces the bar's content with a fix-it line. */
export type PrGhStatus = 'ok' | 'missing' | 'unauthenticated';

export type PrAutoFixStatus = 'off' | 'watching' | 'waiting' | 'started' | 'exhausted';
export type PrAutoReviewStatus = PrAutoFixStatus;

/** The auto review checkbox's label; the auto review prompt quotes it. */
export const AUTO_REVIEW_LABEL = 'Auto review';

/** The auto-fix checkbox's label; the auto-fix prompt quotes it so the agent knows what the user turned on. */
export const AUTO_FIX_LABEL = 'Auto-fix CI, conflicts & comments';

/** Everything the bar draws for one conversation, pushed main -> renderer on every change. */
export interface PrBarState {
  sessionId: string;
  /** Null when the conversation has no PR, or the user dismissed it: no bar. */
  binding: PrBinding | null;
  /** The user dismissed the bar, but the PR is still this conversation's: offer no second one. */
  dismissed?: true;
  /** Null until the first read lands. */
  snapshot: PrBarSnapshot | null;
  gh: PrGhStatus;
  /** The last read's failure, one line, while it is still the latest word. */
  error?: string;
  refreshing: boolean;
  /** How the bar says what auto-merge is doing: armed on GitHub, or held by this app. */
  autoMerge: {
    mode: 'github' | 'desktop' | null;
    note?: string;
    /** Why auto-merge stopped: a refused merge or enqueue, or the queue ejecting the PR. Outlives the box. */
    error?: string;
    /** Set while the PR sits in its base branch's merge queue. */
    queued?: { position: number };
  };
  autoFix: {
    status: PrAutoFixStatus;
    attempts: number;
    max: number;
    note?: string;
    /** The turn in flight was started for a merge conflict. */
    conflicts?: boolean;
  };
  autoReview: {
    status: PrAutoReviewStatus;
    attempts: number;
    max: number;
    note?: string;
  };
}

export type PrActionResult = { ok: true } | { ok: false; error: string };

/** An explicit bind's outcome, with the PR it landed on. */
export type PrBindOutcome = { ok: true; pr: PrRef } | { ok: false; error: string };

const PR_URL_PATTERN = /https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)(?![\d/]*new\b)/g;

/**
 * GitHub's GraphQL `Int` is 32-bit, and PRs are read in shared batches: one number past it would
 * fail the read for every PR in the batch, not just its own.
 */
const MAX_PR_NUMBER = 2_147_483_647;

export function isPrNumber(number: number): boolean {
  return Number.isInteger(number) && number > 0 && number <= MAX_PR_NUMBER;
}

function toRef(owner: string, repo: string, number: number): PrRef {
  return { owner, repo, number, url: `https://github.com/${owner}/${repo}/pull/${number}` };
}

/**
 * A pull request URL, or null. Tolerates a trailing path (`/files`, `/checks`), a query or a
 * fragment, because that is what a URL copied from the browser carries.
 */
export function parsePullRequestUrl(text: string): PrRef | null {
  const match = /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)(?:[/?#].*)?$/.exec(
    text.trim()
  );
  if (!match) return null;
  const number = Number(match[3]);
  return isPrNumber(number) ? toRef(match[1], match[2], number) : null;
}

/**
 * A PR as the agent may name one: a URL, `owner/repo#N`, or `#N` / `N` in `repo`. Null when it is
 * none of these, or a bare number with no repo to resolve it in.
 */
export function parsePullRequestTarget(text: string, repo?: { owner: string; repo: string } | null): PrRef | null {
  const trimmed = text.trim();
  const url = parsePullRequestUrl(trimmed);
  if (url) return url;
  const named = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)#(\d+)$/.exec(trimmed);
  const bare = named ? null : /^#?(\d+)$/.exec(trimmed);
  const owner = named ? named[1] : repo?.owner;
  const name = named ? named[2] : repo?.repo;
  const digits = named ? named[3] : bare?.[1];
  if (!owner || !name || !digits) return null;
  const number = Number(digits);
  return isPrNumber(number) ? toRef(owner, name, number) : null;
}

/**
 * Every PR URL in some command output, in order. `/pull/new/<branch>` - what a first `git push`
 * prints - is a link to CREATE one and is skipped, which the pattern's lookahead does.
 */
export function findPullRequestUrls(text: string): PrRef[] {
  const found: PrRef[] = [];
  for (const match of text.matchAll(PR_URL_PATTERN)) {
    const number = Number(match[3]);
    if (isPrNumber(number)) found.push(toRef(match[1], match[2], number));
  }
  return found;
}

/**
 * Only output from these commands binds a conversation. Any other command printing a PR URL -
 * `gh pr list`, a `curl`, a `cat` of a changelog - is the agent reading about a PR, not opening one.
 */
const BINDING_COMMAND = /(^|[\s;&|(])(gh\s+pr\s+create|git\s+push)\b/;

export function isBindingCommand(command: string): boolean {
  return BINDING_COMMAND.test(command);
}

/** The PR a shell command's output announces, or null. The last URL wins: it is the one printed on completion. */
export function pullRequestFromShell(command: string, output: string): PrRef | null {
  if (!isBindingCommand(command)) return null;
  const urls = findPullRequestUrls(output);
  return urls.length > 0 ? urls[urls.length - 1] : null;
}

export function samePullRequest(a: PrRef | null | undefined, b: PrRef | null | undefined): boolean {
  return (
    !!a &&
    !!b &&
    a.number === b.number &&
    a.owner.toLowerCase() === b.owner.toLowerCase() &&
    a.repo.toLowerCase() === b.repo.toLowerCase()
  );
}

export interface PrCheckCounts {
  pending: number;
  pass: number;
  fail: number;
  skipped: number;
}

export function countChecks(checks: readonly PrCheck[]): PrCheckCounts {
  const counts: PrCheckCounts = { pending: 0, pass: 0, fail: 0, skipped: 0 };
  for (const check of checks) counts[check.bucket] += 1;
  return counts;
}

/** The one colour the CI dot takes: any failure outranks anything running, which outranks a pass. */
export function ciSummary(checks: readonly PrCheck[]): 'none' | 'pending' | 'pass' | 'fail' {
  if (checks.length === 0) return 'none';
  const counts = countChecks(checks);
  if (counts.fail > 0) return 'fail';
  if (counts.pending > 0) return 'pending';
  return 'pass';
}
