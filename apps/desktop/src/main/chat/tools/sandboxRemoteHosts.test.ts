import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SandboxNetworkStore } from '../SandboxNetworkStore';
import { DEFAULT_ALLOWED_HOSTS, discoverRemoteHosts } from './sandboxHosts';
import { SandboxNetworkGateway, unlistedHosts, type SandboxNetworkAccess } from './sandboxNetwork';
import { startSandboxProxy } from './sandboxProxy';
import { shellApproval } from './shellTools';
import type { ToolContext } from './types';

vi.mock('./sandbox', async importOriginal => ({
  ...(await importOriginal<typeof import('./sandbox')>()),
  sandboxAvailable: () => true,
  protectedPlacesCreatable: () => false,
}));
vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: async () => process.env.PATH ?? '',
}));

const CORP = 'git.corp.example';
const ADDED = 'added.example.net';
/** Variables that would make the scan or git read a repository or config other than the fixture's. */
const AMBIENT_GIT = /^GIT_(CONFIG|DIR$|WORK_TREE$|INDEX_FILE$|COMMON_DIR$)/i;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    stdio: 'pipe',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });

describe.skipIf(process.platform === 'win32')('the remote hosts a proxied call may reach', () => {
  let root: string;
  let data: string;
  let project: string;
  let gateways: SandboxNetworkGateway[];
  let hiddenEnv: Record<string, string | undefined>;

  /** The app as one launch builds it; a second call is a restart. */
  function launchApp(): { store: SandboxNetworkStore; network: SandboxNetworkAccess } {
    const store = new SandboxNetworkStore(join(data, 'sandbox-network.json'), true);
    const gateway = new SandboxNetworkGateway(
      store,
      data,
      () => undefined,
      options => startSandboxProxy({ ...options, resolveHost: async () => ['93.184.216.34'] }),
      undefined,
      { get: async () => null }
    );
    gateways.push(gateway);
    return { store, network: gateway };
  }

  const startTurn = async (network: SandboxNetworkAccess, folder = project) => network.fixRemoteHosts?.(folder);
  const hosts = async (network: SandboxNetworkAccess, folder = project) =>
    ((await network.allowedHosts?.(folder)) ?? []).map(entry => entry.host);

  beforeEach(() => {
    hiddenEnv = {};
    for (const name of Object.keys(process.env).filter(key => AMBIENT_GIT.test(key))) {
      hiddenEnv[name] = process.env[name];
      delete process.env[name];
    }
    gateways = [];
    root = realpathSync(mkdtempSync(join(tmpdir(), 'b4m-remote-hosts-')));
    data = join(root, 'data');
    project = join(root, 'app');
    mkdirSync(data);
    mkdirSync(project);
    git(project, 'init', '-q');
    git(project, 'remote', 'add', 'origin', 'https://github.com/o/r.git');
    git(project, 'remote', 'add', 'corp', `https://${CORP}/o/r.git`);
  });

  afterEach(async () => {
    for (const gateway of gateways) await gateway.close();
    rmSync(root, { recursive: true, force: true });
    Object.assign(process.env, hiddenEnv);
  });

  it.each<[string, () => void]>([
    ['git remote add', () => void git(project, 'remote', 'add', 'extra', `https://${ADDED}/o/x.git`)],
    ['git remote set-url', () => void git(project, 'remote', 'set-url', 'origin', `https://${ADDED}/o/x.git`)],
    [
      'a file edit of the config',
      () => appendFileSync(join(project, '.git/config'), `[remote "extra"]\n\turl = https://${ADDED}/o/x.git\n`),
    ],
    [
      'an included config file',
      () => {
        writeFileSync(join(project, 'extra.cfg'), `[remote "extra"]\n\turl = https://${ADDED}/o/x.git\n`);
        appendFileSync(join(project, '.git/config'), '[include]\n\tpath = ../extra.cfg\n');
      },
    ],
  ])('stay those of the first turn after %s', async (_how, change) => {
    const { network } = launchApp();
    await startTurn(network);
    expect(await hosts(network)).toContain(CORP);
    change();
    expect(await hosts(network)).not.toContain(ADDED);
    await startTurn(network);
    expect(await hosts(network)).not.toContain(ADDED);
    expect(await hosts(network)).toEqual(expect.arrayContaining([CORP, 'github.com']));
  });

  it('stay the same after a restart', async () => {
    await startTurn(launchApp().network);
    git(project, 'remote', 'add', 'extra', `https://${ADDED}/o/x.git`);
    const { network } = launchApp();
    await startTurn(network);
    expect(await hosts(network)).toContain(CORP);
    expect(await hosts(network)).not.toContain(ADDED);
  });

  it('are shared by a worktree or subfolder of the repository opened later as a project of its own', async () => {
    const { network } = launchApp();
    await startTurn(network);
    git(project, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'x');
    const worktree = join(root, 'worktree');
    git(project, 'worktree', 'add', '-q', worktree);
    const subfolder = join(project, 'packages');
    mkdirSync(subfolder);
    git(project, 'remote', 'add', 'extra', `https://${ADDED}/o/x.git`);
    for (const folder of [worktree, subfolder]) {
      await startTurn(network, folder);
      expect(await hosts(network, folder), folder).toContain(CORP);
      expect(await hosts(network, folder), folder).not.toContain(ADDED);
    }
  });

  it('do not change when the project folder is pointed at another repository', async () => {
    const { network } = launchApp();
    await startTurn(network);
    rmSync(join(project, '.git'), { recursive: true });
    git(project, 'init', '-q');
    git(project, 'remote', 'add', 'extra', `https://${ADDED}/o/x.git`);
    await startTurn(network);
    expect(await hosts(network)).not.toContain(ADDED);
  });

  it('are none before a turn has recorded them', async () => {
    expect(await hosts(launchApp().network)).not.toContain(CORP);
  });

  it('send a host added later through the refusal the allow action reads, and allowing it works', async () => {
    const { store, network } = launchApp();
    await startTurn(network);
    git(project, 'remote', 'add', 'extra', `https://${ADDED}/o/x.git`);
    const call = await network.open({ sessionId: 's1', callId: 'c1', project });
    const proxy = new globalThis.URL(call?.launch.env.HTTPS_PROXY ?? '');
    const auth = Buffer.from(`${decodeURIComponent(proxy.username)}:${proxy.password}`).toString('base64');
    const status = await new Promise<number>((resolve, reject) => {
      const request = http.request({
        host: proxy.hostname,
        port: Number(proxy.port),
        method: 'CONNECT',
        path: `${ADDED}:443`,
        headers: { 'Proxy-Authorization': `Basic ${auth}` },
      });
      const settle = (response: http.IncomingMessage) => {
        response.destroy();
        resolve(response.statusCode ?? 0);
      };
      request.on('connect', settle);
      request.on('response', settle);
      request.on('error', reject);
      request.end();
    });
    expect(status).toBe(403);
    expect(unlistedHosts(call?.finish() ?? [])).toEqual([ADDED]);

    await store.add('project', ADDED, project);
    expect(await hosts(network)).toContain(ADDED);
  });

  describe('approval', () => {
    let calls = 0;
    const approve = (command: string, sandboxNetwork: SandboxNetworkAccess) => {
      const context: ToolContext = {
        roots: [project],
        workingDirectory: project,
        projectDirectory: project,
        signal: new AbortController().signal,
        sessionId: 's1',
        callId: `remote-hosts-${++calls}`,
        shellSandbox: true,
        sandboxNetwork,
      };
      return shellApproval('bash_execute', { command }, context);
    };
    /** The same access with the allowlist read from the live config on each call. */
    const live = (network: SandboxNetworkAccess): SandboxNetworkAccess => ({
      enabled: () => network.enabled(),
      open: async () => null,
      allowedHosts: async folder => [
        ...DEFAULT_ALLOWED_HOSTS,
        ...(await discoverRemoteHosts(folder)).map(host => ({ host })),
      ],
    });

    const ORDINARY = [
      'git fetch',
      'git fetch origin',
      'git fetch corp',
      'git pull --ff-only origin main',
      'git push origin HEAD',
      'git remote add fork https://github.com/me/r.git',
      `git remote add mirror https://${CORP}/o/mirror.git`,
    ];

    it.each(ORDINARY)('is exactly what live remotes gave: %s', async command => {
      const { network } = launchApp();
      await startTurn(network);
      expect(await approve(command, network)).toEqual(await approve(command, live(network)));
    });

    it.each(['git fetch late', 'git pull late main', 'git push late HEAD'])(
      'asks nothing new for a remote on an unlisted host, only routes it differently: %s',
      async command => {
        const { network } = launchApp();
        await startTurn(network);
        git(project, 'remote', 'add', 'late', `https://${ADDED}/o/x.git`);
        const now = await approve(command, network);
        const before = await approve(command, live(network));
        // The route fields decide where a call runs and what is logged, never whether it asks.
        const decision = ({ sandboxRoute: _r, proxyDeferred: _d, networkProxyable: _p, ...rest }: typeof now) => rest;
        expect(decision(now)).toEqual(decision(before));
        expect(now.sandboxRoute).toBe('network');
      }
    );

    it('keeps a remote added on an allowed host on the proxy route', async () => {
      const { network } = launchApp();
      await startTurn(network);
      git(project, 'remote', 'add', 'mirror', `https://${CORP}/o/mirror.git`);
      expect((await approve('git fetch mirror', network)).sandboxRoute).toBe('proxy');
    });
  });
});
