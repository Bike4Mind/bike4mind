/**
 * GitHub API helpers for release management
 */

import {
  calculateRetryDelay,
  limitConcurrency,
  parseRateLimitHeaders,
  resolveRetryAfterDelayMs,
  type RateLimitInfo,
} from '@bike4mind/common';

/** GitHub refuses pull request commit reads (429) when too many run at once for one repository. */
export const MAX_CONCURRENT_PR_READS = 4;
export const MAX_RATE_LIMIT_RETRIES = 5;
/** Longest single wait (ms). A longer one, such as an hourly quota reset, fails the run instead of stalling it. */
const MAX_RETRY_WAIT_MS = 120_000;
const RETRY_BASE_DELAY_MS = 2_000;
/** GitHub asks for at least a minute after a secondary rate limit that names no wait. */
const SECONDARY_LIMIT_DELAY_MS = 60_000;

const limitPRReads = limitConcurrency(MAX_CONCURRENT_PR_READS);

export interface GitHubCommit {
  sha: string;
  message: string;
  author: string;
  authorEmail: string;
  date: string;
}

export interface GitHubRelease {
  tag_name: string;
  name: string;
  body: string;
  created_at: string;
  target_commitish: string;
  html_url: string;
}

interface CreateReleaseOptions {
  tag: string;
  name: string;
  body: string;
  targetCommitish: string;
}

/**
 * Get GitHub repository info from environment
 */
function getRepoInfo(): { owner: string; repo: string } {
  const repository = process.env.GITHUB_REPOSITORY;
  if (!repository) {
    throw new Error('GITHUB_REPOSITORY environment variable not set');
  }

  const [owner, repo] = repository.split('/');
  if (!owner || !repo) {
    throw new Error(`Invalid GITHUB_REPOSITORY format: ${repository}`);
  }

  return { owner, repo };
}

/**
 * Get GitHub token from environment
 */
function getGitHubToken(): string {
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    throw new Error('GITHUB_TOKEN environment variable not set');
  }
  return token;
}

/** GitHub reports rate limits as 429, or as 403 with rate-limit headers or a "secondary rate limit" message. */
function isRateLimited(status: number, body: string, info: RateLimitInfo): boolean {
  if (status === 429) return true;
  return status === 403 && (info.retryAfterMs !== null || info.remaining === 0 || /secondary rate limit/i.test(body));
}

function getRetryDelayMs(status: number, info: RateLimitInfo, retry: number): number {
  const backoffMs = calculateRetryDelay(retry, RETRY_BASE_DELAY_MS, MAX_RETRY_WAIT_MS, 0.1);
  const untilResetMs = info.remaining === 0 && info.resetAt ? info.resetAt.getTime() - Date.now() : 0;
  const defaultMs = status === 403 ? Math.max(backoffMs, SECONDARY_LIMIT_DELAY_MS) : backoffMs;
  return resolveRetryAfterDelayMs(info, untilResetMs > 0 ? untilResetMs : defaultMs);
}

/**
 * Make a GitHub API request, waiting and retrying when GitHub rate-limits it. Every method is safe to
 * retry here because a rate-limited request was refused, not processed.
 */
async function githubRequest<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
  const token = getGitHubToken();
  const url = `https://api.github.com${endpoint}`;

  for (let retry = 0; ; retry++) {
    const response = await fetch(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...options.headers,
      },
    });

    if (response.ok) return response.json() as Promise<T>;

    const body = await response.text();
    const message = `GitHub API error (${response.status}): ${body}`;
    const rateLimit = parseRateLimitHeaders(response.headers);
    if (!isRateLimited(response.status, body, rateLimit)) throw new Error(message);

    if (retry >= MAX_RATE_LIMIT_RETRIES) {
      throw new Error(`Still rate limited after ${retry + 1} attempts at ${endpoint}. ${message}`);
    }
    const delayMs = getRetryDelayMs(response.status, rateLimit, retry);
    const delaySeconds = Math.ceil(delayMs / 1000);
    if (delayMs > MAX_RETRY_WAIT_MS) {
      throw new Error(
        `Rate limited at ${endpoint}: GitHub asks to wait ${delaySeconds}s, over the ${MAX_RETRY_WAIT_MS / 1000}s limit. ${message}`
      );
    }
    console.warn(
      `GitHub rate limit (${response.status}) at ${endpoint}: retry ${retry + 1}/${MAX_RATE_LIMIT_RETRIES} in ${delaySeconds}s`
    );
    await new Promise(resolve => setTimeout(resolve, delayMs));
  }
}

/** Matches the status only: rate-limit errors carry the endpoint, where a PR number can contain 404. */
function isNotFound(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith('GitHub API error (404)');
}

/**
 * Get the latest production release. Pages until a tag matches: package releases share the list and can
 * push the last production release off the first page.
 * @param tagPattern - Optional pattern to filter tags (e.g., 'v*')
 * @returns Latest release or null if none exists
 */
export async function getLatestRelease(tagPattern?: RegExp): Promise<GitHubRelease | null> {
  const { owner, repo } = getRepoInfo();

  try {
    for (let page = 1; ; page++) {
      const releases = await githubRequest<GitHubRelease[]>(
        `/repos/${owner}/${repo}/releases?per_page=100&page=${page}`
      );
      const match = tagPattern ? releases.find(r => tagPattern.test(r.tag_name)) : releases[0];
      if (match) return match;
      if (releases.length < 100) return null;
    }
  } catch (error) {
    // No releases yet
    if (isNotFound(error)) {
      return null;
    }
    throw error;
  }
}

/**
 * Get commits between two references
 * @param base - Base commit SHA or ref
 * @param head - Head commit SHA or ref (defaults to HEAD)
 * @returns Array of commits
 */
export async function getCommitRange(base: string, head: string = 'HEAD'): Promise<GitHubCommit[]> {
  const { owner, repo } = getRepoInfo();
  const commits: Array<{
    sha: string;
    commit: {
      message: string;
      author: { name: string; email: string; date: string };
    };
  }> = [];

  // Unpaginated, compare returns at most 250 commits; paged, it returns them all. A short page ends the
  // walk even when total_commits is missing.
  const perPage = 100;
  for (let page = 1; ; page++) {
    const comparison = await githubRequest<{ total_commits?: number; commits: typeof commits }>(
      `/repos/${owner}/${repo}/compare/${base}...${head}?per_page=${perPage}&page=${page}`
    );
    commits.push(...comparison.commits);
    if (comparison.commits.length < perPage || commits.length >= (comparison.total_commits ?? Infinity)) break;
  }

  return commits.map(c => ({
    sha: c.sha,
    message: c.commit.message,
    author: c.commit.author.name,
    authorEmail: c.commit.author.email,
    date: c.commit.author.date,
  }));
}

/**
 * Get commits since the last release
 * @param head - Commit SHA (or ref) to compare against (defaults to 'HEAD' for flexibility in testing)
 * @returns Array of commits since last release
 */
export async function getCommitsSinceLastRelease(head: string = 'HEAD'): Promise<GitHubCommit[]> {
  const latestRelease = await getLatestRelease(/^v\d+\.\d+\.\d+\.\d+$/);

  if (!latestRelease) {
    // No previous releases, get all commits on current branch
    const { owner, repo } = getRepoInfo();
    const commits = await githubRequest<
      Array<{
        sha: string;
        commit: {
          message: string;
          author: { name: string; email: string; date: string };
        };
      }>
    >(`/repos/${owner}/${repo}/commits?per_page=100`);

    return commits.map(c => ({
      sha: c.sha,
      message: c.commit.message,
      author: c.commit.author.name,
      authorEmail: c.commit.author.email,
      date: c.commit.author.date,
    }));
  }

  // Compare from the release tag (specific commit) to head
  // Using tag_name ensures we get commits since the tagged release
  // Using HEAD as default allows testing from any branch (flexible for manual/local testing)
  // For production, the workflow passes the exact deployed SHA as `head`; the compare
  // runs through the GitHub API, so the local checkout does not need to match it
  return getCommitRange(latestRelease.tag_name, head);
}

/**
 * Create a new GitHub release
 * @param options - Release creation options
 * @returns Created release
 */
export async function createRelease(options: CreateReleaseOptions): Promise<GitHubRelease> {
  const { owner, repo } = getRepoInfo();

  return githubRequest<GitHubRelease>(`/repos/${owner}/${repo}/releases`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      tag_name: options.tag,
      name: options.name,
      body: options.body,
      target_commitish: options.targetCommitish,
      draft: false,
      prerelease: false,
    }),
  });
}

/**
 * Get the current pull request number from GitHub Actions environment
 * @returns PR number or null if not in PR context
 */
export function getCurrentPRNumber(): number | null {
  // GitHub Actions sets this environment variable for pull_request events
  const prNumber = process.env.GITHUB_EVENT_PULL_REQUEST_NUMBER;
  if (prNumber) {
    return parseInt(prNumber, 10);
  }

  // Fallback: parse from GITHUB_REF (e.g., refs/pull/123/merge)
  const ref = process.env.GITHUB_REF;
  if (ref) {
    const match = ref.match(/refs\/pull\/(\d+)\//);
    if (match) {
      return parseInt(match[1], 10);
    }
  }

  return null;
}

/**
 * Get repository URL
 */
export function getRepoUrl(): string {
  const { owner, repo } = getRepoInfo();
  return `https://github.com/${owner}/${repo}`;
}

/**
 * Pull Request details (minimal for changelog context)
 */
export interface PRDetail {
  number: number;
  title: string;
}

/**
 * Get a pull request title by number
 */
export async function getPRTitle(prNumber: number): Promise<string | null> {
  const { owner, repo } = getRepoInfo();

  try {
    const pr = await githubRequest<{ title: string }>(`/repos/${owner}/${repo}/pulls/${prNumber}`);
    return pr.title;
  } catch (error) {
    if (isNotFound(error)) {
      return null;
    }
    throw error;
  }
}

/**
 * Get PR details with all commits. Calls beyond MAX_CONCURRENT_PR_READS queue, so callers can map over
 * any number of PRs.
 */
export async function getPRWithCommits(prNumber: number): Promise<{
  title: string;
  commitShas: string[];
} | null> {
  const { owner, repo } = getRepoInfo();

  try {
    // Fetch PR details and commits in parallel
    const [pr, commits] = await limitPRReads(async () => {
      const reads = [
        githubRequest<{ title: string }>(`/repos/${owner}/${repo}/pulls/${prNumber}`),
        githubRequest<Array<{ sha: string }>>(`/repos/${owner}/${repo}/pulls/${prNumber}/commits?per_page=100`),
      ] as const;
      // Promise.all alone would free the slot on the first failure, with the other read still running.
      await Promise.allSettled(reads);
      return Promise.all(reads);
    });

    return {
      title: pr.title,
      commitShas: commits.map(c => c.sha),
    };
  } catch (error) {
    if (isNotFound(error)) {
      return null;
    }
    throw error;
  }
}

export interface PRSummary {
  number: number;
  title: string;
  labels: string[];
  body: string;
}

/**
 * Get a pull request's title, label names and description, or null when it does not exist
 */
export async function getPRSummary(prNumber: number): Promise<PRSummary | null> {
  const { owner, repo } = getRepoInfo();

  try {
    const pr = await githubRequest<{ title: string; body: string | null; labels: Array<{ name: string }> }>(
      `/repos/${owner}/${repo}/pulls/${prNumber}`
    );
    return { number: prNumber, title: pr.title, labels: pr.labels.map(l => l.name), body: pr.body ?? '' };
  } catch (error) {
    if (isNotFound(error)) {
      return null;
    }
    throw error;
  }
}

/**
 * Resolve a ref (tag, branch or sha) to the commit sha it points at
 */
export async function resolveCommitSha(ref: string): Promise<string> {
  const { owner, repo } = getRepoInfo();
  const commit = await githubRequest<{ sha: string }>(`/repos/${owner}/${repo}/commits/${encodeURIComponent(ref)}`);
  return commit.sha;
}

/**
 * List every release, following pagination (newest first, as GitHub returns them)
 */
export async function listReleases(): Promise<GitHubRelease[]> {
  const { owner, repo } = getRepoInfo();
  const releases: GitHubRelease[] = [];

  for (let page = 1; ; page++) {
    const batch = await githubRequest<GitHubRelease[]>(`/repos/${owner}/${repo}/releases?per_page=100&page=${page}`);
    releases.push(...batch);
    if (batch.length < 100) return releases;
  }
}
