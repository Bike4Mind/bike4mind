import { mkdtemp, rm, stat } from 'node:fs/promises';
import http, { type IncomingHttpHeaders } from 'node:http';
import type https from 'node:https';
import net from 'node:net';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  openGitHubSocket,
  type GitHubRequestRecord,
  type GitHubSocket,
  type GitHubSocketOptions,
} from './githubSocket';

/** Shaped like a token; never a real one. */
const LOGIN = `gho_${'L'.repeat(36)}`;

type Seen = { method: string; url: string; headers: IncomingHttpHeaders; body: string };

let upstream: http.Server;
let upstreamPort: number;
let seen: Seen[];
let folder: string;
let sockets: GitHubSocket[] = [];
let count = 0;

beforeAll(async () => {
  upstream = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(chunk as Buffer));
    request.on('end', () => {
      seen.push({
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      // Answers like the API for a private repository: found only with the login.
      const signedIn = request.headers.authorization === `token ${LOGIN}`;
      response.writeHead(signedIn ? 200 : 404, { 'content-type': 'application/json', 'x-upstream': 'yes' });
      response.end(signedIn ? '{"ok":true}' : '{"message":"Not Found"}');
    });
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', () => resolve()));
  upstreamPort = (upstream.address() as { port: number }).port;
  // Short and outside the test temp root: macOS caps socket paths at 104 bytes.
  folder = await mkdtemp('/tmp/b4m-gh-test-');
});

afterAll(async () => {
  await new Promise<void>(resolve => upstream.close(() => resolve()));
  await rm(folder, { recursive: true, force: true });
});

afterEach(async () => {
  await Promise.all(sockets.map(socket => socket.close()));
  sockets = [];
});

/** Sends what the socket would send to api.github.com to the local stand-in instead, and checks it asked for TLS. */
const send = (options: https.RequestOptions): http.ClientRequest => {
  expect(options).toMatchObject({ host: 'api.github.com', port: 443, servername: 'api.github.com' });
  return http.request({ ...options, host: '127.0.0.1', port: upstreamPort });
};

async function open(
  overrides: Partial<GitHubSocketOptions> = {}
): Promise<{ path: string; records: GitHubRequestRecord[] }> {
  seen = [];
  const records: GitHubRequestRecord[] = [];
  const path = join(folder, `${++count}.s`);
  sockets.push(
    await openGitHubSocket({
      path,
      grant: 'read',
      scope: new Set(['bike4mind/bike4mind']),
      login: async () => LOGIN,
      apiAllowed: true,
      onRequest: record => records.push(record),
      send,
      ...overrides,
    })
  );
  return { path, records };
}

function request(
  path: string,
  method: string,
  target: string,
  options: { headers?: Record<string, string>; body?: string } = {}
): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const outgoing = http.request(
      {
        socketPath: path,
        method,
        path: target,
        headers: { host: 'api.github.com', authorization: 'token placeholder', ...options.headers },
      },
      response => {
        const chunks: Buffer[] = [];
        response.on('data', chunk => chunks.push(chunk as Buffer));
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString(),
          })
        );
      }
    );
    outgoing.on('error', reject);
    outgoing.end(options.body);
  });
}

describe('openGitHubSocket', () => {
  it('only the app may use the socket file', async () => {
    const { path } = await open();
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it('sends an in-scope read with the login in place of what the client sent', async () => {
    const { path, records } = await open();
    const response = await request(path, 'GET', '/repos/Bike4Mind/bike4mind/pulls/1?per_page=1', {
      headers: { cookie: 'session=x', accept: 'application/vnd.github+json' },
    });

    expect(response).toMatchObject({ status: 200, body: '{"ok":true}' });
    expect(response.headers['x-upstream']).toBe('yes');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.method).toBe('GET');
    expect(seen[0]?.url).toBe('/repos/Bike4Mind/bike4mind/pulls/1?per_page=1');
    expect(seen[0]?.headers).toMatchObject({
      host: 'api.github.com',
      authorization: `token ${LOGIN}`,
      accept: 'application/vnd.github+json',
    });
    expect(seen[0]?.headers.cookie).toBeUndefined();
    expect(records).toEqual([
      {
        host: 'api.github.com',
        method: 'GET',
        shape: '/repos/{owner}/{repo}/pulls/{n}',
        reason: 'read',
        attached: true,
        status: 200,
      },
    ]);
  });

  it('passes on only the listed request headers, less any the Connection header names', async () => {
    const { path } = await open();
    await request(path, 'GET', '/repos/Bike4Mind/bike4mind', {
      headers: {
        accept: 'application/json',
        'user-agent': 'GitHub CLI 2.103.3',
        'x-github-api-version': '2022-11-28',
        'if-none-match': 'W/"etag"',
        'x-custom': 'dropped',
        'x-forwarded-for': '10.0.0.1',
        connection: 'keep-alive, if-none-match',
      },
    });

    const headers = seen[0]?.headers ?? {};
    expect(headers).toMatchObject({
      accept: 'application/json',
      'user-agent': 'GitHub CLI 2.103.3',
      'x-github-api-version': '2022-11-28',
    });
    expect(headers['if-none-match']).toBeUndefined();
    expect(headers['x-custom']).toBeUndefined();
    expect(headers['x-forwarded-for']).toBeUndefined();
  });

  it('sends an attached GET with no body, whatever the client sent', async () => {
    const { path } = await open();
    await request(path, 'GET', '/repos/Bike4Mind/bike4mind', { body: 'smuggled', headers: { 'content-length': '8' } });

    expect(seen[0]?.headers.authorization).toBe(`token ${LOGIN}`);
    expect(seen[0]?.body).toBe('');
    expect(seen[0]?.headers['content-length']).toBeUndefined();
  });

  it('sets its own content type on a rebuilt GraphQL body', async () => {
    const { path } = await open();
    const body = JSON.stringify({ query: '{ repository(owner: "Bike4Mind", name: "bike4mind") { id } }' });
    await request(path, 'POST', '/graphql', { body, headers: { 'content-type': 'text/plain' } });

    expect(seen[0]?.headers['content-type']).toBe('application/json');
  });

  it('sends nothing for a call that ended while the login was read', async () => {
    const opened: { socket?: GitHubSocket } = {};
    const { path, records } = await open({
      login: async () => {
        await opened.socket?.close();
        return LOGIN;
      },
    });
    opened.socket = sockets.at(-1);
    const response = await request(path, 'GET', '/repos/Bike4Mind/bike4mind').catch(() => ({ status: 0 }));

    expect(seen).toEqual([]);
    expect([0, 503]).toContain(response.status);
    expect(records.every(record => !record.attached)).toBe(true);
  });

  it('sends a request with a method override without the login, and without the override', async () => {
    const { path, records } = await open();
    await request(path, 'GET', '/repos/bike4mind/bike4mind', { headers: { 'x-http-method-override': 'DELETE' } });
    expect(seen[0]?.headers.authorization).toBeUndefined();
    expect(seen[0]?.headers['x-http-method-override']).toBeUndefined();
    expect(records[0]).toMatchObject({ reason: 'method', attached: false });
  });

  it('sends to api.github.com whatever absolute target arrives, without the login', async () => {
    const { path, records } = await open();
    await request(path, 'GET', 'https://evil.example/repos/bike4mind/bike4mind');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.headers.host).toBe('api.github.com');
    expect(seen[0]?.headers.authorization).toBeUndefined();
    expect(records[0]).toMatchObject({ host: 'api.github.com', reason: 'unparseable', attached: false });
  });

  it.each([
    ['out of scope', 'GET', '/repos/other/private', 'out-of-scope'],
    ['a write', 'POST', '/repos/bike4mind/bike4mind/issues/1/comments', 'method'],
    ['an unlisted endpoint', 'GET', '/user/repos', 'endpoint'],
  ])('sends %s without any login', async (_label, method, target, reason) => {
    const { path, records } = await open();
    const response = await request(path, method, target, { body: method === 'POST' ? '{"body":"x"}' : undefined });

    expect(response.status).toBe(404);
    expect(seen[0]?.headers.authorization).toBeUndefined();
    expect(records).toEqual([
      expect.objectContaining({ host: 'api.github.com', method, reason, attached: false, status: 404 }),
    ]);
  });

  it('sends a GraphQL query rebuilt from what it read, and a mutation without the login', async () => {
    const { path, records } = await open();
    const query = JSON.stringify({
      query: 'query($o: String!, $n: String!) { repository(owner: $o, name: $n) { id } }',
      variables: { o: 'bike4mind', n: 'bike4mind' },
      extensions: { dropped: true },
    });
    const mutation = JSON.stringify({ query: 'mutation { addStar(input: {starrableId: "x"}) { clientMutationId } }' });
    await request(path, 'POST', '/graphql', { body: query, headers: { 'content-type': 'application/json' } });
    await request(path, 'POST', '/graphql', { body: mutation, headers: { 'content-type': 'application/json' } });

    expect(seen.map(entry => entry.headers.authorization)).toEqual([`token ${LOGIN}`, undefined]);
    expect(JSON.parse(seen[0]?.body ?? '')).toEqual({
      query: 'query ($o: String!, $n: String!) {\n  repository(owner: $o, name: $n) {\n    id\n  }\n}',
      variables: { o: 'bike4mind', n: 'bike4mind' },
    });
    expect(Number(seen[0]?.headers['content-length'])).toBe(Buffer.byteLength(seen[0]?.body ?? ''));
    expect(records.map(record => [record.shape, record.reason, record.attached])).toEqual([
      ['/graphql {repository}', 'read', true],
      ['/graphql {addStar}', 'mutation', false],
    ]);
  });

  it('logs a withheld GraphQL request by its top-level fields, never their arguments', async () => {
    const { path, records } = await open();
    const body = JSON.stringify({ query: '{ viewer { login } node(id: "secret-id") { id } v2: viewer { id } }' });
    await request(path, 'POST', '/graphql', { body, headers: { 'content-type': 'application/json' } });

    expect(records).toEqual([expect.objectContaining({ shape: '/graphql {viewer,node}', reason: 'graphql-field' })]);
  });

  it('refuses another host when it has no way through the proxy', async () => {
    const { path, records } = await open();
    const response = await request(path, 'GET', '/some/asset', { headers: { host: 'objects.githubusercontent.com' } });

    expect(response.status).toBe(403);
    expect(seen).toEqual([]);
    expect(records).toEqual([
      {
        host: 'objects.githubusercontent.com',
        method: 'GET',
        shape: 'objects.githubusercontent.com {path}',
        reason: 'refused-host',
        attached: false,
        status: 403,
      },
    ]);
  });

  it('sends another host through the proxy connection, never with the login', async () => {
    const asked: string[] = [];
    const { path, records } = await open({
      connectOther: async host => {
        asked.push(host);
        return net.connect(upstreamPort, '127.0.0.1');
      },
    });
    const response = await request(path, 'GET', '/some/asset?sig=x', {
      headers: { host: 'Objects.GitHubUserContent.com', cookie: 'c=1' },
    });

    expect(asked).toEqual(['objects.githubusercontent.com']);
    expect(response.status).toBe(404);
    expect(seen[0]).toMatchObject({ url: '/some/asset?sig=x' });
    expect(seen[0]?.headers.host).toBe('objects.githubusercontent.com');
    expect(seen[0]?.headers.authorization).toBeUndefined();
    expect(seen[0]?.headers.cookie).toBeUndefined();
    expect(records[0]).toMatchObject({ reason: 'other-host', attached: false, status: 404 });
  });

  it('refuses another host the proxy refuses', async () => {
    const { path, records } = await open({
      connectOther: async () => Promise.reject(new Error('the proxy answered 403')),
    });
    const response = await request(path, 'GET', '/x', { headers: { host: 'example.com' } });
    expect(response.status).toBe(403);
    expect(records[0]).toMatchObject({ host: 'example.com', reason: 'refused-host' });
  });

  it('sends nothing when the allowlist leaves out api.github.com', async () => {
    const { path, records } = await open({ apiAllowed: false });
    expect((await request(path, 'GET', '/repos/bike4mind/bike4mind')).status).toBe(403);
    expect(seen).toEqual([]);
    expect(records[0]).toMatchObject({ reason: 'refused-host', attached: false, status: 403 });
  });

  it('sends nothing for a body over the cap', async () => {
    const { path, records } = await open();
    const response = await request(path, 'POST', '/graphql', { body: 'x'.repeat(1024 * 1024 + 1) });
    expect(response.status).toBe(413);
    expect(seen).toEqual([]);
    expect(records[0]).toMatchObject({ reason: 'too-large', attached: false });
  });

  it('sends a read without the login when the login cannot be read', async () => {
    const { path, records } = await open({ login: async () => null });
    expect((await request(path, 'GET', '/repos/bike4mind/bike4mind')).status).toBe(404);
    expect(seen[0]?.headers.authorization).toBeUndefined();
    expect(records[0]).toMatchObject({ reason: 'read', attached: false, status: 404 });
  });

  it('never attaches without the read grant', async () => {
    const { path, records } = await open({ grant: 'none' });
    await request(path, 'GET', '/repos/bike4mind/bike4mind');
    expect(seen[0]?.headers.authorization).toBeUndefined();
    expect(records[0]).toMatchObject({ reason: 'no-grant', attached: false });
  });

  it('answers 502 when GitHub cannot be reached', async () => {
    const { path, records } = await open({
      send: options => http.request({ ...options, host: '127.0.0.1', port: 1 }),
    });
    expect((await request(path, 'GET', '/repos/bike4mind/bike4mind')).status).toBe(502);
    expect(records[0]).toMatchObject({ reason: 'read', status: 502 });
  });

  it('removes the socket when closed', async () => {
    const { path } = await open();
    await sockets.pop()?.close();
    await expect(stat(path)).rejects.toThrow();
  });
});
