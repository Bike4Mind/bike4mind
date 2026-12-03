/**
 * What a sub-session reviewing a pull request actually left on GitHub, as opposed to what it said
 * it would. Main links a review child to the PR it reviews (ReviewTracker), reads the viewer's own
 * reviews on it, and the renderer derives one ReviewStatus from that record plus whether the child
 * is still running.
 *
 * Kept apart from PrBinding on purpose: binding a reviewer to the PR it reviews would arm
 * auto-fix, auto-merge and auto-archive on somebody else's work.
 */

import type { AgentState } from './agentState';
import {
  findPullRequestUrls,
  isFinishedState,
  isPrNumber,
  parsePullRequestTarget,
  type PrRef,
  type PrState,
} from './pullRequest';

/**
 * How a child was linked to the PR it reviews, strongest first: a review it posted; a PR its title
 * or task outcome names beside the word "review" (`title`); a PR it read while that text said
 * "review" but named none (`read`). See hasReviewIntent.
 */
export type ReviewLinkSource = 'posted' | 'read' | 'title';

export const REVIEW_LINK_RANK: Readonly<Record<ReviewLinkSource, number>> = { posted: 3, title: 2, read: 1 };

export interface ReviewTarget extends PrRef {
  /** The child session's createdAt (ISO): only a review submitted since counts as this agent's. */
  startedAt: string;
  source: ReviewLinkSource;
}

export type PostedReviewState = 'approved' | 'changes_requested' | 'commented';

export interface PostedReview {
  state: PostedReviewState;
  submittedAt: string;
  url?: string;
  /** The commit the review was made on. */
  commit?: string;
  /** GitHub dismissed it after it was posted. It still counts as posted; its original verdict is gone. */
  dismissed?: true;
}

/** Main's record for one review child; pushed to the renderer as is. */
export interface ReviewRecord {
  target: ReviewTarget;
  /** GitHub's last answer; absent until the first read lands. */
  github?: {
    headSha?: string;
    prState?: PrState;
    /** The viewer's latest review submitted since `target.startedAt`, if any. */
    review?: PostedReview;
    fetchedAt: number;
  };
  /** The last review-post command failed; cleared by a later one that succeeds. */
  failure?: { reason: string; at: string };
  /** A review-post command is waiting on the user's permission. Not persisted. */
  parked?: true;
}

/** main -> renderer push; `record` null means the session no longer reviews anything. */
export interface ReviewRecordEvent {
  sessionId: string;
  record: ReviewRecord | null;
}

interface ReviewStatusBase {
  pr: PrRef;
}

/** What the seal, quest note and sidebar chip draw for a review child. */
export type ReviewStatus =
  | (ReviewStatusBase & { kind: 'reviewing' })
  | (ReviewStatusBase & {
      kind: 'unposted';
      /** The PR was merged or closed: nothing is owed on it any more. */
      closed?: true;
    })
  | (ReviewStatusBase & {
      kind: PostedReviewState;
      submittedAt: string;
      url?: string;
      commit?: string;
      /** The PR's head moved past the commit the review was made on. */
      stale: boolean;
      dismissed?: true;
    })
  | (ReviewStatusBase & { kind: 'failed'; reason: string });

export type ReviewStatusKind = ReviewStatus['kind'];

export const REVIEW_STATUS_KINDS = [
  'reviewing',
  'unposted',
  'approved',
  'changes_requested',
  'commented',
  'failed',
] as const satisfies readonly ReviewStatusKind[];

function prRefOf(target: ReviewTarget): PrRef {
  return { owner: target.owner, repo: target.repo, number: target.number, url: target.url };
}

/**
 * One status from main's record and whether the child is still going (working, waiting on the user
 * or on a background job). A posted review wins; then a failed or parked post; then a running child
 * is still reviewing; a child that stopped without posting is `unposted`. The model's own prose is
 * never read for a verdict: only GitHub's answer counts.
 */
export function deriveReviewStatus(record: ReviewRecord, active: boolean): ReviewStatus {
  const pr = prRefOf(record.target);
  const review = record.github?.review;
  if (review && review.submittedAt >= record.target.startedAt) {
    const head = record.github?.headSha;
    return {
      pr,
      kind: review.state,
      submittedAt: review.submittedAt,
      ...(review.url && { url: review.url }),
      ...(review.commit && { commit: review.commit }),
      stale: !!head && !!review.commit && head !== review.commit,
      ...(review.dismissed && { dismissed: true as const }),
    };
  }
  if (record.failure) return { pr, kind: 'failed', reason: record.failure.reason };
  if (record.parked) return { pr, kind: 'failed', reason: 'The review is waiting for your permission to post.' };
  if (active) return { pr, kind: 'reviewing' };
  return isFinishedState(record.github?.prState) ? { pr, kind: 'unposted', closed: true } : { pr, kind: 'unposted' };
}

/** Whether archiving the child should be questioned: it stopped with nothing on GitHub to show for it. */
export function isReviewUnfinished(status: ReviewStatus | null | undefined): boolean {
  return (status?.kind === 'unposted' && !status.closed) || status?.kind === 'failed';
}

/**
 * Agent states in which a review child is still going, so no verdict is owed yet. The one
 * definition for Agent View and the sidebar (renderer reviewRecords).
 */
export const REVIEW_ACTIVE_STATES: ReadonlySet<AgentState> = new Set<AgentState>([
  'working',
  'needs-you',
  'waiting',
  'paused',
]);

const PR_LABEL = (pr: PrRef) => `PR #${pr.number}`;

/** A few words for the seal's accessible name and the sidebar chip. */
export function reviewStatusLabel(status: ReviewStatus): string {
  switch (status.kind) {
    case 'reviewing':
      return 'Reviewing';
    case 'unposted':
      return 'Verdict not posted';
    case 'approved':
      return status.stale ? 'Approved (older commit)' : 'Approved';
    case 'changes_requested':
      return status.stale ? 'Changes requested (older commit)' : 'Changes requested';
    case 'commented':
      return status.dismissed ? 'Review dismissed' : 'Commented';
    case 'failed':
      return 'Review post failed';
  }
}

/** The hover card's sentence. */
export function reviewStatusDetail(status: ReviewStatus): string {
  const ref = `#${status.pr.number}`;
  switch (status.kind) {
    case 'reviewing':
      return `${PR_LABEL(status.pr)} - reviewing. Nothing posted on GitHub yet.`;
    case 'unposted':
      if (status.closed) return `${PR_LABEL(status.pr)} - closed or merged with no review posted by this agent.`;
      return `${PR_LABEL(status.pr)} - verdict not posted. GitHub has no review from you on ${ref} since this agent started.`;
    case 'failed':
      return `${PR_LABEL(status.pr)} - posting the review failed: ${status.reason}`;
    default: {
      const verdict =
        status.kind === 'approved'
          ? 'approved'
          : status.kind === 'changes_requested'
            ? 'changes requested'
            : status.dismissed
              ? 'review posted, later dismissed'
              : 'commented';
      const stale = status.stale ? ' The PR has new commits since this review.' : '';
      return `${PR_LABEL(status.pr)} - ${verdict} on GitHub.${stale}`;
    }
  }
}

/** Equal for the renderer's purposes, so a re-read that changed nothing is not pushed. */
export function sameReviewRecord(a: ReviewRecord | null | undefined, b: ReviewRecord | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  const ra = a.github?.review;
  const rb = b.github?.review;
  return (
    a.target.url === b.target.url &&
    a.target.startedAt === b.target.startedAt &&
    a.target.source === b.target.source &&
    a.github?.headSha === b.github?.headSha &&
    a.github?.prState === b.github?.prState &&
    ra?.state === rb?.state &&
    ra?.submittedAt === rb?.submittedAt &&
    ra?.commit === rb?.commit &&
    ra?.dismissed === rb?.dismissed &&
    a.failure?.reason === b.failure?.reason &&
    a.parked === b.parked
  );
}

// ---------------------------------------------------------------------------------------------
// Shell command parsing
// ---------------------------------------------------------------------------------------------

/**
 * A shell line split into simple commands (on unquoted `;`, `&`, `|`, newlines and parentheses),
 * each into words with quotes removed. Enough to find a `gh` invocation whose body text holds a
 * `;` or a newline; not a full shell parser.
 */
export function splitShellCommands(line: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word = '';
  let inWord = false;
  let quote: '"' | "'" | null = null;
  const endWord = () => {
    if (inWord) words.push(word);
    word = '';
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote) {
      if (char === quote) quote = null;
      else if (char === '\\' && quote === '"' && index + 1 < line.length) word += line[++index];
      else word += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      inWord = true;
    } else if (char === '\\' && index + 1 < line.length) {
      word += line[++index];
      inWord = true;
    } else if (/[;&|\n()]/.test(char)) {
      endCommand();
    } else if (/\s/.test(char)) {
      endWord();
    } else {
      word += char;
      inWord = true;
    }
  }
  endCommand();
  return commands;
}

/** A command that names a PR it reads or posts a review to. `target` is a URL, `#N`, or `N`. */
export interface ReviewCommand {
  kind: 'post' | 'read';
  target: string;
  /** From `-R`/`--repo`, or the API path, when the command names one. */
  repo?: { owner: string; repo: string };
}

/** Flags of `gh pr review|diff|view|checkout` that take a value, so the value is not taken for the PR. */
const VALUE_FLAGS = new Set([
  '-b',
  '--body',
  '-F',
  '--body-file',
  '-R',
  '--repo',
  '--json',
  '-q',
  '--jq',
  '-t',
  '--template',
  '--color',
  '--branch',
]);

const READ_SUBCOMMANDS = new Set(['diff', 'view', 'checkout']);

function parseRepoFlag(value: string | undefined): { owner: string; repo: string } | undefined {
  const match = /^(?:(?:https?:\/\/)?github\.com\/)?([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(
    value ?? ''
  );
  return match ? { owner: match[1], repo: match[2] } : undefined;
}

function prCommand(args: readonly string[]): ReviewCommand | null {
  const [sub, ...rest] = args;
  const kind = sub === 'review' ? 'post' : READ_SUBCOMMANDS.has(sub ?? '') ? 'read' : null;
  if (!kind) return null;
  let target: string | undefined;
  let repo: { owner: string; repo: string } | undefined;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg.startsWith('--repo=') || (arg.startsWith('-R') && arg.length > 2)) {
      repo = parseRepoFlag(arg.replace(/^(--repo=|-R)/, ''));
      continue;
    }
    if (arg === '-R' || arg === '--repo') {
      repo = parseRepoFlag(rest[index + 1]);
      index += 1;
      continue;
    }
    if (VALUE_FLAGS.has(arg)) {
      index += 1;
      continue;
    }
    if (arg.startsWith('-')) continue;
    target ??= arg;
  }
  return target ? { kind, target, ...(repo && { repo }) } : null;
}

const API_PULL_PATH = /^\/?repos\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/pulls\/(\d+)(\/[^?]*)?(?:\?.*)?$/;
const API_FIELD_FLAGS = new Set(['-f', '-F', '--field', '--raw-field', '--input']);

function apiCommand(args: readonly string[]): ReviewCommand | null {
  let path: RegExpExecArray | null = null;
  let method: string | undefined;
  let fields = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '-X' || arg === '--method') {
      method = args[index + 1]?.toUpperCase();
      index += 1;
    } else if (/^(-X|--method=)./.test(arg)) {
      method = arg.replace(/^(-X|--method=)/, '').toUpperCase();
    } else if (API_FIELD_FLAGS.has(arg)) {
      fields = true;
      index += 1;
    } else if (!arg.startsWith('-')) {
      path ??= API_PULL_PATH.exec(arg);
    }
  }
  if (!path) return null;
  const [, owner, repo, number, tail = ''] = path;
  // gh api sends a POST once it has fields, unless told otherwise.
  const posting = (method ?? (fields ? 'POST' : 'GET')) === 'POST';
  const reviews = /^\/reviews(?:\/\d+\/events)?\/?$/.test(tail);
  if (posting && !reviews) return null;
  return { kind: posting ? 'post' : 'read', target: number, repo: { owner, repo } };
}

function isGh(word: string): boolean {
  return word === 'gh' || word.endsWith('/gh');
}

/** Every PR a shell command reads or posts a review to, in order. */
export function reviewCommandsIn(command: string): ReviewCommand[] {
  const found: ReviewCommand[] = [];
  for (const words of splitShellCommands(command)) {
    // The command word, past any leading `NAME=value` assignments; `echo gh pr review 3` is not a review.
    const at = words.findIndex(word => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
    if (at === -1 || !isGh(words[at])) continue;
    const args = words.slice(at + 1);
    const parsed = args[0] === 'pr' ? prCommand(args.slice(1)) : args[0] === 'api' ? apiCommand(args.slice(1)) : null;
    if (parsed) found.push(parsed);
  }
  return found;
}

/** The PR a review command names, resolving a bare number in `fallback` (the session's repo). */
export function resolveReviewTarget(
  command: ReviewCommand,
  fallback?: { owner: string; repo: string } | null
): PrRef | null {
  return parsePullRequestTarget(command.target, command.repo ?? fallback ?? null);
}

/** Whether `command` needs the session's repo to resolve: a bare number with no repo named. */
export function needsRepository(command: ReviewCommand): boolean {
  return !command.repo && !/^https?:\/\//.test(command.target.trim()) && !/\//.test(command.target);
}

/** The PR a `gh pr create` announced, which makes the session its author rather than a reviewer. */
export function createdPullRequest(command: string, output: string): PrRef | null {
  if (!/(^|[\s;&|(])gh\s+pr\s+create\b/.test(command)) return null;
  const urls = findPullRequestUrls(output);
  return urls.length > 0 ? urls[urls.length - 1] : null;
}

/** Phrases about acting on review feedback, which name a fixer, not a reviewer. */
const FIXING_FEEDBACK =
  /\baddress(?:es|ed|ing)?[\s-]+(?:the\s+|all\s+)?(?:pr\s+)?review\b|\breview[\s-]+(?:comments?|feedback|threads?|findings|nits?|suggestions?)\b/gi;

/**
 * Whether a title or task outcome says the session reviews something: the word "review", outside
 * phrases such as "address review" or "review comments" that mean fixing someone else's review.
 */
export function hasReviewIntent(text: string): boolean {
  return /\breview\b/i.test(text.replace(FIXING_FEEDBACK, ' '));
}

/**
 * The PR a review-intent text names: a PR URL, else `PR#n` resolved in `repo`. Null without the
 * intent word, so `Fix PR #12 CI` or a `PR#n` naming convention alone never makes a reviewer.
 */
export function reviewIntentPr(text: string, repo: { owner: string; repo: string } | null): PrRef | null {
  if (!hasReviewIntent(text)) return null;
  const [url] = findPullRequestUrls(text);
  if (url) return url;
  const number = prNumberInTitle(text);
  return number === null ? null : parsePullRequestTarget(String(number), repo);
}

/** `PR#123` / `PR #123` in a session title. Only meaningful beside review intent; see reviewIntentPr. */
export function prNumberInTitle(title: string): number | null {
  const match = /\bPR\s*#\s*(\d+)\b/i.exec(title);
  const number = match ? Number(match[1]) : NaN;
  return isPrNumber(number) ? number : null;
}

const EXIT_LINE = /^\[exit (\d+)[^\]]*\]$/;
const NOISE = /^(\[stderr\]|\[no output\]|\$ .*|\(in .*\))$/;
const MAX_REASON = 160;

function tidyReason(line: string): string {
  const cleaned = line
    .replace(/^GraphQL:\s*/i, '')
    .replace(/\s*\((?:addPullRequestReview|submitPullRequestReview)[^)]*\)\s*$/, '')
    .trim();
  return cleaned.length > MAX_REASON ? `${cleaned.slice(0, MAX_REASON - 3)}...` : cleaned;
}

/**
 * Why a finished review-post command did not post, from its shell preview (see formatSections in
 * shellTools); null when it exited 0. The first stderr line is what `gh` says went wrong, e.g.
 * "Can not approve your own pull request".
 */
export function reviewPostFailure(preview: string): string | null {
  const lines = preview.split('\n').map(line => line.trim());
  const exitLine = [...lines].reverse().find(line => /^\[(exit|timed out|killed)/.test(line));
  const exit = exitLine ? EXIT_LINE.exec(exitLine) : null;
  if (exit && exit[1] === '0') return null;
  const stderrAt = lines.indexOf('[stderr]');
  const pool = stderrAt >= 0 ? lines.slice(stderrAt + 1) : lines;
  const reason = pool.find(line => line && !NOISE.test(line) && !/^\[(exit|timed out|killed)/.test(line));
  if (reason) return tidyReason(reason);
  if (exit) return `The command exited with code ${exit[1]}.`;
  return exitLine ? tidyReason(exitLine.replace(/^\[|\]$/g, '')) : 'The command did not finish.';
}
