import { Kind, parse, print, type DocumentNode, type FieldNode, type SelectionNode, type ValueNode } from 'graphql';
import { parseRemoteLocation } from '../../fleet/repository';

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
};

/**
 * Why a request got the login or not. Append-only: the approval log counts these.
 * `read`: a read the grant covers. `no-grant`: the call has no grant. `other-host`: not the API host; never sent.
 * `method`: a REST method other than GET or HEAD. `endpoint`: an endpoint that names no repository and is not listed.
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
export type GitHubDecision = { attach: boolean; reason: GitHubDecisionReason; target?: string; body?: string };

export const GITHUB_API_HOST = 'api.github.com';

/** REST endpoints that name no repository and need the login to answer for it. */
const UNSCOPED_REST_READS = new Set(['/user', '/rate_limit']);

/** Characters a path segment may hold as sent; anything else (`%` escapes included) is not read. */
const PLAIN_SEGMENT = /^[A-Za-z0-9._~!$&'()*+,;=:@-]+$/;

/** Caps how much of a GraphQL document is parsed (graphql-js `maxTokens`). */
const MAX_GRAPHQL_TOKENS = 20_000;

export function classifyGitHubRequest(request: GitHubRequest, grant: GitHubGrant, scope: GitHubScope): GitHubDecision {
  if (request.host.toLowerCase() !== GITHUB_API_HOST) return { attach: false, reason: 'other-host' };
  const target = canonicalTarget(request.target);
  if (!target) return { attach: false, reason: grant === 'read' ? 'unparseable' : 'no-grant' };
  if (target.path === '/graphql') {
    if (request.method !== 'POST') return decide(grant, 'method', target.text);
    return classifyGraphql(request.body, grant, scope, target.text);
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') return decide(grant, 'method', target.text);
  if (UNSCOPED_REST_READS.has(target.path)) return decide(grant, 'read', target.text);
  const [first, owner, name] = target.segments;
  if (first !== 'repos' || owner === undefined || name === undefined) return decide(grant, 'endpoint', target.text);
  return decide(grant, scope.has(repoKey(owner, name)) ? 'read' : 'out-of-scope', target.text);
}

/** The decision for a request read as `reason`: only a `read` under the `read` grant attaches. */
function decide(grant: GitHubGrant, reason: GitHubDecisionReason, target: string, body?: string): GitHubDecision {
  const rebuilt = body === undefined ? { target } : { target, body };
  if (grant !== 'read') return { attach: false, reason: 'no-grant', ...rebuilt };
  return { attach: reason === 'read', reason, ...rebuilt };
}

/** The scope entry for a remote URL on github.com, or null for any other host or shape. */
export function githubRepoOf(remote: string): string | null {
  const location = parseRemoteLocation(remote);
  if (!location || location.host.toLowerCase() !== 'github.com') return null;
  const segments = location.path.split('/').filter(Boolean);
  if (segments.length !== 2) return null;
  return repoKey(segments[0] as string, segments[1] as string);
}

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

/** Fields of `viewer` a query may select: who the login is, nothing it owns. */
const VIEWER_FIELDS = new Set(['login', 'id', 'databaseId', 'name', '__typename']);
/** Top-level fields that name no repository and read only the schema or the rate limit. */
const UNSCOPED_ROOT_FIELDS = new Set(['rateLimit', '__typename', '__type', '__schema']);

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
  return decide(grant, graphqlReason(request.document, request.variables, scope), target, rebuilt);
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
  if (name === 'viewer') return plainViewer(selection) ? 'read' : 'graphql-field';
  if (name !== 'repository') return 'graphql-field';
  const owner = stringArgument(selection, 'owner', variables);
  const repo = stringArgument(selection, 'name', variables);
  if (owner === null || repo === null) return 'unparseable';
  return scope.has(repoKey(owner, repo)) ? 'read' : 'out-of-scope';
}

function plainViewer(field: FieldNode): boolean {
  if ((field.arguments?.length ?? 0) > 0 || !field.selectionSet) return false;
  return field.selectionSet.selections.every(
    child => child.kind === Kind.FIELD && VIEWER_FIELDS.has(child.name.value) && !child.selectionSet
  );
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
