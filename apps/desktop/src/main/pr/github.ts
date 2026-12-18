import type {
  PrChangeRequest,
  PrCheck,
  PrCheckBucket,
  PrMergeable,
  PrMergeMethod,
  PrMergeQueue,
  PrRef,
  PrReviewDecision,
  PrReviewThread,
  PrSnapshot,
  PrState,
  PrViewerReview,
  PrViewerReviewState,
} from '@shared/pullRequest';
import type { PostedReview, PostedReviewState } from '@shared/reviewStatus';
import { isRepositoryPart } from '../fleet/activityContract';
import { gitRemoteSettings, parseRemoteLocation, sshHostName, type RemoteLocation } from '../fleet/repository';
import { wslLocation } from '../wsl/wslPath';
import { GhError, type GhRunner } from './gh';

/** PRs read in one query, at most. Each brings up to 100 checks, so this keeps a query well inside GitHub's node limit. */
export const MAX_BATCH = 20;

const REPO_FIELDS =
  'autoMergeAllowed squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed viewerDefaultMergeMethod';

const ENQUEUE_MUTATION = `mutation($id: ID!, $sha: GitObjectID!) {
  enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $sha }) { mergeQueueEntry { position } }
}`;

function pullRequestFields(number: string, threads: string, queue: string, reviews: string): string {
  return `id number title url state isDraft mergedAt
      author { login }
      headRefName headRefOid baseRefName baseRefOid additions deletions
      mergeable mergeStateStatus reviewDecision
      autoMergeRequest { enabledAt }
      isMergeQueueEnabled mergeQueueEntry { state position }
      timelineItems(last: 1, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) @include(if: ${queue}) { nodes {
        ... on RemovedFromMergeQueueEvent { createdAt reason } } }
      commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes {
        __typename
        ... on CheckRun { databaseId name status conclusion detailsUrl isRequired(pullRequestNumber: ${number})
          checkSuite { app { slug } workflowRun { event workflow { name } } } }
        ... on StatusContext { context state targetUrl isRequired(pullRequestNumber: ${number}) }
      } } } } } }
      reviewThreads(first: 50) @include(if: ${threads}) { nodes { id isResolved isOutdated path line
        comments(last: 1) { nodes { databaseId author { login } authorAssociation body url } } } }
      latestReviews(first: 20) @include(if: ${threads}) { nodes { databaseId state author { login }
        authorAssociation body url } }
      reviews(last: 50) @include(if: ${reviews}) { nodes { author { login } state submittedAt url commit { oid } } }
      reviewRequests(first: 20) @include(if: ${reviews}) { nodes { requestedReviewer { ... on User { login } } } }`;
}

/**
 * One query for several PRs, each under its own alias (`p0`, `p1`, ...): its repo's merge
 * settings, the PR, its head commit's checks with whether each is required, and the viewer once.
 * Review threads and change requests ride along per PR only while its auto-fix is on, because
 * they are the expensive part and nothing else reads them; the last merge-queue removal rides
 * along only while the app has the PR queued. The viewer's own reviews and the open review
 * requests ride along only for a PR the conversation reviews (`$r`); see PrRole.
 */
export function batchQuery(count: number): string {
  const indexes = Array.from({ length: count }, (_, index) => index);
  const variables = indexes
    .map(i => `$o${i}: String!, $n${i}: String!, $p${i}: Int!, $t${i}: Boolean!, $q${i}: Boolean!, $r${i}: Boolean!`)
    .join(', ');
  const parts = indexes.map(
    i => `  p${i}: repository(owner: $o${i}, name: $n${i}) {
    ${REPO_FIELDS}
    pullRequest(number: $p${i}) {
      ${pullRequestFields(`$p${i}`, `$t${i}`, `$q${i}`, `$r${i}`)}
    }
  }`
  );
  return `query(${variables}) {\n  viewer { login }\n${parts.join('\n')}\n}`;
}

/**
 * The viewer's own reviews on several PRs at once, for review children (ReviewTracker): each PR's
 * head and state, and its last 50 reviews filtered to the viewer here, which is cheaper than a
 * second round trip to learn the login first.
 */
export function reviewBatchQuery(count: number): string {
  const indexes = Array.from({ length: count }, (_, index) => index);
  const variables = indexes.map(i => `$o${i}: String!, $n${i}: String!, $p${i}: Int!`).join(', ');
  const parts = indexes.map(
    i => `  r${i}: repository(owner: $o${i}, name: $n${i}) {
    pullRequest(number: $p${i}) { number state headRefOid
      reviews(last: 50) { nodes { author { login } state submittedAt url commit { oid } } } }
  }`
  );
  return `query(${variables}) {\n  viewer { login }\n${parts.join('\n')}\n}`;
}

/** One PR as a review child's status needs it. */
export interface ReviewRead {
  headSha: string;
  prState: PrState;
  /** The viewer's latest submitted review since `since`, if any. */
  review?: PostedReview;
}

const POSTED_STATES: Readonly<Record<string, PostedReviewState>> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes_requested',
  COMMENTED: 'commented',
  // A dismissed review was posted; GitHub no longer says what it was, so it reads as a comment.
  DISMISSED: 'commented',
};

/** The viewer's latest submitted review at or after `since` (ISO); PENDING drafts were never posted. */
export function viewerReviewSince(nodesIn: readonly Json[], viewer: string, since: string): PostedReview | undefined {
  let latest: PostedReview | undefined;
  for (const node of nodesIn) {
    const state = POSTED_STATES[str(node.state)];
    const submittedAt = str(node.submittedAt);
    if (!state || !submittedAt || submittedAt < since) continue;
    if (str(obj(node.author).login).toLowerCase() !== viewer.toLowerCase()) continue;
    if (latest && latest.submittedAt > submittedAt) continue;
    const url = str(node.url);
    const commit = str(obj(node.commit).oid);
    latest = {
      state,
      submittedAt,
      ...(url && { url }),
      ...(commit && { commit }),
      ...(node.state === 'DISMISSED' && { dismissed: true as const }),
    };
  }
  return latest;
}

export interface ReviewReadRequest {
  ref: PrRef;
  since: string;
}

export interface SnapshotRequest {
  ref: PrRef;
  threads: boolean;
  /** Read why the merge queue last removed the PR. */
  queue?: boolean;
  /** Read the viewer's own reviews and the open review requests. */
  reviews?: boolean;
}

type Json = Record<string, unknown>;

function obj(value: unknown): Json {
  return value && typeof value === 'object' ? (value as Json) : {};
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function nodes(value: unknown): Json[] {
  const list = obj(value).nodes;
  return Array.isArray(list) ? list.map(obj) : [];
}

const FAILING_CONCLUSIONS = new Set([
  'FAILURE',
  'TIMED_OUT',
  'CANCELLED',
  'ACTION_REQUIRED',
  'STARTUP_FAILURE',
  'STALE',
]);
const SKIPPED_CONCLUSIONS = new Set(['SKIPPED', 'NEUTRAL']);

/** A check run or a commit status, in the four buckets the popover counts. */
export function checkBucket(node: Json): PrCheckBucket {
  if (node.__typename === 'StatusContext') {
    const state = str(node.state);
    if (state === 'SUCCESS') return 'pass';
    if (state === 'FAILURE' || state === 'ERROR') return 'fail';
    return 'pending';
  }
  const status = str(node.status);
  if (status !== 'COMPLETED') return 'pending';
  const conclusion = str(node.conclusion);
  if (conclusion === 'SUCCESS') return 'pass';
  if (FAILING_CONCLUSIONS.has(conclusion)) return 'fail';
  if (SKIPPED_CONCLUSIONS.has(conclusion)) return 'skipped';
  return 'pending';
}

/**
 * The latest run of each check, which is what GitHub's checks list and its "All checks have
 * passed" count show. The rollup itself returns every run on the head commit: a workflow that
 * fires again on the same commit (a label added, a review submitted, a re-run) leaves its older
 * runs in it, so one real PR read 47 nodes with 6 stale failures where GitHub showed 35 and none.
 *
 * A check is the same check when its app, workflow, triggering event and name all match - a
 * `push` run and a `pull_request` run of one job are two checks on GitHub too - and the newest
 * is the one with the highest id. Commit statuses come back already reduced to one per context.
 */
export function latestCheckRuns(contexts: readonly Json[]): Json[] {
  const newest = new Map<string, Json>();
  const keys = contexts.map((node, index) => {
    if (node.__typename !== 'CheckRun') return `#${index}`;
    const suite = obj(node.checkSuite);
    const run = obj(suite.workflowRun);
    const key = [str(obj(suite.app).slug), str(obj(run.workflow).name), str(run.event), str(node.name)].join('\0');
    const held = newest.get(key);
    if (!held || num(node.databaseId) >= num(held.databaseId)) newest.set(key, node);
    return key;
  });
  return contexts.filter((node, index) => newest.get(keys[index]) === node || keys[index].startsWith('#'));
}

function toCheck(node: Json): PrCheck {
  const status = node.__typename === 'StatusContext';
  const url = str(status ? node.targetUrl : node.detailsUrl);
  const workflow = str(obj(obj(obj(node.checkSuite).workflowRun).workflow).name);
  return {
    name: str(status ? node.context : node.name) || 'check',
    bucket: checkBucket(node),
    required: node.isRequired === true,
    ...(url ? { url } : {}),
    ...(workflow ? { workflow } : {}),
  };
}

function toThread(node: Json): PrReviewThread | null {
  if (node.isResolved === true) return null;
  const latest = nodes(node.comments)[0];
  if (!latest) return null;
  const line = num(node.line);
  const path = str(node.path);
  return {
    id: str(node.id),
    ...(path ? { path } : {}),
    ...(line ? { line } : {}),
    commentId: num(latest.databaseId),
    author: str(obj(latest.author).login),
    association: str(latest.authorAssociation),
    body: str(latest.body),
    url: str(latest.url),
    outdated: node.isOutdated === true,
  };
}

/** Each reviewer's latest review counts only while it still requests changes; a later approval supersedes it. */
function toChangeRequest(node: Json): PrChangeRequest | null {
  if (node.state !== 'CHANGES_REQUESTED') return null;
  return {
    reviewId: num(node.databaseId),
    author: str(obj(node.author).login),
    association: str(node.authorAssociation),
    body: str(node.body),
    url: str(node.url),
  };
}

const METHOD_ORDER: PrMergeMethod[] = ['squash', 'merge', 'rebase'];

function parseState(value: unknown): PrState {
  return value === 'MERGED' || value === 'CLOSED' ? value : 'OPEN';
}

function parseMergeable(value: unknown): PrMergeable {
  return value === 'MERGEABLE' || value === 'CONFLICTING' ? value : 'UNKNOWN';
}

function parseMergeQueue(pr: Json): PrMergeQueue {
  const entry = obj(pr.mergeQueueEntry);
  const removed = nodes(pr.timelineItems).find(node => str(node.createdAt));
  return {
    enabled: pr.isMergeQueueEnabled === true,
    ...(str(entry.state) ? { entry: { state: str(entry.state), position: num(entry.position) } } : {}),
    ...(removed ? { removed: { at: str(removed.createdAt), reason: str(removed.reason) } } : {}),
  };
}

function parseReviewDecision(value: unknown): PrReviewDecision {
  return value === 'APPROVED' || value === 'CHANGES_REQUESTED' || value === 'REVIEW_REQUIRED' ? value : null;
}

const VIEWER_REVIEW_STATES = new Set<string>(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED']);

/**
 * The viewer's standing review among `reviews`; PENDING drafts were never posted. A COMMENTED
 * review counts only when there is no verdict, as on GitHub, where a later comment or thread
 * reply leaves an earlier approval or change request in force.
 */
export function latestViewerReview(reviews: readonly Json[], viewer: string): PrViewerReview | null {
  if (!viewer) return null;
  let verdict: PrViewerReview | null = null;
  let comment: PrViewerReview | null = null;
  for (const node of reviews) {
    const state = str(node.state);
    const submittedAt = str(node.submittedAt);
    if (!VIEWER_REVIEW_STATES.has(state) || !submittedAt) continue;
    if (str(obj(node.author).login).toLowerCase() !== viewer.toLowerCase()) continue;
    const latest = state === 'COMMENTED' ? comment : verdict;
    if (latest && latest.submittedAt > submittedAt) continue;
    const review: PrViewerReview = {
      state: state as PrViewerReviewState,
      commitSha: str(obj(node.commit).oid),
      submittedAt,
      url: str(node.url),
    };
    if (state === 'COMMENTED') comment = review;
    else verdict = review;
  }
  return verdict ?? comment;
}

function requestedFrom(requests: readonly Json[], viewer: string): boolean {
  if (!viewer) return false;
  return requests.some(node => str(obj(node.requestedReviewer).login).toLowerCase() === viewer.toLowerCase());
}

/** A single-PR response (`data.repository`), as a snapshot. Exported for tests, which feed it recorded shapes. */
export function parseSnapshot(
  ref: PrRef,
  raw: unknown,
  now: number,
  withThreads: boolean,
  withReviews = false
): PrSnapshot {
  const data = obj(obj(raw).data);
  return parseRepository(ref, data.repository, str(obj(data.viewer).login), now, withThreads, withReviews);
}

function parseRepository(
  ref: PrRef,
  repositoryNode: unknown,
  viewer: string,
  now: number,
  withThreads: boolean,
  withReviews = false
): PrSnapshot {
  const repository = obj(repositoryNode);
  const pr = obj(repository.pullRequest);
  if (!pr.number) throw new GhError('not-found', `#${ref.number} was not found in ${ref.owner}/${ref.repo}`);

  const allowed = {
    squash: repository.squashMergeAllowed === true,
    merge: repository.mergeCommitAllowed === true,
    rebase: repository.rebaseMergeAllowed === true,
  };
  const allowedMethods = METHOD_ORDER.filter(method => allowed[method]);
  const viewerDefault = str(repository.viewerDefaultMergeMethod).toLowerCase() as PrMergeMethod;
  const rollup = obj(obj(obj(nodes(pr.commits)[0]).commit).statusCheckRollup);

  return {
    ...ref,
    title: str(pr.title),
    author: str(obj(pr.author).login),
    state: parseState(pr.state),
    isDraft: pr.isDraft === true,
    headRefName: str(pr.headRefName),
    headSha: str(pr.headRefOid),
    baseRefName: str(pr.baseRefName),
    baseSha: str(pr.baseRefOid),
    additions: num(pr.additions),
    deletions: num(pr.deletions),
    mergeable: parseMergeable(pr.mergeable),
    mergeStateStatus: str(pr.mergeStateStatus) || 'UNKNOWN',
    reviewDecision: parseReviewDecision(pr.reviewDecision),
    autoMergeArmed: pr.autoMergeRequest !== null && typeof pr.autoMergeRequest === 'object',
    ...(str(pr.id) ? { nodeId: str(pr.id) } : {}),
    mergeQueue: parseMergeQueue(pr),
    checks: latestCheckRuns(nodes(rollup.contexts)).map(toCheck),
    repoSettings: {
      autoMergeAllowed: repository.autoMergeAllowed === true,
      allowedMethods,
      ...(allowedMethods.includes(viewerDefault) ? { defaultMethod: viewerDefault } : {}),
    },
    viewer,
    ...(str(pr.mergedAt) ? { mergedAt: str(pr.mergedAt) } : {}),
    ...(withThreads
      ? {
          threads: nodes(pr.reviewThreads).flatMap(node => toThread(node) ?? []),
          changeRequests: nodes(pr.latestReviews).flatMap(node => toChangeRequest(node) ?? []),
        }
      : {}),
    ...(withReviews
      ? {
          viewerReview: latestViewerReview(nodes(pr.reviews), viewer),
          reviewRequestedFromViewer: requestedFrom(nodes(pr.reviewRequests), viewer),
        }
      : {}),
    fetchedAt: now,
  };
}

/** The first GraphQL error under `alias` (or the first of all), as GitHub worded it. */
function graphqlError(raw: Json, alias?: string): { type: string; message: string } | undefined {
  const errors = Array.isArray(raw.errors) ? raw.errors.map(obj) : [];
  const match = errors.find(error => alias === undefined || (Array.isArray(error.path) && error.path[0] === alias));
  return match ? { type: str(match.type), message: str(match.message) } : undefined;
}

type RepositoryOnHost = Pick<RemoteLocation, 'host' | 'owner' | 'name'>;

const REMOTE_PRIORITY = ['upstream', 'github', 'origin'];

/**
 * The repositories gh weighs for a PR command, from `gitRemoteSettings`, in its order: the remote
 * `gh repo set-default` marked, then `upstream`, `github`, `origin`, and any other as configured.
 */
export function ghRemoteCandidates(settings: string): RepositoryOnHost[] {
  const urls = new Map<string, string>();
  const marks = new Map<string, string>();
  for (const line of settings.split('\n')) {
    const [, remote = '', key, value = ''] = /^remote\.(\S+)\.(url|gh-resolved)\s+(.+)$/.exec(line.trim()) ?? [];
    const into = key === 'url' ? urls : key ? marks : null;
    if (into && !into.has(remote)) into.set(remote, value.trim());
  }
  const rank = (remote: string) => {
    const at = REMOTE_PRIORITY.indexOf(remote);
    return at === -1 ? REMOTE_PRIORITY.length : at;
  };
  const found = [...urls].flatMap(([remote, url]) => {
    const location = parseRemoteLocation(url);
    return location ? [{ remote, host: location.host, owner: location.owner, name: location.name }] : [];
  });
  const ordered = found.sort((a, b) => rank(a.remote) - rank(b.remote));
  const marked = ordered.find(candidate => marks.has(candidate.remote));
  const [owner = '', name = '', ...rest] = (marked ? (marks.get(marked.remote) ?? '') : '').split('/');
  const target =
    marked && rest.length === 0 && isRepositoryPart(owner) && isRepositoryPart(name)
      ? { ...marked, owner, name }
      : marked;
  return [...(target ? [target] : []), ...ordered.filter(candidate => candidate !== marked)].map(
    ({ host, owner, name }) => ({ host, owner, name })
  );
}

const GITHUB_ALIASES = new Set(['github.com', 'www.github.com', 'ssh.github.com']);
const PLAIN_HOST = /^[a-z0-9][a-z0-9.-]*$/;

/** The repo's merge method this app uses: GitHub's default for the viewer, else the first allowed. */
export function mergeMethodFor(snapshot: Pick<PrSnapshot, 'repoSettings'>): PrMergeMethod | null {
  return snapshot.repoSettings.defaultMethod ?? snapshot.repoSettings.allowedMethods[0] ?? null;
}

/**
 * Everything this app asks GitHub, through `gh`. No call here passes `--admin`, and none can
 * be made to: the arguments are fixed in each method, with only the PR reference and the
 * repo's own merge method filled in.
 */
export class PrGithub {
  constructor(
    private readonly gh: GhRunner,
    private readonly now: () => number = Date.now,
    private readonly remoteSettings: (directory: string) => Promise<string | null> = gitRemoteSettings,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly sshHost: (directory: string, alias: string) => Promise<string | null> = sshHostName
  ) {}

  async snapshot(ref: PrRef, options: { threads: boolean; queue?: boolean; reviews?: boolean }): Promise<PrSnapshot> {
    const [result] = await this.snapshots([
      { ref, threads: options.threads, queue: options.queue, reviews: options.reviews },
    ]);
    if (result instanceof GhError) throw result;
    return result;
  }

  /**
   * Read up to MAX_BATCH PRs in one query, answering per PR in request order. A PR that is
   * missing or unreadable answers with its own error and leaves the others' answers intact;
   * a failure of the whole call (gh missing, signed out, rate limited) rejects.
   */
  async snapshots(requests: readonly SnapshotRequest[]): Promise<(PrSnapshot | GhError)[]> {
    if (requests.length === 0) return [];
    if (requests.length > MAX_BATCH) throw new Error(`At most ${MAX_BATCH} pull requests per query`);
    const args = ['api', 'graphql', '-f', `query=${batchQuery(requests.length)}`];
    requests.forEach(({ ref, threads, queue, reviews }, i) => {
      // -f, not -F, for the names: -F would turn a repo called "123" into a number.
      args.push(
        '-f',
        `o${i}=${ref.owner}`,
        '-f',
        `n${i}=${ref.repo}`,
        '-F',
        `p${i}=${ref.number}`,
        '-F',
        `t${i}=${threads}`,
        '-F',
        `q${i}=${queue === true}`,
        '-F',
        `r${i}=${reviews === true}`
      );
    });

    let stdout: string;
    try {
      stdout = await this.gh(args);
    } catch (err) {
      // Exit 1 with a body is GraphQL reporting some PRs failed; the rest are still in `data`.
      if (!(err instanceof GhError) || err.kind === 'rate-limited' || err.kind === 'unauthenticated' || !err.stdout) {
        throw err;
      }
      stdout = err.stdout;
    }
    let raw: Json;
    try {
      raw = obj(JSON.parse(stdout));
    } catch {
      throw new GhError('failed', 'GitHub returned something that is not JSON');
    }
    const data = raw.data;
    if (!data || typeof data !== 'object') {
      throw new GhError('failed', graphqlError(raw)?.message || 'GitHub returned no data');
    }
    const viewer = str(obj(obj(data).viewer).login);
    const now = this.now();
    return requests.map(({ ref, threads, reviews }, i) => {
      const failure = graphqlError(raw, `p${i}`);
      try {
        return parseRepository(ref, obj(data)[`p${i}`], viewer, now, threads, reviews === true);
      } catch (err) {
        if (failure) return new GhError(/not_found/i.test(failure.type) ? 'not-found' : 'failed', failure.message);
        return err instanceof GhError ? err : new GhError('failed', String(err));
      }
    });
  }

  /**
   * The viewer's reviews on up to MAX_BATCH PRs in one query, per PR in request order; see
   * snapshots for how a partial failure is answered.
   */
  async reviews(requests: readonly ReviewReadRequest[]): Promise<(ReviewRead | GhError)[]> {
    if (requests.length === 0) return [];
    if (requests.length > MAX_BATCH) throw new Error(`At most ${MAX_BATCH} pull requests per query`);
    const args = ['api', 'graphql', '-f', `query=${reviewBatchQuery(requests.length)}`];
    requests.forEach(({ ref }, i) => {
      args.push('-f', `o${i}=${ref.owner}`, '-f', `n${i}=${ref.repo}`, '-F', `p${i}=${ref.number}`);
    });
    const { raw, data } = await this.graphql(args);
    const viewer = str(obj(data.viewer).login);
    return requests.map(({ ref, since }, i) => {
      const pr = obj(obj(data[`r${i}`]).pullRequest);
      if (!pr.number) {
        const failure = graphqlError(raw, `r${i}`);
        return new GhError(
          !failure || /not_found/i.test(failure.type) ? 'not-found' : 'failed',
          failure?.message || `#${ref.number} was not found in ${ref.owner}/${ref.repo}`
        );
      }
      const review = viewer ? viewerReviewSince(nodes(pr.reviews), viewer, since) : undefined;
      return { headSha: str(pr.headRefOid), prState: parseState(pr.state), ...(review && { review }) };
    });
  }

  /** The GitHub repository gh would aim a PR command at from `cwd`, or null. */
  async repositoryAt(cwd: string): Promise<{ owner: string; repo: string } | null> {
    const settings = await this.remoteSettings(cwd).catch(() => null);
    const base = settings ? await this.baseRepository(cwd, settings) : null;
    const [host, owner, repo] = base?.split('/') ?? [];
    return host === 'github.com' && owner && repo ? { owner, repo } : null;
  }

  /** Runs a GraphQL query; a partial answer (exit 1 with a body) is still returned. */
  private async graphql(args: string[]): Promise<{ raw: Json; data: Json }> {
    let stdout: string;
    try {
      stdout = await this.gh(args);
    } catch (err) {
      if (!(err instanceof GhError) || err.kind === 'rate-limited' || err.kind === 'unauthenticated' || !err.stdout) {
        throw err;
      }
      stdout = err.stdout;
    }
    let raw: Json;
    try {
      raw = obj(JSON.parse(stdout));
    } catch {
      throw new GhError('failed', 'GitHub returned something that is not JSON');
    }
    if (!raw.data || typeof raw.data !== 'object') {
      throw new GhError('failed', graphqlError(raw)?.message || 'GitHub returned no data');
    }
    return { raw, data: obj(raw.data) };
  }

  /** The host gh can use for a remote on `host`: github.com, one gh is signed in to, or the one an SSH alias names. */
  private async usableHost(cwd: string, host: string): Promise<string | null> {
    const direct = await this.signedInHost(host);
    if (direct) return direct;
    const named = PLAIN_HOST.test(host) ? await this.sshHost(cwd, host).catch(() => null) : null;
    return named && named !== host ? this.signedInHost(named) : null;
  }

  private async signedInHost(host: string): Promise<string | null> {
    if (GITHUB_ALIASES.has(host)) return 'github.com';
    if (!PLAIN_HOST.test(host)) return null;
    return this.gh(['auth', 'status', '--hostname', host]).then(
      () => host,
      () => null
    );
  }

  /** The repository gh would aim a PR command at for the remotes in `settings`; null when none is on a host it can use. */
  private async baseRepository(cwd: string, settings: string): Promise<string | null> {
    for (const { host, owner, name } of ghRemoteCandidates(settings)) {
      const usable = await this.usableHost(cwd, host);
      if (usable) return `${usable}/${owner}/${name}`;
    }
    return null;
  }

  /** The open PR whose head is `branch` in the repo at `cwd`, or null. */
  async findOpenForBranch(cwd: string, branch: string): Promise<string | null> {
    const args = ['pr', 'list', '--head', branch, '--state', 'open', '--json', 'url', '--limit', '1'];
    let stdout: string;
    if (wslLocation(cwd, this.platform)) {
      // gh runs on Windows, whose git cannot read a checkout in a WSL distro; the distro's git names the repo.
      const settings = await this.remoteSettings(cwd).catch(() => null);
      const base = settings ? await this.baseRepository(cwd, settings) : null;
      if (!base) return null;
      stdout = await this.gh([...args, '--repo', base]);
    } else {
      stdout = await this.gh(args, { cwd });
    }
    try {
      const list = JSON.parse(stdout) as unknown;
      const first = Array.isArray(list) ? obj(list[0]) : {};
      return str(first.url) || null;
    } catch {
      return null;
    }
  }

  /** Arm GitHub's own auto-merge, which then enforces branch protection and required reviews itself. */
  async enableAutoMerge(ref: PrRef, method: PrMergeMethod): Promise<void> {
    await this.gh(['pr', 'merge', ref.url, '--auto', `--${method}`]);
  }

  async disableAutoMerge(ref: PrRef): Promise<void> {
    await this.gh(['pr', 'merge', ref.url, '--disable-auto']);
  }

  /**
   * Merge now. `--match-head-commit` pins the merge to the commit the readiness check looked at,
   * so a push landing between the read and this call makes GitHub refuse rather than merge
   * code nobody evaluated.
   */
  async merge(ref: PrRef, method: PrMergeMethod, headSha: string): Promise<void> {
    await this.gh(['pr', 'merge', ref.url, `--${method}`, '--match-head-commit', headSha]);
  }

  /**
   * Add the PR to its base branch's merge queue, the only way into a branch that has one.
   * `expectedHeadOid` does what `--match-head-commit` does for a merge: a push after the
   * readiness read makes GitHub refuse rather than queue code nobody evaluated. The queue merges
   * with its own configured method. Returns the position GitHub gave it, or 0 if it gave none.
   */
  async enqueue(nodeId: string, headSha: string): Promise<number> {
    const stdout = await this.gh([
      'api',
      'graphql',
      '-f',
      `query=${ENQUEUE_MUTATION}`,
      '-f',
      `id=${nodeId}`,
      '-f',
      `sha=${headSha}`,
    ]);
    let raw: Json;
    try {
      raw = obj(JSON.parse(stdout));
    } catch {
      return 0;
    }
    const error = graphqlError(raw);
    if (error) throw new GhError('failed', error.message);
    return num(obj(obj(obj(raw.data).enqueuePullRequest).mergeQueueEntry).position);
  }
}
