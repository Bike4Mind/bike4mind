import { describe, expect, it } from 'vitest';
import {
  classifyGitHubGitRequest,
  classifyGitHubRequest,
  fieldsShape,
  gitPathShape,
  pathShape,
  type GitHubRequest,
} from './githubGrant';
import { githubRepoOf } from './sandboxHosts';

const SCOPE = new Set(['bike4mind/bike4mind']);

const api = (method: string, target: string, body?: string): GitHubRequest => ({
  host: 'api.github.com',
  method,
  target,
  ...(body === undefined ? {} : { body }),
});

const graphql = (query: string, variables?: unknown, extra: Record<string, unknown> = {}): GitHubRequest =>
  api('POST', '/graphql', JSON.stringify({ query, ...(variables === undefined ? {} : { variables }), ...extra }));

const reasonOf = (request: GitHubRequest) => classifyGitHubRequest(request, 'read', SCOPE).reason;

describe('classifyGitHubRequest: REST', () => {
  it.each([
    ['GET', '/repos/Bike4Mind/bike4mind/pulls/1', 'read'],
    ['HEAD', '/repos/bike4mind/BIKE4MIND', 'read'],
    ['GET', '/repos/bike4mind/bike4mind/contents/README.md?ref=main', 'read'],
    ['GET', '/repos/bike4mind/bike4mind/', 'read'],
    ['GET', '/user', 'endpoint'],
    ['GET', '/rate_limit', 'endpoint'],
    ['POST', '/repos/bike4mind/bike4mind/issues/1/comments', 'method'],
    ['PATCH', '/repos/bike4mind/bike4mind/pulls/1', 'method'],
    ['PUT', '/repos/bike4mind/bike4mind/pulls/1/merge', 'method'],
    ['DELETE', '/repos/bike4mind/bike4mind/git/refs/heads/x', 'method'],
    ['get', '/repos/bike4mind/bike4mind', 'method'],
    ['GET', '/repos/someone/private-thing/issues', 'out-of-scope'],
    ['GET', '/repos/bike4mind/bike4mind-other', 'out-of-scope'],
    ['GET', '/meta', 'endpoint'],
    ['GET', '/search/issues?q=repo:bike4mind/bike4mind', 'endpoint'],
    ['GET', '/repositories/123', 'endpoint'],
    ['GET', '/user/repos', 'endpoint'],
    ['GET', '/orgs/bike4mind/repos', 'endpoint'],
    ['GET', '/notifications', 'endpoint'],
    ['GET', '/repos/bike4mind', 'endpoint'],
  ])('%s %s -> %s', (method, target, reason) => {
    expect(reasonOf(api(method, target))).toBe(reason);
  });

  it.each([
    '/repos/bike4mind/bike4mind/../../other/private',
    '/repos/bike4mind/bike4mind/%2e%2e/x',
    '/repos/bike4mind%2Fbike4mind',
    '/repos//bike4mind/bike4mind',
    '/repos/bike4mind/./bike4mind',
    '/repos\\bike4mind\\bike4mind',
    '/user#frag',
    '/user x',
    'repos/bike4mind/bike4mind',
    'https://api.github.com/user',
  ])('does not read the target %s', target => {
    const decision = classifyGitHubRequest(api('GET', target), 'read', SCOPE);
    expect(decision).toEqual({ attach: false, reason: 'unparseable' });
  });

  it('sends the target rebuilt from what it read', () => {
    const decision = classifyGitHubRequest(
      api('GET', '/repos/o/r/issues/?state=open&q=a%3Ab+c'),
      'read',
      new Set(['o/r'])
    );
    expect(decision).toEqual({ attach: true, reason: 'read', target: '/repos/o/r/issues?state=open&q=a%3Ab+c' });
  });

  it('never attaches without the read grant', () => {
    const decision = classifyGitHubRequest(api('GET', '/repos/bike4mind/bike4mind'), 'none', SCOPE);
    expect(decision).toEqual({ attach: false, reason: 'no-grant', target: '/repos/bike4mind/bike4mind' });
  });

  it('withholds a request carrying a method override', () => {
    const request = { ...api('GET', '/repos/bike4mind/bike4mind'), methodOverride: true };
    expect(classifyGitHubRequest(request, 'read', SCOPE)).toMatchObject({ attach: false, reason: 'method' });
    const query = { ...graphql('{ __typename }'), methodOverride: true };
    expect(classifyGitHubRequest(query, 'read', SCOPE)).toMatchObject({ attach: false, reason: 'method' });
  });

  it('never serves another host, whatever the grant', () => {
    for (const host of ['github.com', 'uploads.github.com', 'objects.githubusercontent.com', 'API.GITHUB.COM.evil']) {
      const target = '/repos/bike4mind/bike4mind';
      expect(classifyGitHubRequest({ host, method: 'GET', target }, 'read', SCOPE)).toEqual({
        attach: false,
        reason: 'other-host',
      });
    }
  });

  it('matches the host case-insensitively', () => {
    expect(reasonOf({ host: 'API.github.com', method: 'GET', target: '/repos/bike4mind/bike4mind' })).toBe('read');
  });
});

describe('classifyGitHubRequest: GraphQL', () => {
  const pullRequest =
    'query PullRequestByNumber($owner: String!, $repo: String!, $pr_number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $pr_number) { title ...f } } } fragment f on PullRequest { number }';

  it('attaches to a query on an in-scope repository named by variables', () => {
    expect(reasonOf(graphql(pullRequest, { owner: 'Bike4Mind', repo: 'bike4mind', pr_number: 1 }))).toBe('read');
  });

  it.each([
    ['anonymous', '{ repository(owner: "bike4mind", name: "bike4mind") { id } }', 'read'],
    ['literal arguments', 'query { repository(name: "bike4mind", owner: "bike4mind") { id } }', 'read'],
    ['escaped literal', 'query { repository(owner: "bike\\u0034mind", name: "bike4mind") { id } }', 'read'],
    ['schema probe', 'query PullRequest_fields { __type(name: "PullRequest") { fields { name } } }', 'read'],
    ['typename', 'query { __typename }', 'read'],
    [
      'two queries',
      'query A { __typename } query B { repository(owner: "bike4mind", name: "bike4mind") { id } }',
      'read',
    ],
    ['viewer login', 'query { viewer { login } }', 'graphql-field'],
    ['rate limit', 'query { rateLimit { remaining } }', 'graphql-field'],
    ['whole schema', 'query { __schema { types { name } } }', 'graphql-field'],
    ['mutation', 'mutation { addComment(input: {subjectId: "x", body: "y"}) { clientMutationId } }', 'mutation'],
    ['query beside a mutation', 'query A { __typename } mutation B { x }', 'mutation'],
    ['subscription', 'subscription { x }', 'mutation'],
    ['out-of-scope repository', 'query { repository(owner: "other", name: "private") { id } }', 'out-of-scope'],
    [
      'second root field out of scope',
      '{ a: repository(owner: "bike4mind", name: "bike4mind") { id } b: repository(owner: "o", name: "p") { id } }',
      'out-of-scope',
    ],
    ['viewer repositories', 'query { viewer { login repositories(first: 5) { nodes { name } } } }', 'graphql-field'],
    ['node by id (gh pr checks)', 'query PullRequestStatusChecks($id: ID!) { node(id: $id) { id } }', 'graphql-field'],
    ['search', 'query { search(query: "x", type: REPOSITORY, first: 1) { repositoryCount } }', 'graphql-field'],
    ['alias hiding a field', 'query { repository: organization(login: "x") { id } }', 'graphql-field'],
    ['top-level inline fragment', 'query { ... on Query { __typename } }', 'graphql-field'],
    ['top-level fragment spread', 'query { ...q } fragment q on Query { __typename }', 'graphql-field'],
    ['missing name', 'query { repository(owner: "bike4mind") { id } }', 'unparseable'],
    ['repeated owner', '{ repository(owner: "bike4mind", owner: "x", name: "bike4mind") { id } }', 'unparseable'],
    ['numeric owner', '{ repository(owner: 1, name: "bike4mind") { id } }', 'unparseable'],
    ['syntax error', 'query { repository(owner: "bike4mind" name: ', 'unparseable'],
    ['type definition', 'type Query { x: Int }', 'unparseable'],
    ['fragments only', 'fragment f on Query { __typename }', 'unparseable'],
  ])('%s -> %s', (_label, query, reason) => {
    expect(reasonOf(graphql(query))).toBe(reason);
  });

  it.each([
    ['variable not given', {}],
    ['variable not a string', { owner: ['bike4mind'], repo: 'bike4mind' }],
    ['variable out of scope', { owner: 'other', repo: 'bike4mind' }],
  ])('withholds when the %s', (_label, variables) => {
    const query =
      'query($owner: String = "bike4mind", $repo: String!) { repository(owner: $owner, name: $repo) { id } }';
    expect(classifyGitHubRequest(graphql(query, variables), 'read', SCOPE).attach).toBe(false);
  });

  it.each([
    ['not JSON', 'query { viewer { login } }'],
    ['an array', JSON.stringify([{ query: '{ viewer { login } }' }])],
    ['no query', JSON.stringify({ variables: {} })],
    ['variables not an object', JSON.stringify({ query: '{ viewer { login } }', variables: '[]' })],
    ['operationName not a string', JSON.stringify({ query: '{ viewer { login } }', operationName: 1 })],
  ])('does not read a body that is %s', (_label, body) => {
    expect(classifyGitHubRequest(api('POST', '/graphql', body), 'read', SCOPE)).toEqual({
      attach: false,
      reason: 'unparseable',
    });
  });

  it('withholds a GraphQL request with no body or another method', () => {
    expect(reasonOf(api('POST', '/graphql'))).toBe('unparseable');
    expect(reasonOf(api('GET', '/graphql?query={viewer{login}}'))).toBe('endpoint');
  });

  it('withholds a REST path with a colon in any segment', () => {
    expect(reasonOf(api('GET', '/repos/Bike4Mind/bike4mind/compare/main...other:x'))).toBe('unparseable');
    expect(reasonOf(api('GET', '/repos/Bike4Mind/bike4mind/compare/main...other'))).toBe('read');
  });

  it('withholds a GraphQL request with any query string, whatever its body', () => {
    const body = JSON.stringify({ query: '{ repository(owner: "Bike4Mind", name: "bike4mind") { id } }' });
    expect(reasonOf(api('POST', '/graphql?x=1', body))).toBe('endpoint');
    expect(reasonOf(api('POST', '/graphql', body))).toBe('read');
  });

  it('never matches an owner or name outside ASCII, before folding case', () => {
    // U+212A KELVIN SIGN lower-cases to an ASCII "k".
    const scope = new Set(['k/r']);
    const body = JSON.stringify({ query: '{ repository(owner: "\u212a", name: "r") { id } }' });
    expect(classifyGitHubRequest(api('POST', '/graphql', body), 'read', scope).reason).toBe('out-of-scope');
    const ascii = JSON.stringify({ query: '{ repository(owner: "K", name: "r") { id } }' });
    expect(classifyGitHubRequest(api('POST', '/graphql', ascii), 'read', scope).reason).toBe('read');
    expect(classifyGitHubRequest(api('GET', '/repos/\u212a/r'), 'read', scope).reason).not.toBe('read');
  });

  it('withholds a document past the token cap', () => {
    const query = `query { viewer { ${'login '.repeat(30_000)} } }`;
    expect(reasonOf(graphql(query))).toBe('unparseable');
  });

  it('sends a body rebuilt from the parsed request, keeping only what it read', () => {
    const body = `{"query": "query { repository(owner: \\"x\\", name: \\"y\\") { id } }", "query": "{ __typename } # last wins", "variables": {"a": 1}, "extensions": {"persistedQuery": {}}}`;
    const decision = classifyGitHubRequest(api('POST', '/graphql', body), 'read', SCOPE);
    expect(decision.attach).toBe(true);
    expect(JSON.parse(decision.body ?? '')).toEqual({ query: '{\n  __typename\n}', variables: { a: 1 } });
  });

  it('keeps operationName in the rebuilt body', () => {
    const decision = classifyGitHubRequest(
      graphql('query A { viewer { login } }', undefined, { operationName: 'A' }),
      'read',
      SCOPE
    );
    expect(JSON.parse(decision.body ?? '')).toMatchObject({ operationName: 'A', variables: {} });
  });
});

describe('classifyGitHubGitRequest', () => {
  const ADVERTISE = '/info/refs?service=git-upload-pack';
  it.each([
    ['GET', `/Bike4Mind/bike4mind.git${ADVERTISE}`, 'read'],
    ['POST', '/Bike4Mind/bike4mind.git/git-upload-pack', 'read'],
    ['GET', `/BIKE4MIND/Bike4Mind${ADVERTISE}`, 'read'],
    ['POST', '/bike4mind/bike4mind/git-upload-pack', 'read'],
    ['GET', `/other/repo.git${ADVERTISE}`, 'out-of-scope'],
    ['POST', '/other/repo.git/git-upload-pack', 'out-of-scope'],
    ['GET', '/bike4mind/bike4mind.git/info/refs?service=git-receive-pack', 'endpoint'],
    ['POST', '/bike4mind/bike4mind.git/git-receive-pack', 'endpoint'],
    ['POST', '/bike4mind/bike4mind.git/info/lfs/objects/batch', 'endpoint'],
    ['GET', '/bike4mind/bike4mind.git/info/refs', 'endpoint'],
    ['GET', `/bike4mind/bike4mind.git${ADVERTISE}&x=1`, 'endpoint'],
    ['POST', '/bike4mind/bike4mind.git/git-upload-pack?x=1', 'endpoint'],
    ['GET', '/bike4mind/bike4mind.git/objects/info/packs', 'endpoint'],
    ['GET', '/bike4mind', 'endpoint'],
    ['POST', `/bike4mind/bike4mind.git${ADVERTISE}`, 'method'],
    ['GET', '/bike4mind/bike4mind.git/git-upload-pack', 'method'],
    ['GET', `/bike4mind/%62ike4mind${ADVERTISE}`, 'unparseable'],
    ['GET', `/x/../bike4mind/bike4mind${ADVERTISE}`, 'unparseable'],
  ])('%s %s -> %s', (method, target, reason) => {
    const decision = classifyGitHubGitRequest({ method, target }, 'read', SCOPE);
    expect(decision.reason).toBe(reason);
    expect(decision.attach).toBe(reason === 'read');
  });

  it('attaches nothing without the grant', () => {
    const decision = classifyGitHubGitRequest({ method: 'POST', target: '/bike4mind/bike4mind/git-upload-pack' }, 'none', SCOPE);
    expect(decision).toMatchObject({ attach: false, reason: 'no-grant' });
  });

  it.each([
    ['/Bike4Mind/bike4mind.git/info/refs?service=git-upload-pack', '/{owner}/{repo}/info/refs'],
    ['/o/r/git-upload-pack', '/{owner}/{repo}/git-upload-pack'],
    ['/o/r.git/info/lfs/objects/batch', '/{owner}/{repo}/info/lfs/objects/batch'],
    ['/o/r/secret-branch', '/{owner}/{repo}/{x}'],
    ['/o', '{unread}'],
    ['/o/%72', '{unread}'],
  ])('logs %s as %s', (target, shape) => {
    expect(gitPathShape(target)).toBe(shape);
  });
});

describe('pathShape', () => {
  it.each([
    ['api.github.com', '/repos/Bike4Mind/bike4mind/pulls/10404?per_page=1', '/repos/{owner}/{repo}/pulls/{n}'],
    ['api.github.com', '/repos/o/r/contents/src/secret-plan.md', '/repos/{owner}/{repo}/contents/{x}/{x}'],
    ['api.github.com', '/repos/o/r/actions/runs/1/jobs', '/repos/{owner}/{repo}/actions/runs/{n}/jobs'],
    ['api.github.com', '/graphql', '/graphql'],
    [
      'api.github.com',
      '/repos/o/r/pulls/1/comments/2/reviews/3/files',
      '/repos/{owner}/{repo}/pulls/{n}/comments/{n}/reviews/...',
    ],
    ['api.github.com', '/repos/o/r/branches/feature-x', '/repos/{owner}/{repo}/branches/{x}'],
    ['api.github.com', '/orgs/acme/repos', '/orgs/{x}/repos'],
    ['api.github.com', '/users/someone', '/users/{x}'],
    ['api.github.com', '/repos/o/%2e%2e', '{unread}'],
    ['Objects.GitHubUserContent.com', '/private/path', 'objects.githubusercontent.com {path}'],
  ])('%s %s -> %s', (host, target, shape) => {
    expect(pathShape(host, target)).toBe(shape);
  });
});

describe('githubRepoOf', () => {
  it.each([
    ['https://github.com/Bike4Mind/bike4mind.git', 'bike4mind/bike4mind'],
    ['https://github.com/Bike4Mind/bike4mind', 'bike4mind/bike4mind'],
    ['git@github.com:Bike4Mind/bike4mind.git', 'bike4mind/bike4mind'],
    ['ssh://git@github.com/Bike4Mind/bike4mind.git', 'bike4mind/bike4mind'],
    ['https://GitHub.com/a/b', 'a/b'],
    ['https://gitlab.com/a/b.git', null],
    ['https://github.example.com/a/b.git', null],
    ['https://github.com/a/b/c', null],
    ['/local/path', null],
  ])('%s -> %s', (remote, repo) => {
    expect(githubRepoOf(remote)).toBe(repo);
  });
});

describe('fieldsShape', () => {
  it('lists at most 8 names, each cut to 40 characters', () => {
    expect(fieldsShape(['repository', '__type'])).toBe('/graphql {repository,__type}');
    expect(fieldsShape([...'abcdefghij'])).toBe('/graphql {a,b,c,d,e,f,g,h,...}');
    expect(fieldsShape(['x'.repeat(50)])).toBe(`/graphql {${'x'.repeat(40)}}`);
  });
});
