import { dlqFixLinkRepository, type IDlqFixLink } from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import { parseDeployCommit } from '@bike4mind/server-utils/utils/deployCommit';

export type FixVerification = 'unavailable' | 'unverified' | 'verified';
export type FixPr = Pick<IDlqFixLink, 'repository' | 'pullNumber'>;

const PR_URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})\/pull\/([1-9][0-9]{0,8})\/?$/;
// An unverified result is rechecked at most this often: GitHub's unauthenticated limit is 60 calls an hour.
const RECHECK_MS = 15 * 60_000;
const REQUEST_TIMEOUT_MS = 2_000;

export function parseFixPrUrl(url: string): FixPr | null {
  const match = PR_URL_RE.exec(url.trim());
  if (!match || match[2] === '.' || match[2] === '..') return null;
  return { repository: `${match[1]}/${match[2]}`, pullNumber: Number(match[3]) };
}

export const fixPrUrl = (pr: FixPr) => `https://github.com/${pr.repository}/pull/${pr.pullNumber}`;

async function github(path: string, fetchImpl: typeof fetch): Promise<unknown> {
  const response = await fetchImpl(`https://api.github.com/repos/${path}`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'dlq-fix-verification' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  return response.ok ? response.json() : null;
}

/**
 * Verified only when the PR is merged and its merge commit is the running commit or an ancestor
 * of it. Every lookup failure, private repository or unmerged PR is unverified.
 */
export async function checkFixPr(
  pr: FixPr,
  runningCommit: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ status: 'verified' | 'unverified'; mergeCommit?: string }> {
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
  } catch {
    return { status: 'unverified' };
  }
}

/** Resolves a fix link against the commit the consumer runs now, reusing a recent check. */
export async function verifyFixLink(
  link: IDlqFixLink | null | undefined,
  runningCommit: string | undefined,
  options: { now?: number; fetchImpl?: typeof fetch } = {}
): Promise<FixVerification> {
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
  const result = await checkFixPr(link, running, options.fetchImpl);
  await dlqFixLinkRepository
    .recordCheck(link, { runningCommit: running, ...result, checkedAt: new Date(now) })
    .catch(() => Logger.warn('[DLQ Triage] Could not store fix verification'));
  return result.status;
}
