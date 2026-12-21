import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commandEnv } from './commandLaunch';
import {
  networkHosts,
  unlistedHosts,
  proxiedRunFallback,
  proxyLaunch,
  redactLaunchSecrets,
  SANDBOX_NETWORK_ENV,
  SandboxNetworkGateway,
  type ProxiedRunEvidence,
} from './sandboxNetwork';
import {
  startSandboxProxy,
  type AllowedHost,
  type SandboxNetworkLogEntry,
  type SandboxProxy,
  type SandboxProxyOptions,
} from './sandboxProxy';

vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: async () => process.env.PATH ?? '',
}));

const URL = 'http://call-abc:x@127.0.0.1:4100';
/** Shaped like a gh token; never a real one. */
const FAKE_TOKEN = `gho_${'T'.repeat(36)}`;
const GITHUB = { token: FAKE_TOKEN, gh: '/opt/homebrew/bin/gh' };
const PROXY_HELPER_RESET = ['credential.http://127.0.0.1:4100.helper', ''];

describe('proxyLaunch', () => {
  it('sets every proxy variable in both cases, loopback in NO_PROXY, npm config and the network marker', () => {
    const { env, gitConfig } = proxyLaunch(URL);
    for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY']) {
      expect(env[name]).toBe(URL);
      expect(env[name.toLowerCase()]).toBe(URL);
    }
    expect(env.NO_PROXY).toBe('localhost,127.0.0.1,::1');
    expect(env.no_proxy).toBe('localhost,127.0.0.1,::1');
    expect(env.npm_config_proxy).toBe(URL);
    expect(env.npm_config_https_proxy).toBe(URL);
    expect(env[SANDBOX_NETWORK_ENV]).toBe('1');
    expect(gitConfig).toEqual([['http.proxy', URL], PROXY_HELPER_RESET]);
    expect(env.GH_TOKEN).toBeUndefined();
  });

  it('adds the GitHub login and the ssh rewrite only when given one, all in command scope', () => {
    const { env, gitConfig } = proxyLaunch(URL, GITHUB);
    expect(env.GH_TOKEN).toBe(FAKE_TOKEN);
    expect(gitConfig).toEqual([
      ['http.proxy', URL],
      PROXY_HELPER_RESET,
      ['credential.https://github.com.helper', ''],
      ['credential.https://github.com.helper', '!/opt/homebrew/bin/gh auth git-credential'],
      ['url.https://github.com/.insteadOf', 'git@github.com:'],
      ['url.https://github.com/.insteadOf', 'ssh://git@github.com/'],
    ]);
    // The token reaches git through gh and GH_TOKEN, never as a config value.
    expect(JSON.stringify(gitConfig)).not.toContain(FAKE_TOKEN);
  });

  it('redacts the token a launch carried, and leaves other text alone', () => {
    const launch = proxyLaunch(URL, GITHUB);
    expect(redactLaunchSecrets(`a ${FAKE_TOKEN} b ${FAKE_TOKEN}`, launch)).toBe(
      'a [GH_TOKEN redacted] b [GH_TOKEN redacted]'
    );
    expect(redactLaunchSecrets(`a ${FAKE_TOKEN}`, proxyLaunch(URL))).toBe(`a ${FAKE_TOKEN}`);
    const base64 = (value: string) => Buffer.from(value).toString('base64');
    expect(
      redactLaunchSecrets(
        `Authorization: Basic ${base64(`x-access-token:${FAKE_TOKEN}`)} ${base64(FAKE_TOKEN)}`,
        launch
      )
    ).toBe('Authorization: Basic [GH_TOKEN redacted] [GH_TOKEN redacted]');
  });

  it('reaches the child through commandEnv, appending git config after the user own entries', async () => {
    const saved = { ...process.env };
    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = 'user.name';
    process.env.GIT_CONFIG_VALUE_0 = 'someone';
    try {
      const { env, gitConfig } = proxyLaunch(URL);
      const child = await commandEnv({
        executable: '/bin/bash',
        args: [],
        sandboxed: true,
        env,
        gitConfig,
        cleanup: async () => undefined,
      });
      expect(child.HTTPS_PROXY).toBe(URL);
      expect(child.GIT_CONFIG_KEY_0).toBe('user.name');
      expect(child.GIT_CONFIG_KEY_1).toBe('http.proxy');
      expect(child.GIT_CONFIG_VALUE_1).toBe(URL);
      expect(child.GIT_CONFIG_KEY_2).toBe('credential.http://127.0.0.1:4100.helper');
      expect(child.GIT_CONFIG_KEY_3).toBe('safe.bareRepository');
      expect(child.GIT_CONFIG_COUNT).toBe('4');
    } finally {
      process.env = saved;
    }
  });

  it('adds nothing to a launch that is not on the proxy route', async () => {
    const child = await commandEnv({
      executable: '/bin/bash',
      args: [],
      sandboxed: true,
      cleanup: async () => undefined,
    });
    expect(child[SANDBOX_NETWORK_ENV]).toBeUndefined();
    // Compare against what the process already had: scanning for 'call-' would trip on any inherited value
    // (a branch name in GITHUB_HEAD_REF, a checkout path in PWD).
    const { env: proxyEnv } = proxyLaunch(URL, GITHUB);
    for (const name of Object.keys(proxyEnv)) {
      expect(child[name]).toBe(process.env[name]);
    }
    expect(Object.values(child).some(value => value?.includes(URL))).toBe(false);
  });
});

describe('networkHosts', () => {
  it('lists each host once, allowed when any connection to it was', () => {
    expect(
      networkHosts([
        { host: 'a.example', decision: 'refused-port' },
        { host: 'a.example', decision: 'allowed' },
        { host: 'b.example', decision: 'refused-host' },
        { host: 'b.example', decision: 'failed' },
      ])
    ).toEqual([
      { host: 'a.example', allowed: true },
      { host: 'b.example', allowed: false },
    ]);
  });
});

describe('unlistedHosts', () => {
  const row = (
    host: string,
    decision: SandboxNetworkLogEntry['decision'],
    port = 443,
    kind: 'connect' | 'http' = 'connect'
  ) => ({
    host,
    decision,
    port,
    kind,
  });

  it('lists each host refused on an HTTPS tunnel for not being on the list, and no other refusal or failure', () => {
    expect(
      unlistedHosts([
        row('a.example', 'refused-port'),
        row('b.example', 'refused-host'),
        row('b.example', 'refused-host'),
        row('c.example', 'refused-address'),
        row('d.example', 'refused-limit'),
        row('github.com', 'failed'),
        row('api.github.com', 'allowed'),
      ])
    ).toEqual(['b.example']);
  });

  it('leaves out a plain-HTTP or other-port refusal, which a list entry would still refuse', () => {
    expect(
      unlistedHosts([
        row('plain.example', 'refused-host', 80, 'http'),
        row('alt.example', 'refused-host', 8443),
        row('https-proxied.example', 'refused-host', 443, 'http'),
        row('tls.example', 'refused-host', 443),
      ])
    ).toEqual(['tls.example']);
  });
});

describe('proxiedRunFallback', () => {
  const allowed = [{ host: 'api.github.com', decision: 'allowed' as const }];
  const evidence = (overrides: Partial<ProxiedRunEvidence['outcome']>, rest: Partial<ProxiedRunEvidence> = {}) => ({
    outcome: { exitCode: 1, timedOut: false, watchStopped: false, stdout: '', stderr: '', ...overrides },
    connections: allowed,
    denials: [],
    ...rest,
  });

  it('keeps a success, and a watch the run stopped', () => {
    expect(proxiedRunFallback(evidence({ exitCode: 0 }, { connections: [] }))).toBeNull();
    expect(proxiedRunFallback(evidence({ exitCode: null, watchStopped: true }, { connections: [] }))).toBeNull();
  });

  it('falls back after a failed request sent without the login, and not after a 304 or an attached failure', () => {
    const request = (attached: boolean, status: number) => ({
      host: 'api.github.com',
      method: 'GET',
      shape: '/repos/{owner}/{repo}',
      reason: attached ? ('read' as const) : ('out-of-scope' as const),
      attached,
      status,
    });
    expect(proxiedRunFallback(evidence({ exitCode: 0 }, { github: [request(false, 404)] }))).toBe('login-withheld');
    expect(proxiedRunFallback(evidence({ exitCode: 0 }, { github: [request(false, 304)] }))).toBeNull();
    expect(proxiedRunFallback(evidence({ exitCode: 0 }, { github: [request(true, 404)] }))).toBeNull();
  });

  it('keeps a failure where every connection was allowed and nothing points at the route', () => {
    expect(proxiedRunFallback(evidence({ stderr: 'GraphQL: Could not find pull request 12' }))).toBeNull();
  });

  it('keeps a timeout, whatever it reached, so the wait is never doubled', () => {
    expect(proxiedRunFallback(evidence({ timedOut: true, exitCode: null }))).toBeNull();
    expect(proxiedRunFallback(evidence({ timedOut: true, exitCode: null }, { connections: [] }))).toBeNull();
    expect(
      proxiedRunFallback(evidence({ timedOut: true }, { connections: [{ host: 'x', decision: 'refused-host' }] }))
    ).toBeNull();
  });

  it('falls back for an install that exits 0 when any host was refused or a write that matters was denied', () => {
    const refused = { host: 'nodejs.org', decision: 'refused-host' as const };
    const install = { install: true };
    expect(proxiedRunFallback(evidence({ exitCode: 0 }, { ...install, connections: [...allowed, refused] }))).toBe(
      'refused'
    );
    const denied = [{ operation: 'file-write-create', target: '/Users/u/Library/Caches/ms-playwright/x' }];
    expect(proxiedRunFallback(evidence({ exitCode: 0 }, { ...install, denials: denied }))).toBe('sandbox-denied');
    const harmless = [{ operation: 'file-write-create', target: `${homedir()}/.local/state/pnpm/x` }];
    expect(proxiedRunFallback(evidence({ exitCode: 0 }, { ...install, denials: harmless }))).toBeNull();
    expect(proxiedRunFallback(evidence({ exitCode: 0 }, { ...install, denials: null }))).toBeNull();
    // pnpm copies when the sandbox refuses its hard links from the store, and the install is whole.
    const link = [{ operation: 'forbidden-link-priv<network*>', target: '/Users/u/Library/pnpm/store/v10/f /p/x' }];
    expect(proxiedRunFallback(evidence({ exitCode: 0 }, { ...install, denials: link }))).toBeNull();
    expect(proxiedRunFallback(evidence({ exitCode: 0 }, install))).toBeNull();
    // A timeout is still kept, so the wait is never doubled.
    expect(proxiedRunFallback(evidence({ timedOut: true }, { ...install, connections: [refused] }))).toBeNull();
  });

  it('falls back for a success only when the proxy refused everything it tried', () => {
    const refused = { host: 'x.example', decision: 'refused-host' as const };
    expect(proxiedRunFallback(evidence({ exitCode: 0 }, { connections: [refused] }))).toBe('refused');
    expect(proxiedRunFallback(evidence({ exitCode: 0 }, { connections: [...allowed, refused] }))).toBeNull();
  });

  it.each([
    ['a refused host', evidence({}, { connections: [{ host: 'x.example', decision: 'refused-host' }] }), 'refused'],
    ['a refused port', evidence({}, { connections: [{ host: 'x.example', decision: 'refused-port' }] }), 'refused'],
    [
      'a refused address',
      evidence({}, { connections: [{ host: 'x.example', decision: 'refused-address' }] }),
      'refused',
    ],
    [
      'an upstream that would not connect',
      evidence({}, { connections: [{ host: 'x.example', decision: 'failed' }] }),
      'refused',
    ],
    ['the tunnel limit', evidence({}, { connections: [{ host: 'x.example', decision: 'refused-limit' }] }), 'refused'],
    [
      'a blocking sandbox denial',
      evidence({}, { denials: [{ operation: 'file-write-create', target: '/Users/u/Library/Caches/x' }] }),
      'sandbox-denied',
    ],
    [
      'unknown denials and output that reads like one',
      evidence({ stderr: 'Operation not permitted' }, { denials: null }),
      'sandbox-denied',
    ],
    [
      'no traffic through the proxy at all (proxy unreachable, or ignored)',
      evidence({}, { connections: [] }),
      'no-proxy-traffic',
    ],
    ['a 407 from the proxy', evidence({ stderr: 'Received HTTP code 407 from proxy after CONNECT' }), 'network-error'],
    ['a TLS error', evidence({ stderr: 'curl: (35) LibreSSL SSL_connect: SSL_ERROR_SYSCALL' }), 'network-error'],
    ['a reset connection', evidence({ stderr: 'Error: read ECONNRESET' }), 'network-error'],
    ['an unresolved host', evidence({ stderr: 'curl: (6) Could not resolve host: x' }), 'network-error'],
    [
      'a git https credential the keychain held',
      evidence({ stderr: "fatal: could not read Username for 'https://github.com'" }),
      'network-error',
    ],
    ['gh with no login inside', evidence({ stderr: 'please run:  gh auth login' }), 'network-error'],
    ['an unauthenticated rate limit', evidence({ stderr: 'HTTP 403: API rate limit exceeded' }), 'network-error'],
  ])('falls back for %s', (_label, input, reason) => {
    expect(proxiedRunFallback(input as ProxiedRunEvidence)).toBe(reason);
  });

  it('does not count harmless cache-write denials', () => {
    const home = process.env.HOME ?? '';
    expect(
      proxiedRunFallback(
        evidence(
          { stderr: 'tests failed' },
          { denials: [{ operation: 'file-write-create', target: `${home}/.cache/turbo/x` }] }
        )
      )
    ).toBeNull();
  });
});

describe('SandboxNetworkGateway', () => {
  let dataDirectory: string;
  let target: http.Server;
  let targetPort: number;
  let gateway: SandboxNetworkGateway | null = null;
  const warn = vi.fn();
  const allowlist: AllowedHost[] = [{ host: 'allowed.test', allowPlainHttp: true }];
  const source = { enabled: async () => true, effectiveAllowlist: vi.fn(async () => allowlist) };

  /** A real proxy whose allowed names resolve to a public address and are dialled at the local test server. */
  const start = (options: SandboxProxyOptions) =>
    startSandboxProxy({
      ...options,
      resolveHost: async () => ['93.184.216.34'],
      redirectDial: () => ({ address: '127.0.0.1', port: targetPort }),
    });

  beforeEach(async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'b4m-sandbox-network-'));
    target = http.createServer((_request, response) => response.end('hello from upstream\n'));
    await new Promise<void>(resolve => target.listen(0, '127.0.0.1', () => resolve()));
    targetPort = (target.address() as { port: number }).port;
    warn.mockReset();
    source.effectiveAllowlist.mockClear();
  });
  afterEach(async () => {
    await gateway?.close();
    gateway = null;
    await new Promise<void>(resolve => target.close(() => resolve()));
    await rm(dataDirectory, { recursive: true, force: true });
  });

  /** One plain-HTTP request through `proxyUrl`, or with no credential when `credential` is false. */
  function viaProxy(proxyUrl: string, url: string, credential = true): Promise<{ status: number; body: string }> {
    const proxy = new globalThis.URL(proxyUrl);
    const auth = Buffer.from(`${decodeURIComponent(proxy.username)}:${proxy.password}`).toString('base64');
    return new Promise((resolve, reject) => {
      const request = http.request({
        host: proxy.hostname,
        port: Number(proxy.port),
        method: 'GET',
        path: url,
        headers: credential ? { 'Proxy-Authorization': `Basic ${auth}` } : {},
      });
      request.on('response', response => {
        let body = '';
        response.on('data', (chunk: Buffer) => (body += chunk.toString()));
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
      });
      request.on('error', reject);
      request.end();
    });
  }

  it('starts one proxy on first use, snapshots the project allowlist per call, and reports each connection', async () => {
    const startSpy = vi.fn(start);
    gateway = new SandboxNetworkGateway(source, dataDirectory, warn, startSpy);

    const call = await gateway.open({ sessionId: 's1', callId: 'c1', project: '/work/repo' });
    const other = await gateway.open({ sessionId: 's1', callId: 'c2' });
    expect(call).not.toBeNull();
    expect(other).not.toBeNull();
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(source.effectiveAllowlist).toHaveBeenCalledWith('/work/repo');

    const proxyUrl = call?.launch.env.HTTPS_PROXY ?? '';
    expect(await viaProxy(proxyUrl, 'http://allowed.test/')).toEqual({ status: 200, body: 'hello from upstream\n' });
    expect((await viaProxy(proxyUrl, 'http://refused.test/')).status).toBe(403);

    expect(networkHosts(call?.finish() ?? [])).toEqual([
      { host: 'allowed.test', allowed: true },
      { host: 'refused.test', allowed: false },
    ]);
    // The other call's credential is its own, and saw none of this.
    expect(other?.finish()).toEqual([]);
  });

  /** The status a CONNECT for `authority` gets through `proxyUrl`; the tunnel, if any, is closed at once. */
  function connectVia(proxyUrl: string, authority: string): Promise<number> {
    const proxy = new globalThis.URL(proxyUrl);
    const auth = Buffer.from(`${decodeURIComponent(proxy.username)}:${proxy.password}`).toString('base64');
    return new Promise((resolve, reject) => {
      const request = http.request({
        host: proxy.hostname,
        port: Number(proxy.port),
        method: 'CONNECT',
        path: authority,
        headers: { 'Proxy-Authorization': `Basic ${auth}` },
      });
      request.on('connect', (response, socket) => {
        socket.destroy();
        resolve(response.statusCode ?? 0);
      });
      request.on('response', response => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      request.on('error', reject);
      request.end();
    });
  }

  it('reports a host refused on an HTTPS tunnel as unlisted, and not one refused over plain HTTP', async () => {
    gateway = new SandboxNetworkGateway(source, dataDirectory, warn, start);
    const call = await gateway.open({ sessionId: 's1', callId: 'c1', project: '/work/repo' });
    const proxyUrl = call?.launch.env.HTTPS_PROXY ?? '';

    expect(await connectVia(proxyUrl, 'tunnel-refused.test:443')).toBe(403);
    expect((await viaProxy(proxyUrl, 'http://plain-refused.test/')).status).toBe(403);

    expect(unlistedHosts(call?.finish() ?? [])).toEqual(['tunnel-refused.test']);
  });

  it('answers 407 to a request without the per-call credential, and to one after the call ended', async () => {
    gateway = new SandboxNetworkGateway(source, dataDirectory, warn, start);
    const call = await gateway.open({ sessionId: 's1', callId: 'c1' });
    const proxyUrl = call?.launch.env.HTTPS_PROXY ?? '';

    expect((await viaProxy(proxyUrl, 'http://allowed.test/', false)).status).toBe(407);
    call?.finish();
    expect((await viaProxy(proxyUrl, 'http://allowed.test/')).status).toBe(407);
  });

  it('opens nothing when the proxy cannot start, says why, and retries only after a while', async () => {
    let now = 1_000;
    const failing = vi.fn(async (): Promise<SandboxProxy> => {
      throw new Error('no port');
    });
    gateway = new SandboxNetworkGateway(source, dataDirectory, warn, failing, () => now);

    expect(await gateway.open({ callId: 'c1' })).toBeNull();
    expect(await gateway.open({ callId: 'c2' })).toBeNull();
    expect(failing).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('run outside the sandbox'));

    now += 60_000;
    expect(await gateway.open({ callId: 'c3' })).toBeNull();
    expect(failing).toHaveBeenCalledTimes(2);
  });

  it('opens nothing when the allowlist cannot be read', async () => {
    gateway = new SandboxNetworkGateway(
      { enabled: async () => true, effectiveAllowlist: async () => Promise.reject(new Error('locked')) },
      dataDirectory,
      warn,
      start
    );
    expect(await gateway.open({ callId: 'c1' })).toBeNull();
  });

  it('reads the GitHub login only for a call opened with it, and opens nothing when there is none', async () => {
    const login = { get: vi.fn(async () => GITHUB as typeof GITHUB | null) };
    gateway = new SandboxNetworkGateway(source, dataDirectory, warn, start, Date.now, login);

    const plain = await gateway.open({ sessionId: 's', callId: 'plain' });
    expect(login.get).not.toHaveBeenCalled();
    expect(plain?.launch.env.GH_TOKEN).toBeUndefined();
    plain?.release();

    const github = await gateway.open({ sessionId: 's', callId: 'github' }, { github: true });
    expect(github?.launch.env.GH_TOKEN).toBe(FAKE_TOKEN);
    github?.release();
    expect(await gateway.githubCredentials([])).toBe(true);

    login.get.mockResolvedValue(null);
    expect(await gateway.githubCredentials([])).toBe(false);
    expect(await gateway.open({ sessionId: 's', callId: 'gone' }, { github: true })).toBeNull();
    expect(warn.mock.calls.flat().join('\n')).not.toContain(FAKE_TOKEN);
  });

  it('reads the preference as off when it cannot be read', async () => {
    gateway = new SandboxNetworkGateway(
      { enabled: async () => Promise.reject(new Error('locked')), effectiveAllowlist: async () => [] },
      dataDirectory,
      warn,
      start
    );
    expect(await gateway.enabled()).toBe(false);
  });
});
