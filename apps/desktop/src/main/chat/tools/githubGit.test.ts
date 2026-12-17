import http, { type IncomingHttpHeaders } from 'node:http';
import type https from 'node:https';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { openGitHubGitServer, type GitHubGitServer, type GitHubGitServerOptions } from './githubGit';
import type { GitHubRequestRecord } from './githubSocket';

/** Shaped like a token; never a real one. */
const LOGIN = `gho_${'L'.repeat(36)}`;
const BASIC = `Basic ${Buffer.from(`x-access-token:${LOGIN}`).toString('base64')}`;
const SECRET = 'call-secret';
const ADVERTISE = '/Bike4Mind/bike4mind.git/info/refs?service=git-upload-pack';
/** Larger than any buffer the server could hold, to show the answer is streamed. */
const PACK_BYTES = 8 * 1024 * 1024;

type Seen = { method: string; url: string; headers: IncomingHttpHeaders; bytes: number };

let upstream: http.Server;
let upstreamPort: number;
let seen: Seen[];
let servers: GitHubGitServer[] = [];

beforeAll(async () => {
  upstream = http.createServer((request, response) => {
    let bytes = 0;
    request.on('data', (chunk: Buffer) => (bytes += chunk.length));
    request.on('end', () => {
      seen.push({ method: request.method ?? '', url: request.url ?? '', headers: request.headers, bytes });
      // Never answers.
      if (request.url?.startsWith('/Hang/')) return;
      // A renamed repository.
      if (request.url?.startsWith('/Moved/')) {
        return response.writeHead(301, { location: 'https://github.com/elsewhere/repo.git/info/refs' }).end();
      }
      // Answers like github.com for a private repository: found only with the login.
      if (request.headers.authorization !== BASIC) return response.writeHead(404).end('Not Found');
      response.writeHead(200, { 'content-type': 'application/x-git-upload-pack-result', connection: 'close' });
      response.end(Buffer.alloc(PACK_BYTES, 1));
    });
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', () => resolve()));
  upstreamPort = (upstream.address() as { port: number }).port;
});

afterAll(async () => {
  await new Promise<void>(resolve => upstream.close(() => resolve()));
});

afterEach(async () => {
  await Promise.all(servers.map(server => server.close()));
  servers = [];
});

/** Sends what the server would send to github.com to the local stand-in instead, and checks it asked for TLS. */
const send = (options: https.RequestOptions): http.ClientRequest => {
  expect(options).toMatchObject({ host: 'github.com', port: 443, servername: 'github.com' });
  return http.request({ ...options, host: '127.0.0.1', port: upstreamPort });
};

async function open(
  overrides: Partial<GitHubGitServerOptions> = {}
): Promise<{ port: number; records: GitHubRequestRecord[]; server: GitHubGitServer }> {
  seen = [];
  const records: GitHubRequestRecord[] = [];
  const server = await openGitHubGitServer({
    secret: SECRET,
    scope: new Set(['bike4mind/bike4mind']),
    login: async () => LOGIN,
    allowed: true,
    onRequest: record => records.push(record),
    send,
    ...overrides,
  });
  servers.push(server);
  return { port: server.port, records, server };
}

function request(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string
): Promise<{ status: number; bytes: number; headers: IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const sent = http.request({ host: '127.0.0.1', port, method, path, headers }, response => {
      let bytes = 0;
      response.on('data', (chunk: Buffer) => (bytes += chunk.length));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, bytes, headers: response.headers }));
    });
    sent.on('error', reject);
    sent.end(body);
  });
}

/** Sends a body in chunks with no content-length, as git does for an upload-pack request over `http.postBuffer`. */
function streamed(port: number, path: string, bytes: number): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const sent = http.request({ host: '127.0.0.1', port, method: 'POST', path });
    sent.on('response', response => {
      response.resume();
      response.on('end', () => resolve({ status: response.statusCode ?? 0 }));
    });
    sent.on('error', reject);
    const chunk = Buffer.alloc(4 * 1024 * 1024, 1);
    let written = 0;
    const pump = (): void => {
      while (written < bytes) {
        written += chunk.length;
        if (!sent.write(chunk)) return void sent.once('drain', pump);
      }
      sent.end();
    };
    pump();
  });
}

describe.skipIf(process.platform === 'win32')('openGitHubGitServer', () => {
  it('attaches the login to an in-scope fetch and streams the pack back', async () => {
    const { port, records } = await open();
    const advertised = await request(port, 'GET', `/${SECRET}${ADVERTISE}`, { 'git-protocol': 'version=2' });
    const pack = await request(
      port,
      'POST',
      `/${SECRET}/Bike4Mind/bike4mind.git/git-upload-pack`,
      { 'content-type': 'application/x-git-upload-pack-request', cookie: 'x', authorization: 'token mine' },
      '0011command=fetch0000'
    );

    expect(advertised.status).toBe(200);
    expect(pack).toMatchObject({ status: 200, bytes: PACK_BYTES });
    expect(pack.headers.connection).not.toBe('close');
    expect(seen.map(({ method, url }) => [method, url])).toEqual([
      ['GET', ADVERTISE],
      ['POST', '/Bike4Mind/bike4mind.git/git-upload-pack'],
    ]);
    expect(seen[0]?.headers).toMatchObject({ host: 'github.com', 'git-protocol': 'version=2', authorization: BASIC });
    // The client's own credentials and cookies are never passed on.
    expect(seen[1]?.headers.authorization).toBe(BASIC);
    expect(seen[1]?.headers.cookie).toBeUndefined();
    expect(seen[1]?.bytes).toBe('0011command=fetch0000'.length);
    expect(records).toEqual([
      {
        host: 'github.com',
        method: 'GET',
        shape: '/{owner}/{repo}/info/refs',
        reason: 'read',
        attached: true,
        status: 200,
      },
      {
        host: 'github.com',
        method: 'POST',
        shape: '/{owner}/{repo}/git-upload-pack',
        reason: 'read',
        attached: true,
        status: 200,
      },
    ]);
  });

  it.each([
    ['a repository outside the scope', 'GET', '/other/repo.git/info/refs?service=git-upload-pack', 'out-of-scope'],
    ['a push', 'POST', '/Bike4Mind/bike4mind.git/git-receive-pack', 'endpoint'],
    ['LFS', 'POST', '/Bike4Mind/bike4mind.git/info/lfs/objects/batch', 'endpoint'],
  ])('sends %s without the login', async (_label, method, path, reason) => {
    const { port, records } = await open();
    const answer = await request(port, method, `/${SECRET}${path}`);

    expect(answer.status).toBe(404);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.headers.authorization).toBeUndefined();
    expect(records).toEqual([expect.objectContaining({ reason, attached: false, status: 404 })]);
  });

  it.each([
    ['no secret', ADVERTISE],
    ['a wrong secret', `/call-secreX${ADVERTISE}`],
    ['the secret not as a whole segment', `/${SECRET}x${ADVERTISE}`],
    ['an absolute target', `http://github.com/${SECRET}${ADVERTISE}`],
  ])('refuses a request with %s and sends nothing', async (_label, path) => {
    const { port, records } = await open();
    const answer = await request(port, 'GET', path);

    expect(answer.status).toBe(403);
    expect(seen).toEqual([]);
    expect(records).toEqual([]);
  });

  it('sends nothing when the allowlist does not have github.com', async () => {
    const { port, records } = await open({ allowed: false });

    expect((await request(port, 'GET', `/${SECRET}${ADVERTISE}`)).status).toBe(403);
    expect(seen).toEqual([]);
    expect(records).toEqual([expect.objectContaining({ reason: 'refused-host', attached: false, status: 403 })]);
  });

  it('sends without the login when it cannot be read', async () => {
    const { port, records } = await open({ login: async () => null });

    expect((await request(port, 'GET', `/${SECRET}${ADVERTISE}`)).status).toBe(404);
    expect(seen[0]?.headers.authorization).toBeUndefined();
    expect(records).toEqual([expect.objectContaining({ reason: 'read', attached: false, status: 404 })]);
  });

  it('passes a redirect back to git without following it', async () => {
    const { port } = await open({ scope: new Set(['moved/repo']) });
    const answer = await request(port, 'GET', `/${SECRET}/Moved/repo.git/info/refs?service=git-upload-pack`);

    expect(answer.status).toBe(301);
    expect(answer.headers.location).toBe('https://github.com/elsewhere/repo.git/info/refs');
    expect(seen).toHaveLength(1);
  });

  it('cuts a request still waiting on github.com when the call ends', async () => {
    let sent: http.ClientRequest | undefined;
    const { port, server } = await open({ scope: new Set(['hang/repo']), send: options => (sent = send(options)) });
    http
      .get({ host: '127.0.0.1', port, path: `/${SECRET}/Hang/repo.git/info/refs?service=git-upload-pack` })
      .on('error', () => undefined);
    await vi.waitFor(() => expect(seen).toHaveLength(1));

    await server.close();
    expect(sent?.destroyed).toBe(true);
  });

  it('answers 502 when github.com cannot be reached', async () => {
    const { port, records } = await open({ send: options => http.request({ ...options, host: '127.0.0.1', port: 9 }) });

    expect((await request(port, 'GET', `/${SECRET}${ADVERTISE}`)).status).toBe(502);
    expect(records).toEqual([expect.objectContaining({ reason: 'read', attached: false, status: 502 })]);
  });

  it('sends nothing when the call ends while the login is read', async () => {
    let release: ((login: string) => void) | undefined;
    const { port, records, server } = await open({ login: () => new Promise(resolve => (release = resolve)) });
    http.get({ host: '127.0.0.1', port, path: `/${SECRET}${ADVERTISE}` }).on('error', () => undefined);
    await vi.waitFor(() => expect(release).toBeDefined());

    await server.close();
    release?.(LOGIN);
    await vi.waitFor(() => expect(records).toEqual([expect.objectContaining({ reason: 'read', status: 503 })]));
    expect(seen).toEqual([]);
  });

  it('refuses a body over the cap before sending it', async () => {
    const { port, records } = await open();
    const answer = await request(port, 'POST', `/${SECRET}/Bike4Mind/bike4mind.git/git-upload-pack`, {
      'content-length': String(65 * 1024 * 1024),
    });

    expect(answer.status).toBe(413);
    expect(seen).toEqual([]);
    expect(records).toEqual([expect.objectContaining({ reason: 'too-large', attached: false, status: 413 })]);
  });

  it('cuts a body with no content-length at the cap, and records that the login had gone', async () => {
    const { port, records } = await open();
    const answer = await streamed(port, `/${SECRET}/Bike4Mind/bike4mind.git/git-upload-pack`, 65 * 1024 * 1024);

    // The cap can only trip once the body is streaming, by which point github.com has the request and the login.
    expect(answer.status).toBe(413);
    expect(records).toEqual([expect.objectContaining({ reason: 'too-large', attached: true, status: 413 })]);
  });
});
