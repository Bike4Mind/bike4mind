import { Kind, parse, print, type DocumentNode, type FieldNode, type SelectionNode, type ValueNode } from 'graphql';

/**
 * Which GitHub API requests of a sandboxed call the app sends with the user's login (docs/sandbox-network-design.md
 * 4.11). The login never enters the sandbox: the app attaches it per request, and only when the call's grant allows
 * that request. This module is the one place that decides it; anything it cannot read is sent without the login.
 * What it returns to send is rebuilt from what it read, so GitHub never reads the request differently from here.
 */

/** What a call may have the login attached for: `none` for nothing, `read` for what `classifyGitHubRequest` reads as reads. */
export type GitHubGrant = 'none' | 'read';

/** The GitHub repositories a call's grant covers, as `owner/name` in lower case (GitHub matches both case-insensitively). */
export type GitHubScope = ReadonlySet<string>;

export type GitHubRequest = {
  /** The host the request is for, without a port. */
  host: string;
  method: string;
  /** The request target as sent: path and query. */
  target: string;
  /** The request body as text; absent when there is none. */
  body?: string;
  /** Whether the request carried a method-override header (`X-HTTP-Method-Override` and kin). */
  methodOverride?: boolean;
};

/**
 * Why a request got the login or not. Append-only: the approval log counts these.
 * `read`: a read the grant covers. `no-grant`: the call has no grant. `other-host`: not the API host; never sent.
 * `method`: a REST method other than GET or HEAD, or any method-override header. `endpoint`: names no repository.
 * `out-of-scope`: names a repository outside the scope. `mutation`: a GraphQL document with a non-query operation.
 * `graphql-field`: a GraphQL query with a top-level selection that is not listed. `unparseable`: anything not read.
 */
export type GitHubDecisionReason =
  | 'read'
  | 'no-grant'
  | 'other-host'
  | 'method'
  | 'endpoint'
  | 'out-of-scope'
  | 'mutation'
  | 'graphql-field'
  | 'unparseable';

/**
 * Whether to attach the login, and the request to send: `target` and `body` are rebuilt from what was read, and
 * absent when the request could not be read (it is then sent as it came, without the login).
 */
export type GitHubDecision = {
  attach: boolean;
  reason: GitHubDecisionReason;
  target?: string;
  body?: string;
  /** A read GraphQL body's top-level field names, for the log (`fieldsShape`). */
  fields?: string[];
};

export const GITHUB_API_HOST = 'api.github.com';
/** The host git fetches GitHub repositories from over smart HTTP. */
export const GITHUB_GIT_HOST = 'github.com';

/**
 * Characters a path segment may hold as sent; anything else (`%` escapes and `:` included) is not read, so the
 * request goes out without the login.
 */
const PLAIN_SEGMENT = /^[A-Za-z0-9._~!$&'()*+,;=@-]+$/;

/** Caps how much of a GraphQL document is parsed (graphql-js `maxTokens`). */
const MAX_GRAPHQL_TOKENS = 20_000;

export function classifyGitHubRequest(request: GitHubRequest, grant: GitHubGrant, scope: GitHubScope): GitHubDecision {
  if (request.host.toLowerCase() !== GITHUB_API_HOST) return { attach: false, reason: 'other-host' };
  const target = canonicalTarget(request.target);
  if (!target) return { attach: false, reason: grant === 'read' ? 'unparseable' : 'no-grant' };
  if (target.path === '/graphql') {
    // Only the body is read, so a query string beside it is never passed on with the login.
    if (target.text !== '/graphql') return decide(grant, 'endpoint', target.text);
    if (request.method !== 'POST' || request.methodOverride) return decide(grant, 'method', target.text);
    return classifyGraphql(request.body, grant, scope, target.text);
  }
  if (request.methodOverride) return decide(grant, 'method', target.text);
  if (request.method !== 'GET' && request.method !== 'HEAD') return decide(grant, 'method', target.text);
  const [first, owner, name] = target.segments;
  if (first !== 'repos' || owner === undefined || name === undefined) return decide(grant, 'endpoint', target.text);
  return decide(grant, inScope(scope, owner, name) ? 'read' : 'out-of-scope', target.text);
}

/**
 * A git smart-HTTP request to github.com from a read-grant call's git (githubGit.ts): only the two upload-pack
 * requests of a fetch of an in-scope repository are reads. `request.host` is not read; the caller names github.com.
 * Pushes (receive-pack), LFS and anything else are `endpoint`, so they go out without the login.
 */
export function classifyGitHubGitRequest(
  request: Pick<GitHubRequest, 'method' | 'target'>,
  grant: GitHubGrant,
  scope: GitHubScope
): GitHubDecision {
  const target = canonicalTarget(request.target);
  if (!target) return { attach: false, reason: grant === 'read' ? 'unparseable' : 'no-grant' };
  const [owner, name, ...rest] = target.segments;
  const service = rest.join('/');
  const advertisement = service === 'info/refs' && target.text === `${target.path}?service=git-upload-pack`;
  const pack = service === 'git-upload-pack' && target.text === target.path;
  if (owner === undefined || name === undefined || (!advertisement && !pack)) {
    return decide(grant, 'endpoint', target.text);
  }
  if (request.method !== (advertisement ? 'GET' : 'POST')) return decide(grant, 'method', target.text);
  return decide(grant, inScope(scope, owner, name) ? 'read' : 'out-of-scope', target.text);
}

/** The decision for a request read as `reason`: only a `read` under the `read` grant attaches. */
function decide(grant: GitHubGrant, reason: GitHubDecisionReason, target: string, body?: string): GitHubDecision {
  const rebuilt = body === undefined ? { target } : { target, body };
  if (grant !== 'read') return { attach: false, reason: 'no-grant', ...rebuilt };
  return { attach: reason === 'read', reason, ...rebuilt };
}

/** Whether `owner/name` is in scope; an owner or name outside GitHub's ASCII characters never is, before any case fold. */
function inScope(scope: GitHubScope, owner: string, name: string): boolean {
  return GITHUB_NAME.test(owner) && GITHUB_NAME.test(name) && scope.has(repoKey(owner, name));
}

const GITHUB_NAME = /^[A-Za-z0-9._-]+$/;

/** `owner/name` in scope form; `name` may carry git's `.git`. */
export function repoKey(owner: string, name: string): string {
  return `${owner}/${name.replace(/\.git$/i, '')}`.toLowerCase();
}

type CanonicalTarget = { path: string; segments: string[]; text: string };

/**
 * The target rebuilt from its parts, or null for any spelling a server might read differently from here: escapes
 * in the path, empty or dot segments, backslashes, a fragment. A single trailing slash is dropped.
 */
function canonicalTarget(raw: string): CanonicalTarget | null {
  if (!raw.startsWith('/') || /[#\s\\]/.test(raw)) return null;
  const at = raw.indexOf('?');
  let path = at === -1 ? raw : raw.slice(0, at);
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  const segments = path.slice(1).split('/');
  if (!segments.every(segment => PLAIN_SEGMENT.test(segment) && segment !== '.' && segment !== '..')) return null;
  const query = new URLSearchParams(at === -1 ? '' : raw.slice(at + 1)).toString();
  return { path, segments, text: query === '' ? path : `${path}?${query}` };
}

// --- GraphQL ---------------------------------------------------------------------------------------------------

/**
 * Top-level fields that name no repository and read only the schema. gh asks `__type(name:)` before some queries
 * (`pr checks`, `release list`), and GitHub answers no GraphQL request without a login.
 */
const UNSCOPED_ROOT_FIELDS = new Set(['__typename', '__type']);

function classifyGraphql(
  body: string | undefined,
  grant: GitHubGrant,
  scope: GitHubScope,
  target: string
): GitHubDecision {
  const request = readGraphqlRequest(body);
  if (!request) return { attach: false, reason: grant === 'read' ? 'unparseable' : 'no-grant' };
  const rebuilt = JSON.stringify({
    query: print(request.document),
    variables: request.variables,
    ...(request.operationName === undefined ? {} : { operationName: request.operationName }),
  });
  return {
    ...decide(grant, graphqlReason(request.document, request.variables, scope), target, rebuilt),
    fields: rootFieldNames(request.document),
  };
}

/** Top-level field names of every operation, `...` for a fragment spread there; never arguments or aliases. */
function rootFieldNames(document: DocumentNode): string[] {
  const names = new Set<string>();
  for (const definition of document.definitions) {
    if (definition.kind !== Kind.OPERATION_DEFINITION) continue;
    for (const selection of definition.selectionSet.selections) {
      names.add(selection.kind === Kind.FIELD ? selection.name.value : '...');
    }
  }
  return [...names];
}

/** The log's shape for a GraphQL request: `/graphql {repository,__type}`, at most 8 names of at most 40 characters. */
export function fieldsShape(fields: readonly string[]): string {
  const listed = fields.slice(0, 8).map(name => name.slice(0, 40));
  return `/graphql {${listed.join(',')}${fields.length > 8 ? ',...' : ''}}`;
}

type GraphqlRequest = {
  document: DocumentNode;
  variables: Record<string, unknown>;
  operationName?: string | null;
};

/** The parsed body, or null when it is not a GraphQL request this reads: not JSON, no query, or a syntax error. */
function readGraphqlRequest(body: string | undefined): GraphqlRequest | null {
  if (body === undefined) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isRecord(payload) || typeof payload.query !== 'string') return null;
  const variables = payload.variables ?? {};
  if (!isRecord(variables)) return null;
  const operationName = payload.operationName;
  if (operationName !== undefined && operationName !== null && typeof operationName !== 'string') return null;
  let document: DocumentNode;
  try {
    document = parse(payload.query, { noLocation: true, maxTokens: MAX_GRAPHQL_TOKENS });
  } catch {
    return null;
  }
  return { document, variables, ...(operationName === undefined ? {} : { operationName }) };
}

function graphqlReason(
  document: DocumentNode,
  variables: Record<string, unknown>,
  scope: GitHubScope
): GitHubDecisionReason {
  let operations = 0;
  for (const definition of document.definitions) {
    if (definition.kind === Kind.FRAGMENT_DEFINITION) continue;
    if (definition.kind !== Kind.OPERATION_DEFINITION) return 'unparseable';
    if (definition.operation !== 'query') return 'mutation';
    operations++;
  }
  if (operations === 0) return 'unparseable';
  for (const definition of document.definitions) {
    if (definition.kind !== Kind.OPERATION_DEFINITION) continue;
    for (const selection of definition.selectionSet.selections) {
      const reason = rootFieldReason(selection, variables, scope);
      if (reason !== 'read') return reason;
    }
  }
  return 'read';
}

/** A top-level selection, by field name (an alias is not a name); a fragment here is never read. */
function rootFieldReason(
  selection: SelectionNode,
  variables: Record<string, unknown>,
  scope: GitHubScope
): GitHubDecisionReason {
  if (selection.kind !== Kind.FIELD) return 'graphql-field';
  const name = selection.name.value;
  if (UNSCOPED_ROOT_FIELDS.has(name)) return 'read';
  if (name !== 'repository') return 'graphql-field';
  const owner = stringArgument(selection, 'owner', variables);
  const repo = stringArgument(selection, 'name', variables);
  if (owner === null || repo === null) return 'unparseable';
  return inScope(scope, owner, repo) ? 'read' : 'out-of-scope';
}

/** A string argument given literally or by a variable the request sets to a string; else null. */
function stringArgument(field: FieldNode, name: string, variables: Record<string, unknown>): string | null {
  const [argument, ...repeated] = (field.arguments ?? []).filter(candidate => candidate.name.value === name);
  if (!argument || repeated.length > 0) return null;
  const value: ValueNode = argument.value;
  if (value.kind === Kind.STRING) return value.value === '' ? null : value.value;
  if (value.kind !== Kind.VARIABLE || !Object.hasOwn(variables, value.name.value)) return null;
  const given = variables[value.name.value];
  return typeof given === 'string' && given !== '' ? given : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** GitHub REST resource names, which the log keeps; any other segment (a branch, user or tag name) is masked. */
const RESOURCE_NAMES: ReadonlySet<string> = new Set([
  'repos',
  'orgs',
  'users',
  'user',
  'pulls',
  'issues',
  'comments',
  'reviews',
  'files',
  'commits',
  'check-runs',
  'check-suites',
  'annotations',
  'actions',
  'runs',
  'jobs',
  'artifacts',
  'workflows',
  'logs',
  'attempts',
  'releases',
  'latest',
  'tags',
  'branches',
  'labels',
  'milestones',
  'contents',
  'readme',
  'statuses',
  'status',
  'compare',
  'git',
  'refs',
  'trees',
  'blobs',
  'events',
  'timeline',
  'assignees',
  'collaborators',
  'deployments',
  'environments',
  'hooks',
  'keys',
  'variables',
  'secrets',
  'rate_limit',
  'graphql',
  'search',
  'zip',
  'timing',
  'requested_reviewers',
  'merge',
  'languages',
  'topics',
  'forks',
  'stargazers',
  'subscribers',
  'contributors',
  'teams',
  'members',
]);
const MAX_SHAPE_SEGMENTS = 8;

/**
 * A request's path with its names and numbers left out, for the approval log: `/repos/{owner}/{repo}/pulls/{n}`.
 * Another host is logged by name only, and a path that is not read as `{unread}`.
 */
export function pathShape(host: string, target: string): string {
  if (host.toLowerCase() !== GITHUB_API_HOST) return `${host.toLowerCase()} {path}`;
  const canonical = canonicalTarget(target);
  if (!canonical) return '{unread}';
  // A file path follows `contents`: none of it is a resource name.
  const files = canonical.segments.indexOf('contents');
  const segments = canonical.segments.map((segment, index) => {
    if (files !== -1 && index > files) return '{x}';
    if (canonical.segments[0] === 'repos' && index === 1) return '{owner}';
    if (canonical.segments[0] === 'repos' && index === 2) return '{repo}';
    if (/^\d+$/.test(segment)) return '{n}';
    return RESOURCE_NAMES.has(segment) ? segment : '{x}';
  });
  const shown = segments.slice(0, MAX_SHAPE_SEGMENTS);
  return `/${shown.join('/')}${segments.length > shown.length ? '/...' : ''}`;
}

/** git's smart-HTTP and LFS path words, which the log keeps after `/{owner}/{repo}`. */
const GIT_PATH_NAMES: ReadonlySet<string> = new Set([
  'info',
  'refs',
  'git-upload-pack',
  'git-receive-pack',
  'lfs',
  'objects',
  'batch',
  'locks',
]);

/** A github.com git request's path for the approval log: `/{owner}/{repo}/info/refs`. */
export function gitPathShape(target: string): string {
  const canonical = canonicalTarget(target);
  if (!canonical || canonical.segments.length < 2) return '{unread}';
  const rest = canonical.segments.slice(2, MAX_SHAPE_SEGMENTS).map(word => (GIT_PATH_NAMES.has(word) ? word : '{x}'));
  const more = canonical.segments.length > MAX_SHAPE_SEGMENTS ? '/...' : '';
  return `/${['{owner}', '{repo}', ...rest].join('/')}${more}`;
}
