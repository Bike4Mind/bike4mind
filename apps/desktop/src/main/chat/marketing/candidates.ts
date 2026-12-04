import type { ProductBrandFrontmatter } from '@bike4mind/common';
import { defaultBaseBranch, fetchRemoteFor, git, GitError } from '../project/git';

export type MarketingCandidate =
  | { kind: 'commit'; sha: string; title: string; prNumber: number | null; bodyExcerpt: string; diffstat: string }
  | { kind: 'feature'; name: string; oneLiner: string; path?: string };

export type ListCandidatesOptions = {
  cursorSha?: string;
  brand: ProductBrandFrontmatter;
  /** Feature names of the last 5 drafts; the runner reads them from the ledger. */
  recentFeatureNames: string[];
  now: Date;
  maxCommits?: number;
};

export type CandidateList = { headSha: string; candidates: MarketingCandidate[] };

const DEFAULT_MAX_COMMITS = 20;
const MAX_COMMITS_CEILING = 50;
const MAX_FEATURES = 5;
const MAX_BODY_EXCERPT_CHARS = 600;
const MAX_DIFFSTAT_CHARS = 1000;
const WINDOW_DAYS = 7;
const DAY_MS = 86_400_000;
const CURSOR_PATTERN = /^[0-9a-f]{7,40}$/i;
const SAFE_BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const FULL_SHA_PATTERN = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

function isSafeBranch(base: string): boolean {
  return SAFE_BRANCH_PATTERN.test(base) && !base.includes('..') && !base.endsWith('.lock');
}
const FIELD = '\u001f';

/** The PR number from a squash-merge title ending in `(#123)`, else null. */
export function parsePrNumber(title: string): number | null {
  const match = /\(#(\d+)\)\s*$/.exec(title.trim());
  return match?.[1] ? Number(match[1]) : null;
}

export function clampMaxCommits(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_COMMITS;
  return Math.min(MAX_COMMITS_CEILING, Math.max(1, Math.trunc(value)));
}

function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 3)}...`;
}

/** Fetch the base; when offline, a local origin/<base> is good enough, otherwise fail with a clear error. */
async function resolveRemoteBase(root: string, base: string): Promise<string> {
  const remoteRef = `origin/${base}`;
  try {
    await fetchRemoteFor(root, remoteRef, true);
  } catch (fetchError) {
    try {
      await git(root, ['rev-parse', '--verify', '--quiet', `refs/remotes/${remoteRef}^{commit}`]);
    } catch {
      const reason = fetchError instanceof Error ? fetchError.message : String(fetchError);
      throw new Error(`Could not fetch ${remoteRef} and no local copy exists: ${reason}`);
    }
  }
  return `refs/remotes/${remoteRef}`;
}

async function readCommits(
  root: string,
  range: string,
  sinceIso: string | null,
  maxCommits: number
): Promise<MarketingCandidate[]> {
  const args = [
    'log',
    '--first-parent',
    `--max-count=${maxCommits}`,
    `--format=%H${FIELD}%s${FIELD}%b`,
    '-z',
    ...(sinceIso ? [`--since=${sinceIso}`] : []),
    '--end-of-options',
    range,
    '--',
  ];
  // -z: records are NUL-separated, and a commit message cannot contain NUL.
  const records = (await git(root, args)).split('\0').filter(record => record.trim());
  const commits = records.flatMap(record => {
    const [rawSha = '', title = '', body = ''] = record.split(FIELD);
    const sha = rawSha.trim();
    return FULL_SHA_PATTERN.test(sha) ? [{ sha, title, body }] : [];
  });
  return Promise.all(
    commits.map(async ({ sha, title, body }) => ({
      kind: 'commit' as const,
      sha,
      title,
      prNumber: parsePrNumber(title),
      bodyExcerpt: truncate(body.trim(), MAX_BODY_EXCERPT_CHARS),
      diffstat: await readDiffstat(root, sha),
    }))
  );
}

async function readDiffstat(root: string, sha: string): Promise<string> {
  const stat = await git(root, [
    'show',
    '--stat',
    '--format=',
    '--no-color',
    '--no-ext-diff',
    '--end-of-options',
    sha,
    '--',
  ]);
  return truncate(stat.trim(), MAX_DIFFSTAT_CHARS);
}

function unusedFeatures(brand: ProductBrandFrontmatter, recentFeatureNames: string[]): MarketingCandidate[] {
  const recent = new Set(recentFeatureNames.map(name => name.trim().toLowerCase()));
  return brand.features
    .filter(feature => !recent.has(feature.name.trim().toLowerCase()))
    .slice(0, MAX_FEATURES)
    .map(feature => ({
      kind: 'feature' as const,
      name: feature.name,
      oneLiner: feature.oneLiner,
      ...(feature.path === undefined ? {} : { path: feature.path }),
    }));
}

/**
 * Commits landed on the default branch since the cursor (newest first, first-parent so a squash or
 * merge is one entry), plus brand features not used by a recent draft. No cursor, or one git does
 * not know, means the last 7 days. Every value reaches git as an argument, never through a shell.
 */
export async function listCandidates(root: string, options: ListCandidatesOptions): Promise<CandidateList> {
  const base = await defaultBaseBranch(root);
  if (!base || !isSafeBranch(base)) throw new Error('This repository has no usable default branch.');
  const remoteBase = await resolveRemoteBase(root, base);
  const headSha = (await git(root, ['rev-parse', '--verify', `${remoteBase}^{commit}`])).trim();
  const maxCommits = clampMaxCommits(options.maxCommits);
  const windowStart = new Date(options.now.getTime() - WINDOW_DAYS * DAY_MS).toISOString();

  const cursor = options.cursorSha && CURSOR_PATTERN.test(options.cursorSha) ? options.cursorSha : null;
  let commits: MarketingCandidate[];
  try {
    commits = cursor
      ? await readCommits(root, `${cursor}..${remoteBase}`, null, maxCommits)
      : await readCommits(root, remoteBase, windowStart, maxCommits);
  } catch (error) {
    if (!cursor || !(error instanceof GitError)) throw error;
    commits = await readCommits(root, remoteBase, windowStart, maxCommits);
  }

  return { headSha, candidates: [...commits, ...unusedFeatures(options.brand, options.recentFeatureNames)] };
}
