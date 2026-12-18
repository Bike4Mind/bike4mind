import { dlqFixLinkRepository, type IDlqFixLink } from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import { parseDeployCommit } from '@bike4mind/server-utils/utils/deployCommit';

export type FixVerification = 'unavailable' | 'unverified' | 'verified';
export type FixPr = Pick<IDlqFixLink, 'repository' | 'pullNumber'>;
/** 'error': GitHub could not be asked (rate limit, outage, timeout); never stored, so a prior result stands. */
export type FixCheckStatus = 'verified' | 'unverified' | 'error';

const PR_URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})\/pull\/([1-9][0-9]{0,8})\/?$/;
// An unverified result is rechecked at most this often: GitHub's unauthenticated limit is 60 calls an hour.
const RECHECK_MS = 15 * 60_000;
const REQUEST_TIMEOUT_MS = 2_000;
// After an 'error', same-PR checks return 'error' for this long instead of each waiting out the timeout
// again inside the queue's triage deadline. In memory only, per warm Lambda.
const UNAVAILABLE_BACKOFF_MS = 60_000;
const unavailableUntil = new Map<string, number>();

export function parseFixPrUrl(url: string): FixPr | null {
  const match = PR_URL_RE.exec(url.trim());
  if (!match || match[2] === '.' || match[2] === '..') return null;
  return { repository: `${match[1]}/${match[2]}`, pullNumber: Number(match[3]) };
}

export const fixPrUrl = (pr: FixPr) => `https://github.com/${pr.repository}/pull/${pr.pullNumber}`;

class GitHubUnavailableError extends Error {
  name = 'GitHubUnavailableError';
  constructor(readonly reason: number | 'transport' | 'body') {
    super(`GitHub unavailable: ${reason}`);
  }
}

// 403 and 429 are the rate limit and 5xx an outage: neither says anything about the PR. A 404 does.
const UNAVAILABLE_STATUS = (status: number) => status === 403 || status === 429 || status >= 500;

/** Resolves the body, or null when GitHub answered that the resource cannot be read. */
async function github(path: string, fetchImpl: typeof fetch): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(`https://api.github.com/repos/${path}`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'dlq-fix-verification' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new GitHubUnavailableError('transport');
  }
  if (UNAVAILABLE_STATUS(response.status)) throw new GitHubUnavailableError(response.status);
  if (!response.ok) return null;
  try {
    return await response.json();
  } catch {
    throw new GitHubUnavailableError('body');
  }
}

/**
 * Verified only when the PR is merged and its merge commit is the running commit or an ancestor
 * of it. A private repository, missing PR or unmerged PR is unverified; a GitHub failure is 'error'.
 */
export async function checkFixPr(
  pr: FixPr,
  runningCommit: string,
  fetchImpl: typeof fetch = fetch
): Promise<
  { status: Exclude<FixCheckStatus, 'error'>; mergeCommit?: string } | { status: 'error'; reason: number | string }
> {
  try {
    const pull = await github(`${pr.repository}/pulls/${pr.pullNumber}`, fetchImpl);
    if (!pull || typeof pull !== 'object' || !('merged' in pull) || pull.merged !== true)
      return { status: 'unverified' };
    const mergeCommit =
      'merge_commit_sha' in pull && typeof pull.merge_commit_sha === 'string'
        ? parseDeployCommit(pull.merge_commit_sha)
        : undefined;
    if (!mergeCommit) return { status: 'unverified' };
    if (mergeCommit === runningCommit) return { status: 'verified', mergeCommit };
    const compare = await github(`${pr.repository}/compare/${mergeCommit}...${runningCommit}?per_page=1`, fetchImpl);
    const status = compare && typeof compare === 'object' && 'status' in compare ? compare.status : undefined;
    // `ahead`: the running commit contains the merge commit. `behind` and `diverged` do not.
    return { status: status === 'ahead' || status === 'identical' ? 'verified' : 'unverified', mergeCommit };
  } catch (error) {
    return error instanceof GitHubUnavailableError
      ? { status: 'error', reason: error.reason }
      : { status: 'unverified' };
  }
}

/**
 * Resolves a fix link against the commit the consumer runs now, reusing a recent check.
 * 'error' is not stored: callers keep their prior decision rather than downgrade a verified fix.
 */
export async function verifyFixLink(
  link: IDlqFixLink | null | undefined,
  runningCommit: string | undefined,
  options: { now?: number; fetchImpl?: typeof fetch } = {}
): Promise<FixVerification | 'error'> {
  if (!link) return 'unavailable';
  const running = parseDeployCommit(runningCommit);
  if (!running) return 'unverified';
  const now = options.now ?? Date.now();
  const previous = link.check;
  if (
    previous?.runningCommit === running &&
    (previous.status === 'verified' || now - new Date(previous.checkedAt).getTime() < RECHECK_MS)
  )
    return previous.status;
  const prKey = `${link.repository}#${link.pullNumber}`;
  if ((unavailableUntil.get(prKey) ?? 0) > now) return 'error';
  const result = await checkFixPr(link, running, options.fetchImpl);
  if (result.status === 'error') {
    unavailableUntil.set(prKey, now + UNAVAILABLE_BACKOFF_MS);
    Logger.warn('[DLQ Triage] GitHub unavailable for fix verification', {
      repository: link.repository,
      pullNumber: link.pullNumber,
      reason: result.reason,
    });
    return 'error';
  }
  const check = { ...result, status: result.status };
  await dlqFixLinkRepository
    .recordCheck(link, { runningCommit: running, ...check, checkedAt: new Date(now) })
    .catch(() => Logger.warn('[DLQ Triage] Could not store fix verification'));
  return check.status;
}
