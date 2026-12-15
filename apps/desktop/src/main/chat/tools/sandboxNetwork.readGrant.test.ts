import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import http from 'node:http';
import type https from 'node:https';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { GitHubCredentialSource } from './githubToken';
import { GITHUB_PLACEHOLDER_TOKEN, SandboxNetworkGateway } from './sandboxNetwork';
import { startSandboxProxy, type AllowedHost } from './sandboxProxy';

vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: async () => process.env.PATH ?? '',
}));

/** Shaped like a token; never a real one. */
const LOGIN = `gho_${'L'.repeat(36)}`;

let upstream: http.Server;
let upstreamPort: number;
let base: string;
let dataDirectory: string;
let gateway: SandboxNetworkGateway | null = null;
const warn = vi.fn();
const allowlist: AllowedHost[] = [{ host: 'api.github.com' }];
const source = { enabled: async () => true, effectiveAllowlist: async () => allowlist };
const credentials: GitHubCredentialSource = { get: async () => ({ token: LOGIN, gh: '/usr/local/bin/gh' }) };
let remotes: string[];

beforeAll(async () => {
  upstream = http.createServer((request, response) => {
    // Answers like the API for a private repository: found only with the login.
    const signedIn = request.headers.authorization === `token ${LOGIN}`;
    response.writeHead(signedIn ? 200 : 404).end(signedIn ? '{"ok":true}' : '{"message":"Not Found"}');
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', () => resolve()));
  upstreamPort = (upstream.address() as { port: number }).port;
  // Short and outside the test temp root: macOS caps socket paths at 104 bytes.
  base = await realpath(await mkdtemp('/tmp/b4m-gw-test-'));
  dataDirectory = await mkdtemp(join(base, 'data-'));
});

afterAll(async () => {
  await new Promise<void>(resolve => upstream.close(() => resolve()));
  await rm(base, { recursive: true, force: true });
});

afterEach(async () => {
  await gateway?.close();
  gateway = null;
});

function makeGateway(): SandboxNetworkGateway {
  remotes = ['Bike4Mind/bike4mind'];
  const send = (options: https.RequestOptions): http.ClientRequest =>
    http.request({ ...options, host: '127.0.0.1', port: upstreamPort });
  gateway = new SandboxNetworkGateway(
    source,
    dataDirectory,
    warn,
    startSandboxProxy,
    Date.now,
    credentials,
    null,
    async () => [...remotes],
    { send, base }
  );
  return gateway;
}

function viaSocket(path: string, target: string): Promise<number> {
  return new Promise((resolve, reject) => {
    http
      .request({ socketPath: path, path: target, headers: { host: 'api.github.com' } }, response => {
        response.resume();
        response.on('end', () => resolve(response.statusCode ?? 0));
      })
      .on('error', reject)
      .end();
  });
}

describe.skipIf(process.platform === 'win32')('SandboxNetworkGateway read grant', () => {
  it('fixes a chat scope once: a remote added later does not extend it', async () => {
    const network = makeGateway();
    network.fixChatScope('s1', '/work/repo');
    expect([...(await network.chatScope('s1'))]).toEqual(['bike4mind/bike4mind']);

    remotes = ['Bike4Mind/bike4mind', 'other/repo'];
    network.fixChatScope('s1', '/work/repo');
    expect([...(await network.chatScope('s1'))]).toEqual(['bike4mind/bike4mind']);
    expect([...(await network.chatScope('unknown'))]).toEqual([]);
  });

  it('keeps an empty scope for a chat dropped from the cache, never reading its remotes again', async () => {
    const network = makeGateway();
    network.fixChatScope('first', '/work/repo');
    for (let index = 0; index < 500; index++) network.fixChatScope(`chat-${index}`, '/work/repo');
    remotes = ['other/repo'];
    network.fixChatScope('first', '/work/repo');

    expect([...(await network.chatScope('first'))]).toEqual([]);
  });

  it('gives a read-grant call a socket and a placeholder login, and removes both when it ends', async () => {
    const network = makeGateway();
    network.fixChatScope('s1', '/work/repo');
    const call = await network.open({ sessionId: 's1', callId: 'c1' }, { grant: 'read', writable: ['/work/repo'] });
    if (!call) throw new Error('no call');

    expect(call.grant).toBe('read');
    const [socket] = call.launch.sockets ?? [];
    const configDirectory = call.launch.env.GH_CONFIG_DIR ?? '';
    expect(socket).toBeDefined();
    expect(call.launch.env.GH_TOKEN).toBe(GITHUB_PLACEHOLDER_TOKEN);
    expect(call.launch.env.GH_TELEMETRY).toBe('false');
    for (const name of ['BASH_ENV', 'GH_FORCE_TTY', 'GH_PAGER', 'PAGER', 'GH_BROWSER', 'BROWSER', 'GH_REPO']) {
      expect(call.launch.env[name]).toBe('');
    }
    expect(JSON.stringify(call.launch)).not.toContain(LOGIN);
    expect(await readFile(join(configDirectory, 'config.yml'), 'utf8')).toContain(`http_unix_socket: "${socket}"`);

    expect(await viaSocket(socket as string, '/repos/Bike4Mind/bike4mind/pulls/1')).toBe(200);
    expect(await viaSocket(socket as string, '/repos/other/repo/pulls/1')).toBe(404);
    expect(call.githubRequests()).toEqual([
      expect.objectContaining({ reason: 'read', attached: true, status: 200 }),
      expect.objectContaining({ reason: 'out-of-scope', attached: false, status: 404 }),
    ]);
    expect(call.finish()).toEqual([
      expect.objectContaining({ kind: 'socket', host: 'api.github.com', decision: 'allowed' }),
      expect.objectContaining({ kind: 'socket', host: 'api.github.com', decision: 'allowed' }),
    ]);

    await vi.waitFor(async () => {
      await expect(stat(socket as string)).rejects.toThrow();
      await expect(stat(configDirectory)).rejects.toThrow();
    });
  });

  it('opens no socket for a call without the read grant', async () => {
    const call = await makeGateway().open({ sessionId: 's1', callId: 'c1' });

    expect(call?.grant).toBe('none');
    expect(call?.launch.sockets).toBeUndefined();
    expect(call?.launch.env.GH_CONFIG_DIR).toBeUndefined();
    call?.release();
  });

  it('opens nothing for a read-grant call that could write the socket folder', async () => {
    const call = await makeGateway().open({ sessionId: 's1', callId: 'c1' }, { grant: 'read', writable: [base] });

    expect(call).toBeNull();
  });
});
