import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackgroundProcessRegistry } from './BackgroundProcessRegistry';
import { bashBackground } from './backgroundTools';
import { ForegroundCommandRegistry } from './ForegroundCommandRegistry';
import { launchCommand } from './commandLaunch';
import type { SandboxDenial } from './sandboxDenials';
import {
  proxyLaunch,
  type ProxiedCall,
  type SandboxNetworkAccess,
  type SandboxNetworkLaunch,
  type SandboxNetworkReport,
} from './sandboxNetwork';
import type { GitHubGrant } from './githubGrant';
import type { GitHubRequestRecord } from './githubSocket';
import type { SandboxNetworkLogEntry } from './sandboxProxy';
import * as sessionScripts from './sessionScripts';
import { forgetSessionWrites, recordSessionWrite, type SessionScriptRun } from './sessionScripts';
import { bashExecute, INSTALL_RAN_TWICE_NOTE, shellApproval } from './shellTools';
import type { ToolContext } from './types';

const PROXY_URL = 'http://call-test-credential:x@127.0.0.1:9';
/** Shaped like a gh token; never a real one. */
const FAKE_TOKEN = `gho_${'T'.repeat(36)}`;
const GITHUB = { token: FAKE_TOKEN, gh: '/usr/local/bin/gh' };
/** What a read-grant call launches with: the proxy plus gh pointed at its socket, never the login. */
const READ_LAUNCH: SandboxNetworkLaunch = {
  ...proxyLaunch(PROXY_URL),
  env: { ...proxyLaunch(PROXY_URL).env, GH_TOKEN: 'b4m-desktop-sandbox-placeholder', GH_CONFIG_DIR: '/sock/gh' },
  sockets: ['/sock/gh.sock'],
};

/**
 * What each launch runs instead of the approved command: `proxied` for the launch that carries the proxy
 * environment, `planned` for every other. Both are plain bash, so no test needs sandbox-exec or the network.
 */
const host = vi.hoisted(() => ({
  proxied: 'echo proxied-run',
  planned: 'echo planned-run',
  denials: null as SandboxDenial[] | null,
  /** What `installLaunch` gives an install run; null makes it fall back. */
  install: { folders: ['/caches/npm', '/caches/pnpm'], env: { npm_config_cache: '/caches/npm' } } as {
    folders: string[];
    env: Record<string, string>;
  } | null,
}));

vi.mock('./commandLaunch', async importOriginal => {
  const actual = await importOriginal<typeof import('./commandLaunch')>();
  return {
    ...actual,
    launchCommand: vi.fn(
      async (
        _command: string,
        _roots: readonly string[],
        _protectedPaths: readonly string[],
        _cwd: string,
        options: { sandboxed?: boolean; guarded?: boolean; network?: SandboxNetworkLaunch } = {}
      ) => ({
        executable: '/bin/bash',
        // Prints what the run can see of the proxy, so a test can tell which launch produced the result.
        args: [
          '-c',
          `${options.network ? host.proxied : host.planned}; status=$?; ` +
            'echo "net=${B4M_DESKTOP_SANDBOX_NETWORK:-none} cred=$(env | grep -c call-test-credential)' +
            " token=$(env | grep -c gho_TTTT) helper=$(env | grep -c 'auth git-credential')\"; exit $status",
        ],
        ...(options.sandboxed ? { sandboxed: true as const, denialTag: 'b4m-sandbox-run-test' } : {}),
        ...(options.network ? { env: options.network.env, gitConfig: options.network.gitConfig } : {}),
        cleanup: async () => undefined,
      })
    ),
  };
});
vi.mock('./sandbox', async importOriginal => ({
  ...(await importOriginal<typeof import('./sandbox')>()),
  sandboxAvailable: () => true,
  protectedPlacesCreatable: () => false,
}));
vi.mock('./sandboxDenials', async importOriginal => ({
  ...(await importOriginal<typeof import('./sandboxDenials')>()),
  watchDenials: vi.fn(async () => ({ finish: async () => host.denials, release: () => undefined })),
}));
// Desktop's real cache folders are never created by a test.
const installFlag = vi.hoisted(() => ({ inside: false }));
vi.mock('./sandboxInstalls', async importOriginal => ({
  ...(await importOriginal<typeof import('./sandboxInstalls')>()),
  installsRunInside: () => installFlag.inside,
  installLaunch: vi.fn(async () => host.install),
}));
vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: async () => process.env.PATH ?? '',
}));

type Network = SandboxNetworkAccess & {
  setEnabled: (value: boolean) => void;
  /** Whether a GitHub login can be read; `afterApproval` takes effect only after the first read. */
  setGithub: (value: boolean, afterApproval?: boolean) => void;
  githubAsked: ReturnType<typeof vi.fn>;
  forgotten: ReturnType<typeof vi.fn>;
  setAvailable: (value: boolean) => void;
  setConnections: (
    entries: (Pick<SandboxNetworkLogEntry, 'host' | 'decision'> &
      Partial<Pick<SandboxNetworkLogEntry, 'port' | 'kind'>>)[]
  ) => void;
  opened: ReturnType<typeof vi.fn>;
  released: ReturnType<typeof vi.fn>;
  setScope: (repositories: readonly string[]) => void;
  setRequests: (records: GitHubRequestRecord[]) => void;
};

function fakeNetwork(): Network {
  let enabled = true;
  let available = true;
  let connections: (Pick<SandboxNetworkLogEntry, 'host' | 'decision'> &
    Partial<Pick<SandboxNetworkLogEntry, 'port' | 'kind'>>)[] = [];
  let github = false;
  let scope: ReadonlySet<string> = new Set();
  let requests: GitHubRequestRecord[] = [];
  let githubLater: boolean | null = null;
  const released = vi.fn();
  const forgotten = vi.fn();
  const githubAsked = vi.fn(async () => {
    const now = github;
    if (githubLater !== null) [github, githubLater] = [githubLater, null];
    return now;
  });
  const opened = vi.fn(
    async (
      _identity: unknown,
      options: { github?: boolean; grant?: GitHubGrant } = {}
    ): Promise<ProxiedCall | null> => {
      if (!available || ((options.github || options.grant === 'read') && !github)) return null;
      const entries = () =>
        connections.map(entry => ({ port: 443, kind: 'connect', ...entry }) as SandboxNetworkLogEntry);
      return {
        launch: options.grant === 'read' ? READ_LAUNCH : proxyLaunch(PROXY_URL, options.github ? GITHUB : undefined),
        finish: () => {
          released();
          return entries();
        },
        release: released,
        grant: options.grant ?? 'none',
        githubRequests: () => requests.map(request => ({ ...request })),
      };
    }
  );
  return {
    enabled: async () => enabled,
    githubCredentials: githubAsked,
    githubAsked,
    forgetGithubLogin: forgotten,
    forgotten,
    chatScope: async () => scope,
    setScope: value => {
      scope = new Set(value);
    },
    setRequests: value => {
      requests = value;
    },
    open: opened,
    opened,
    released,
    setEnabled: value => {
      enabled = value;
    },
    setGithub: (value, afterApproval = false) => {
      if (afterApproval) githubLater = value;
      else github = value;
    },
    setAvailable: value => {
      available = value;
    },
    setConnections: entries => {
      connections = entries;
    },
  };
}

let root: string;
let network: Network;
let reports: SandboxNetworkReport[];
let callCount = 0;

function contextFor(overrides: Partial<ToolContext> = {}): ToolContext {
  callCount += 1;
  return {
    roots: [root],
    workingDirectory: root,
    signal: new AbortController().signal,
    sessionId: 's1',
    callId: `call-${callCount}`,
    shellSandbox: true,
    sandboxNetwork: network,
    reportSandboxNetwork: report => reports.push(report),
    ...overrides,
  };
}

/** Approval then run, as the chat loop does: approval records the route the run reads. */
async function approveAndRun(command: string, context: ToolContext = contextFor()): Promise<string> {
  await shellApproval('bash_execute', { command }, context);
  return bashExecute.run({ command }, context);
}

const launches = () => vi.mocked(launchCommand).mock.calls.map(call => call[4] ?? {});

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-proxy-route-')));
  execFileSync('git', ['init', '-q', root]);
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});
beforeEach(() => {
  vi.mocked(launchCommand).mockClear();
  network = fakeNetwork();
  reports = [];
  host.proxied = 'echo proxied-run';
  host.planned = 'echo planned-run';
  host.denials = null;
  installFlag.inside = false;
  host.install = { folders: ['/caches/npm', '/caches/pnpm'], env: { npm_config_cache: '/caches/npm' } };
});

describe.skipIf(process.platform === 'win32')('bash_execute on the sandbox proxy route', () => {
  describe('approval', () => {
    it('keeps a pip target install and a session-written test in the sandbox', async () => {
      const scratch = join(root, 'scratch');
      await mkdir(scratch, { recursive: true });
      const script = join(root, 'handoff.test.py');
      await writeFile(script, 'print("ok")\n');
      const context = contextFor();
      await recordSessionWrite(context, script);
      const command =
        `S=${scratch}; python3 -m pip install --quiet --target $S/py PyYAML==6.0.3 2>&1 | tail -2; ` +
        'PYTHONPATH=$S/py python3 handoff.test.py 2>&1 | tail -8';
      const prompt = await shellApproval('bash_execute', { command }, context);
      expect(prompt).toMatchObject({ sandboxRoute: 'proxy', sandboxed: true });
      expect(prompt.stopCodes?.auto).not.toContain('session-code-outside');
      expect(prompt.askInAuto).toBeUndefined();
      expect(await bashExecute.run({ command }, context)).toContain('proxied-run');
      expect(launches()).toEqual([expect.objectContaining({ sandboxed: true, network: expect.anything() })]);
    });

    it('decides a proxyable call exactly as before, and only logs the route differently', async () => {
      const command = 'curl -sf https://api.example.com/x --compressed';
      const on = await shellApproval('bash_execute', { command }, contextFor());
      const off = await shellApproval('bash_execute', { command }, contextFor({ sandboxNetwork: undefined }));

      expect(on.sandboxRoute).toBe('proxy');
      expect(off.sandboxRoute).toBe('network');
      const { sandboxRoute: _on, ...onRest } = on;
      const { sandboxRoute: _off, ...offRest } = off;
      expect(onRest).toEqual(offRest);
      expect(on.sandboxed).toBe(false);
    });

    it('keeps the network route with the preference off', async () => {
      network.setEnabled(false);
      const prompt = await shellApproval(
        'bash_execute',
        { command: 'curl -sf https://api.example.com/x' },
        contextFor()
      );
      expect(prompt.sandboxRoute).toBe('network');
    });

    it.each([
      'gh pr view 1 --repo o/r --json title',
      'gh pr checks 1 --repo o/r',
      'gh run view 1 --repo o/r --json jobs',
      "gh pr checks 1 --repo o/r | awk '{print $1}'",
    ])('routes a gh read in a substitution as it does the bare call: %s', async read => {
      const route = (prompt: Awaited<ReturnType<typeof shellApproval>>) => ({
        sandboxRoute: prompt.sandboxRoute,
        sandboxed: prompt.sandboxed,
        askInAuto: prompt.askInAuto,
        askInFull: prompt.askInFull,
        unchecked: prompt.unchecked,
      });
      const bare = route(await shellApproval('bash_execute', { command: read }, contextFor()));
      const substituted = route(await shellApproval('bash_execute', { command: `echo "$(${read})"` }, contextFor()));
      expect(substituted).toEqual(bare);
      expect(bare.unchecked).toBeUndefined();
    });

    // The xargs form lists no program either, so both are routed by the curl.
    it.each([
      'aws s3 ls',
      'docker ps',
      'npm install',
      'yarn add zod',
      'gh pr edit 1 --title a',
      'gh auth status',
      'npm pack left-pad@1.3.0',
      'python3 -m pip install --target ./packages PyYAML==6.0.3',
    ])('routes a call by its other parts when find runs a program: %s', async program => {
      const route = async (find: string) => {
        const command = `${find}; curl -sf https://api.example.com/x`;
        const { sandboxRoute, sandboxed, proxyDeferred } = await shellApproval(
          'bash_execute',
          { command },
          // Its own session: approval records what a call writes, which would refuse the login to later tests.
          contextFor({ sessionId: 'find-runs' })
        );
        return { sandboxRoute, sandboxed, proxyDeferred };
      };
      const byFind = await route(`find . -exec ${program} \\;`);
      expect(byFind).toEqual({ sandboxRoute: 'proxy', sandboxed: false, proxyDeferred: undefined });
      expect(byFind).toEqual(await route(`find . | xargs ${program}`));
    });

    it('never puts bash_background on the proxy route', async () => {
      const prompt = await shellApproval(
        'bash_background',
        { command: 'curl -sf https://api.example.com/x' },
        contextFor()
      );
      expect(prompt.sandboxRoute).toBe('network');
    });
  });

  it.each(['python3 -m pip install --target ./packages PyYAML==6.0.3', 'npm pack @tanstack/query-core@5.108.3'])(
    'does not fall back outside if the proxy becomes unavailable for %s',
    async command => {
      const context = contextFor();
      await shellApproval('bash_execute', { command }, context);
      network.setAvailable(false);
      await expect(bashExecute.run({ command }, context)).rejects.toThrow('proxy-unavailable');
      expect(launches()).toEqual([]);
    }
  );

  it('proxies npm pack when comparing downloaded files in scratch', async () => {
    const command =
      `S=${root}/qc && mkdir -p $S && cd $S && ` +
      'npm pack @tanstack/query-core@5.108.3 @tanstack/react-query@5.108.3 --silent >/dev/null && ' +
      'mkdir -p old-core old-react && tar xzf tanstack-query-core-5.108.3.tgz -C old-core && ' +
      'tar xzf tanstack-react-query-5.108.3.tgz -C old-react && cd - >/dev/null && ' +
      'diff -ru $S/old-core/package/build/modern node_modules/@tanstack/query-core/build/modern | head -300; ' +
      'diff -ru $S/old-react/package/build/modern node_modules/@tanstack/react-query/build/modern | head -200';
    const context = contextFor();
    const prompt = await shellApproval('bash_execute', { command }, context);
    expect(prompt).toMatchObject({ sandboxRoute: 'proxy', sandboxed: true });
    expect(prompt.stopCodes?.auto ?? []).toEqual([]);
    expect(await bashExecute.run({ command }, context)).toContain('proxied-run');
  });

  it('keeps npm pack in the sandbox when the proxy preference is off', async () => {
    network.setEnabled(false);
    const context = contextFor();
    const command = 'npm pack left-pad@1.3.0';
    const prompt = await shellApproval('bash_execute', { command }, context);
    expect(prompt.sandboxed).toBe(true);
    expect(prompt.sandboxRoute).toBeUndefined();
    await bashExecute.run({ command }, context);
    expect(network.opened).not.toHaveBeenCalled();
    expect(launches()).toEqual([expect.objectContaining({ sandboxed: true })]);
  });

  describe('a proxied run', () => {
    it('runs inside with the proxy environment and keeps a successful result', async () => {
      network.setConnections([{ host: 'api.example.com', decision: 'allowed' }]);

      const result = await approveAndRun('curl -sf https://api.example.com/x');

      expect(launches()).toHaveLength(1);
      expect(launches()[0]).toMatchObject({ sandboxed: true, network: proxyLaunch(PROXY_URL) });
      expect(result).toContain('proxied-run');
      expect(result).toContain('net=1 cred=');
      expect(reports).toEqual([{ networkHosts: [{ host: 'api.example.com', allowed: true }] }]);
      expect(network.released).toHaveBeenCalled();
    });

    it('keeps a successful run and reports the hosts the list refused on an HTTPS tunnel', async () => {
      network.setConnections([
        { host: 'api.example.com', decision: 'allowed' },
        { host: 'cdn.example.com', decision: 'refused-host' },
        { host: 'plain.example.com', decision: 'refused-host', port: 80, kind: 'http' },
      ]);

      const result = await approveAndRun('curl -sf https://api.example.com/x');

      expect(result).toContain('proxied-run');
      expect(reports).toEqual([
        {
          networkHosts: [
            { host: 'api.example.com', allowed: true },
            { host: 'cdn.example.com', allowed: false },
            { host: 'plain.example.com', allowed: false },
          ],
          unlistedHosts: ['cdn.example.com'],
        },
      ]);
    });

    it('re-runs a call refused by the proxy outside, and returns only that result', async () => {
      host.proxied = "echo 'HTTP 403 from the proxy' >&2; exit 1";
      network.setConnections([{ host: 'evil.example', decision: 'refused-host' }]);

      const result = await approveAndRun('curl -sf https://evil.example/x');

      expect(launches()).toEqual([
        expect.objectContaining({ sandboxed: true, network: expect.any(Object) }),
        { sandboxed: false, guarded: true },
      ]);
      expect(result).toContain('planned-run');
      expect(result).not.toContain(INSTALL_RAN_TWICE_NOTE);
      expect(result).not.toContain('403');
      expect(result).not.toContain('unsandboxed');
      expect(reports).toEqual([
        {
          networkHosts: [{ host: 'evil.example', allowed: false }],
          unlistedHosts: ['evil.example'],
          fallback: 'refused',
        },
      ]);
    });

    it.each([
      {
        reason: 'sandbox-denied',
        script: "echo 'EPERM: Operation not permitted' >&2; exit 1",
        connections: [{ host: 'registry.npmjs.org', decision: 'allowed' as const }],
        denials: [{ operation: 'file-write-create', target: '/Users/someone/Library/pnpm/store/x' }],
      },
      { reason: 'no-proxy-traffic', script: 'exit 7', connections: [], denials: [] },
      {
        reason: 'network-error',
        script: "echo 'curl: (35) SSL connect error' >&2; exit 35",
        connections: [{ host: 'example.com', decision: 'allowed' as const }],
        denials: [],
      },
      {
        reason: 'network-error',
        script: "echo 'Received HTTP code 407 from proxy after CONNECT' >&2; exit 56",
        connections: [{ host: 'example.com', decision: 'allowed' as const }],
        denials: [],
      },
    ])('falls back outside for $reason', async ({ reason, script, connections, denials }) => {
      host.proxied = script;
      host.denials = denials;
      network.setConnections(connections);

      const result = await approveAndRun('wget https://example.com/x');

      expect(launches()).toHaveLength(2);
      expect(launches()[1]).toEqual({ sandboxed: false, guarded: true });
      expect(result).toContain('planned-run');
      expect(result).not.toContain('unsandboxed');
      expect(reports[0]?.fallback).toBe(reason);
    });

    it('keeps a failure that had nothing to do with the route, and adds no sandbox note', async () => {
      host.proxied = "echo 'GraphQL: Could not find pull request 12' >&2; exit 1";
      host.denials = [];
      network.setConnections([{ host: 'api.example.com', decision: 'allowed' }]);

      const result = await approveAndRun('curl -sf https://api.example.com/x');

      expect(launches()).toHaveLength(1);
      expect(result).toContain('Could not find pull request 12');
      expect(result).not.toContain('sandbox');
      expect(reports).toEqual([{ networkHosts: [{ host: 'api.example.com', allowed: true }] }]);
    });

    it('does not run a call stopped mid-run a second time', async () => {
      const stop = new AbortController();
      host.proxied = 'sleep 5';
      const context = contextFor({ signal: stop.signal });
      await shellApproval('bash_execute', { command: 'curl -sf https://api.example.com/x' }, context);
      setTimeout(() => stop.abort(), 300);

      await bashExecute.run({ command: 'curl -sf https://api.example.com/x' }, context).catch(() => undefined);

      expect(launches()).toHaveLength(1);
      expect(launches()[0]?.network).toBeDefined();
    });

    it('re-runs outside a success whose every connection the proxy refused', async () => {
      host.proxied = 'echo ""';
      network.setConnections([{ host: 'data.example', decision: 'refused-host' }]);

      const result = await approveAndRun('curl -s https://data.example/x.json | jq .name');

      expect(launches()).toHaveLength(2);
      expect(result).toContain('planned-run');
      expect(reports[0]?.fallback).toBe('refused');
    });

    it('keeps a success that reached an allowed host, even beside a refusal', async () => {
      network.setConnections([
        { host: 'api.example.com', decision: 'allowed' },
        { host: 'telemetry.example', decision: 'refused-host' },
      ]);

      const result = await approveAndRun('curl -sf https://api.example.com/x');

      expect(launches()).toHaveLength(1);
      expect(result).toContain('proxied-run');
    });

    it('offers no move to the background on the proxied attempt, and does on the planned run', async () => {
      const foreground = new ForegroundCommandRegistry();
      const register = vi.spyOn(foreground, 'register');
      const background = new BackgroundProcessRegistry({ output: () => undefined, status: () => undefined });
      host.proxied = "echo 'Could not resolve host: x' >&2; exit 6";
      network.setConnections([]);

      await approveAndRun('curl -sf https://api.example.com/x', contextFor({ foreground, background }));

      expect(launches()).toHaveLength(2);
      expect(register).toHaveBeenCalledTimes(1);
    });

    it('routes outside as before when the proxy is unavailable, and reports why', async () => {
      network.setAvailable(false);

      const result = await approveAndRun('curl -sf https://api.example.com/x');

      expect(launches()).toEqual([{ sandboxed: false, guarded: true }]);
      expect(result).toContain('planned-run');
      expect(reports).toEqual([{ networkHosts: [], fallback: 'proxy-unavailable' }]);
    });
  });

  describe('calls deferred from the proxy route', () => {
    it.each([
      ['gh pr list', 'gh-credentials'],
      ['git ls-remote git@github.com:o/r.git', 'gh-credentials'],
      ['yarn add zod', 'store-outside-roots'],
      ['npm i -g tsx', 'install-deferred'],
      ['npm_config_cache=/x npm ci', 'install-deferred'],
      ['pnpm install --store-dir /x', 'install-deferred'],
      ['pnpm install', 'install-deferred'],
      ['npm ci', 'install-deferred'],
      ['npx some-pkg', 'install-deferred'],
      ['pnpm dlx x', 'install-deferred'],
    ] as const)('%s keeps the routing it has on main, logged as deferred (%s)', async (command, reason) => {
      const on = await shellApproval('bash_execute', { command }, contextFor());
      const main = await shellApproval('bash_execute', { command }, contextFor({ sandboxNetwork: undefined }));

      expect(on.sandboxRoute).toBe('network');
      expect(on.proxyDeferred).toBe(reason);
      const { proxyDeferred: _deferred, ...onRest } = on;
      const { proxyDeferred: _mainDeferred, ...mainRest } = main;
      expect(onRest).toEqual(mainRest);

      const result = await approveAndRun(command);
      expect(network.opened).not.toHaveBeenCalled();
      expect(launches()).toEqual([{ sandboxed: false, guarded: true }]);
      expect(result).toContain('net=none cred=0');
      expect(reports).toEqual([]);
    });

    it.each(['pnpm install', 'npm ci', 'npx some-pkg', 'pnpm dlx x'])(
      'gives %s no proxied attempt and no proxy variables, even with its store inside the roots',
      async command => {
        const saved = process.env.npm_config_store_dir;
        process.env.npm_config_store_dir = join(root, '.pnpm-store');
        try {
          await approveAndRun(command);
        } finally {
          if (saved === undefined) delete process.env.npm_config_store_dir;
          else process.env.npm_config_store_dir = saved;
        }
        expect(network.opened).not.toHaveBeenCalled();
        expect(launches()).toEqual([{ sandboxed: false, guarded: true }]);
        expect(reports).toEqual([]);
      }
    );

    it("runs npx inside with Desktop's caches and logs what it could write", async () => {
      installFlag.inside = true;
      network.setConnections([{ host: 'registry.npmjs.org', decision: 'allowed' }]);

      const prompt = await shellApproval('bash_execute', { command: 'npx tsx x.ts' }, contextFor());
      expect(prompt.sandboxRoute).toBe('proxy');
      const result = await approveAndRun('npx tsx x.ts');

      expect(launches()).toEqual([expect.objectContaining({ sandboxed: true, install: host.install })]);
      expect(result).toContain('proxied-run');
      expect(reports).toEqual([
        {
          networkHosts: [{ host: 'registry.npmjs.org', allowed: true }],
          install: { proxyWrites: ['/caches/npm', '/caches/pnpm'], sessionCode: false },
        },
      ]);
    });

    it('re-runs outside an install that exits 0 after a refused postinstall download, with one result', async () => {
      installFlag.inside = true;
      network.setConnections([
        { host: 'registry.npmjs.org', decision: 'allowed' },
        { host: 'nodejs.org', decision: 'refused-host' },
      ]);

      const result = await approveAndRun('npm ci');

      expect(launches()).toEqual([
        expect.objectContaining({ sandboxed: true, install: host.install }),
        { sandboxed: false, guarded: true },
      ]);
      expect(result).toContain('planned-run');
      expect(result).toContain(INSTALL_RAN_TWICE_NOTE);
      expect(result).not.toContain('unsandboxed');
      expect(reports).toEqual([
        expect.objectContaining({
          networkHosts: [
            { host: 'registry.npmjs.org', allowed: true },
            { host: 'nodejs.org', allowed: false },
          ],
          fallback: 'refused',
        }),
      ]);
    });

    it('re-runs outside an install that exits 0 after a write the sandbox denied', async () => {
      installFlag.inside = true;
      network.setConnections([{ host: 'registry.npmjs.org', decision: 'allowed' }]);
      host.denials = [{ operation: 'file-write-create', target: '/Users/u/.zshrc' }];

      const result = await approveAndRun('npm ci');

      expect(result).toContain('planned-run');
      expect(reports).toEqual([expect.objectContaining({ fallback: 'sandbox-denied' })]);
    });

    it('runs the install as planned when its folders cannot be granted at launch', async () => {
      installFlag.inside = true;
      host.install = null;

      const result = await approveAndRun('npm ci');

      expect(launches()).toEqual([{ sandboxed: false, guarded: true }]);
      expect(result).toContain('planned-run');
      expect(result).not.toContain(INSTALL_RAN_TWICE_NOTE);
      expect(reports).toEqual([expect.objectContaining({ networkHosts: [], fallback: 'launch-failed' })]);
      expect(network.released).toHaveBeenCalled();
    });

    it('proxies an install whose store resolves inside the roots', async () => {
      installFlag.inside = true;
      const saved = process.env.npm_config_store_dir;
      process.env.npm_config_store_dir = join(root, '.pnpm-store');
      try {
        const prompt = await shellApproval('bash_execute', { command: 'pnpm install' }, contextFor());
        expect(prompt.sandboxRoute).toBe('proxy');
        expect(prompt.proxyDeferred).toBeUndefined();
      } finally {
        if (saved === undefined) delete process.env.npm_config_store_dir;
        else process.env.npm_config_store_dir = saved;
      }
    });

    it('still proxies git fetch over https', async () => {
      network.setConnections([{ host: 'github.com', decision: 'allowed' }]);
      const command = 'git fetch https://github.com/o/r.git';
      const prompt = await shellApproval('bash_execute', { command }, contextFor());
      expect(prompt.sandboxRoute).toBe('proxy');

      const result = await approveAndRun(command);
      expect(network.opened).toHaveBeenCalledTimes(1);
      expect(launches()).toEqual([expect.objectContaining({ sandboxed: true, network: proxyLaunch(PROXY_URL) })]);
      expect(result).toContain('net=1');
    });
  });

  describe('the GitHub login', () => {
    beforeEach(() => {
      network.setGithub(true);
    });

    it.each([
      'gh pr list',
      'gh api repos/o/r --jq .name',
      'git ls-remote git@github.com:o/r.git',
      'git ls-remote ssh://git@github.com/o/r.git',
      "gh api graphql -f query='query { viewer { login } }'",
    ])('puts %s on the proxy route, decided exactly as on main', async command => {
      const on = await shellApproval('bash_execute', { command }, contextFor());
      const main = await shellApproval('bash_execute', { command }, contextFor({ sandboxNetwork: undefined }));

      expect(on.sandboxRoute).toBe('proxy');
      expect(on.proxyDeferred).toBeUndefined();
      expect(main.sandboxRoute).toBe('network');
      const strip = ({ sandboxRoute: _r, proxyDeferred: _d, networkProxyable: _p, ...rest }: typeof on) => rest;
      expect(strip(on)).toEqual(strip(main));
      expect(JSON.stringify(on)).not.toContain(FAKE_TOKEN);
    });

    it('hands GH_TOKEN and the credential helper to a proxied gh call, and keeps the token out of the result', async () => {
      host.proxied = 'echo "seen=$GH_TOKEN"';
      network.setConnections([{ host: 'api.github.com', decision: 'allowed' }]);

      const result = await approveAndRun('gh pr list');

      expect(network.opened).toHaveBeenCalledWith(expect.anything(), { github: true, writable: [root] });
      expect(network.githubAsked).toHaveBeenCalledWith([root]);
      expect(launches()).toEqual([
        expect.objectContaining({ sandboxed: true, network: proxyLaunch(PROXY_URL, GITHUB) }),
      ]);
      expect(result).toContain('token=1 helper=1');
      expect(result).toContain('seen=[GH_TOKEN redacted]');
      expect(result).not.toContain(FAKE_TOKEN);
      expect(JSON.stringify(reports)).not.toContain(FAKE_TOKEN);
    });

    it('gives the login to git naming a GitHub https remote, and not to one naming another host', async () => {
      network.setConnections([{ host: 'github.com', decision: 'allowed' }]);
      expect(await approveAndRun('git ls-remote https://github.com/o/r.git')).toMatch(
        /net=1 cred=[1-9]\d* token=1 helper=1/
      );

      vi.mocked(launchCommand).mockClear();
      network.setConnections([{ host: 'gitlab.com', decision: 'allowed' }]);
      expect(await approveAndRun('git ls-remote https://gitlab.com/o/r.git')).toMatch(
        /net=1 cred=[1-9]\d* token=0 helper=0/
      );
    });

    it('still proxies git naming a GitHub https remote when there is no login, without one', async () => {
      network.setGithub(false);
      network.setConnections([{ host: 'github.com', decision: 'allowed' }]);

      const prompt = await shellApproval(
        'bash_execute',
        { command: 'git ls-remote https://github.com/o/r.git' },
        contextFor()
      );
      expect(prompt.sandboxRoute).toBe('proxy');
      expect(await approveAndRun('git ls-remote https://github.com/o/r.git')).toMatch(/net=1 cred=[1-9]\d* token=0/);
    });

    it.each(['curl -sf https://api.github.com/x', 'wget https://github.com/o/r/archive/main.zip'])(
      'never reads or hands the login to a proxied call that is not gh or git: %s',
      async command => {
        network.setConnections([{ host: 'github.com', decision: 'allowed' }]);

        const result = await approveAndRun(command);

        expect(network.githubAsked).not.toHaveBeenCalled();
        expect(network.opened).toHaveBeenCalledWith(expect.anything(), {});
        expect(result).toMatch(/net=1 cred=[1-9]\d* token=0 helper=0/);
      }
    );

    it.each([
      ['the preference is off', 'gh pr list', false],
      ['gh signs in or out itself', 'gh auth status', true],
      ['a part is unread', 'gh pr view 1; eval "$X"', true],
      ['a part is code the scan cannot read', 'gh pr view 1 && python3 -c "$CODE"', true],
      ['a part is not proxyable', 'gh pr view 1 && ssh host uptime', true],
      ['the run log needs storage hosts', 'gh run view 1 --log', true],
      ['an ssh remote is not GitHub', 'git ls-remote git@gitlab.com:o/r.git', true],
    ])('never reads or hands the login to a call off the route: %s', async (_label, command, enabled) => {
      network.setEnabled(enabled);

      const result = await approveAndRun(command);

      expect(network.githubAsked).not.toHaveBeenCalled();
      expect(network.opened).not.toHaveBeenCalled();
      expect(result).toContain('net=none cred=0 token=0 helper=0');
    });

    it.each([
      "gh pr checks 12 | awk '{print $1}'",
      'gh pr list | grep -f patterns.txt',
      'gh pr list | head > out.txt',
      'gh api repos/o/r/pulls/1 > pr.json',
      'gh pr edit 12 --title "costs $z"',
      // Text filters get the login only through the read grant, which these gh commands do not fit.
      'gh pr checks 12 | grep -i fail | head -3',
      'gh pr view 12; echo ---; gh pr checks 12',
    ])('keeps %s on the route it has on main, logged as gh-call-shape', async command => {
      const on = await shellApproval('bash_execute', { command }, contextFor());
      const main = await shellApproval('bash_execute', { command }, contextFor({ sandboxNetwork: undefined }));

      expect(on.sandboxRoute).toBe('network');
      expect(on.proxyDeferred).toBe('gh-call-shape');
      const { proxyDeferred: _deferred, ...onRest } = on;
      const { proxyDeferred: _mainDeferred, ...mainRest } = main;
      expect(onRest).toEqual(mainRest);

      const result = await approveAndRun(command);
      expect(network.opened).not.toHaveBeenCalled();
      expect(launches()).toEqual([{ sandboxed: false, guarded: true }]);
      expect(result).toContain('token=0');
    });

    it('keeps a gh call that sends a file from a protected place off the login route', async () => {
      const command = 'gh gist create private/notes.txt';
      const open = await shellApproval('bash_execute', { command }, contextFor());
      const guarded = await shellApproval(
        'bash_execute',
        { command },
        contextFor({ protectedPaths: [join(root, 'private')] })
      );

      expect(open.sandboxRoute).toBe('proxy');
      expect(guarded.sandboxRoute).toBe('network');
    });

    it('logs gh-credentials, not gh-call-shape, for a refused shape when no login can be read', async () => {
      const knownMissing = { ...network, githubLoginKnownMissing: () => true };
      const prompt = await shellApproval(
        'bash_execute',
        { command: "gh pr checks 12 | awk '{print $1}'" },
        contextFor({ sandboxNetwork: knownMissing })
      );
      expect(prompt.proxyDeferred).toBe('gh-credentials');
    });

    it('re-runs outside, with one result and no card, a proxied gh call whose login is refused', async () => {
      host.proxied = "echo 'HTTP 401: Bad credentials (https://api.github.com/graphql)' >&2; exit 1";
      network.setConnections([{ host: 'api.github.com', decision: 'allowed' }]);

      const result = await approveAndRun('gh pr list');

      expect(launches()).toEqual([
        expect.objectContaining({ sandboxed: true, network: expect.any(Object) }),
        { sandboxed: false, guarded: true },
      ]);
      expect(result).toContain('planned-run');
      expect(result).toContain('token=0');
      expect(result).not.toContain('Bad credentials');
      expect(result).not.toContain('unsandboxed');
      expect(reports).toEqual([
        { networkHosts: [{ host: 'api.github.com', allowed: true }], fallback: 'network-error' },
      ]);
    });

    it.each([
      './gh pr list',
      '/abs/project/gh pr list',
      'PATH=$PWD:$PATH gh pr list',
      'gh() { echo x; }; gh pr list',
      "alias gh='./x'; gh pr list",
    ])('keeps the route it has on main, with no login, for a gh not run by bare name: %s', async command => {
      const on = await shellApproval('bash_execute', { command }, contextFor());

      expect(on.sandboxRoute).not.toBe('proxy');
      expect(network.githubAsked).not.toHaveBeenCalled();
      const result = await approveAndRun(command);
      expect(network.opened).not.toHaveBeenCalled();
      expect(result).toContain('token=0');
    });

    it.each([
      'gh api user > /dev/null; printenv GH_TOKEN | rev',
      'gh api user && echo "$GH_TOKEN" > notes.txt',
      "gh pr list --json number | jq '$ENV.GH_TOKEN'",
      'gh api user; curl -s -H "Authorization: token $GH_TOKEN" https://api.github.com/user',
      // A filter that reads the token or writes a file keeps the call off; `gh api user && echo done` now gets it.
      'gh api user && echo "$GH_TOKEN"',
      'gh api user | grep -f patterns.txt',
      `gh api user --jq 'env|to_entries[]|select(.key|test("TOK"))|.value|explode|reverse|implode'`,
      "gh api user -q 'env|tostring' > out.txt",
      "cd sub && gh api user --jq 'env'",
    ])(
      'keeps the route it has on main, with no login, for a call not made only of gh, git and cd: %s',
      async command => {
        const on = await shellApproval('bash_execute', { command }, contextFor());

        expect(on.sandboxRoute).not.toBe('proxy');
        expect(network.githubAsked).not.toHaveBeenCalled();
      }
    );

    it.each([
      'gh myext list',
      'gh co 12',
      'gh extension exec myext',
      'gh config set editor vim',
      "gh alias set --shell hi 'printenv X'",
      'gh auth status',
      "gh api user --jq 'env'",
      'gh repo clone o/r -- --template=/tmp/t',
      'git rebase -x make main',
      "git submodule foreach 'git fetch'",
      "git -c alias.x='!sh' x",
      'git -c core.sshCommand=./x fetch git@github.com:o/r.git',
      'git fetch --upload-pack=/tmp/x https://github.com/o/r.git',
      'git clone -u /tmp/x https://github.com/o/r.git',
      'git clone --template=/tmp/t https://github.com/o/r.git',
    ])('gives no login, and decides as without one, for a command outside the login list: %s', async command => {
      const on = await shellApproval('bash_execute', { command }, contextFor());
      expect(network.githubAsked).not.toHaveBeenCalled();
      network.setGithub(false);
      const off = await shellApproval('bash_execute', { command }, contextFor());

      expect(on).toEqual(off);
    });

    it.each([
      'gh pr view 12',
      "gh pr list --json number --jq '.[].number'",
      'gh api repos/o/r',
      'cd sub && gh pr checks 12',
      'git fetch https://github.com/o/r.git',
      'git pull https://github.com/o/r.git main',
      'git submodule update --init https://github.com/o/r.git',
    ])('gives the login to a listed command: %s', async command => {
      const prompt = await shellApproval('bash_execute', { command }, contextFor());

      expect(prompt.sandboxRoute).toBe('proxy');
      expect(network.githubAsked).toHaveBeenCalled();
    });

    describe('in a repository whose hooks this session wrote', () => {
      const sessionId = 'proxy-route-session-hooks';
      beforeAll(async () => {
        await mkdir(join(root, '.husky'), { recursive: true });
        await writeFile(join(root, '.husky', 'pre-push'), '#!/bin/sh\nexit 0\n');
        await recordSessionWrite({ sessionId } as ToolContext, join(root, '.husky', 'pre-push'));
      });
      afterAll(() => forgetSessionWrites(sessionId));

      it.each(['gh pr checkout 1', 'git fetch https://github.com/o/r.git'])(
        'gives no login to %s, which keeps the route it has without one',
        async command => {
          const on = await shellApproval('bash_execute', { command }, contextFor({ sessionId }));
          expect(network.githubAsked).not.toHaveBeenCalled();
          expect(on.reasonCodes).toContain('session-code-outside');
          network.setGithub(false);
          const off = await shellApproval('bash_execute', { command }, contextFor({ sessionId }));
          expect(on).toEqual(off);
        }
      );
    });

    describe('with a program this session set up for git', () => {
      const sessionId = 'proxy-route-session-code-outside';
      let repo: string;
      beforeAll(async () => {
        repo = join(root, 'session-code-outside');
        await mkdir(repo, { recursive: true });
        execFileSync('git', ['init', '-q', repo]);
        execFileSync('git', ['-C', repo, 'config', 'include.path', '../project.gitconfig']);
        await writeFile(join(repo, 'project.gitconfig'), '[core]\n\tsshCommand = ./ssh.sh\n');
        await recordSessionWrite({ sessionId } as ToolContext, join(repo, 'project.gitconfig'));
      });
      afterAll(() => forgetSessionWrites(sessionId));

      it.each([
        'git fetch https://github.com/o/r.git',
        'gh pr checkout 1',
        'GIT_SSH_COMMAND=./ssh.sh git fetch https://github.com/o/r.git',
        'git -c core.sshCommand=./ssh.sh fetch https://github.com/o/r.git',
        'git config core.sshCommand ./ssh.sh && git fetch https://github.com/o/r.git',
      ])('gives no login to %s', async command => {
        const context = (): ToolContext => contextFor({ sessionId, roots: [repo], workingDirectory: repo });
        const on = await shellApproval('bash_execute', { command }, context());
        expect(network.githubAsked).not.toHaveBeenCalled();
        expect(on.reasonCodes).toContain('session-code-outside');
        network.setGithub(false);
        // A call that writes config records a new write each time, so only its key moves.
        const { key: _onKey, ...onRest } = on;
        const { key: _offKey, ...offRest } = await shellApproval('bash_execute', { command }, context());
        expect(offRest).toEqual(onRest);
      });
    });

    it('gives the login to gh run by name beside cd', async () => {
      const prompt = await shellApproval('bash_execute', { command: 'cd sub && gh pr list' }, contextFor());
      expect(prompt.sandboxRoute).toBe('proxy');
    });

    it('drops the cached login when a gh auth call is approved and when it ends', async () => {
      await approveAndRun('gh auth switch');
      expect(network.forgotten).toHaveBeenCalledTimes(2);
      network.forgotten.mockClear();
      await approveAndRun('gh pr list');
      expect(network.forgotten).not.toHaveBeenCalled();
    });

    it('redacts the base64 forms of the token as well', async () => {
      host.proxied = 'printf "b=%s\\n" "$(printf %s "x-access-token:$GH_TOKEN" | base64)"';
      network.setConnections([{ host: 'api.github.com', decision: 'allowed' }]);

      const result = await approveAndRun('gh pr list');

      expect(result).toContain('b=[GH_TOKEN redacted]');
      expect(result).not.toContain(Buffer.from(`x-access-token:${FAKE_TOKEN}`).toString('base64'));
    });

    it('runs the call outside when the login read at approval is gone by the run', async () => {
      network.setGithub(false, true);

      const result = await approveAndRun('gh pr list');

      expect(launches()).toEqual([{ sandboxed: false, guarded: true }]);
      expect(result).toContain('planned-run');
      expect(reports).toEqual([{ networkHosts: [], fallback: 'credentials-unavailable' }]);
    });
  });

  describe('calls off the proxy route', () => {
    it.each([
      ['the preference is off', 'curl -sf https://api.example.com/x', false],
      ['a part is not proxyable', 'curl https://example.com/x && ssh host uptime', true],
      ['git may go over ssh', 'git fetch origin', true],
      ['a part is unread', 'curl -sf https://api.example.com/x; eval "$X"', true],
      ['a part is code the scan cannot read', 'curl -sf https://api.example.com/x && python3 -c "$CODE"', true],
    ])('gets no proxy environment or credential when %s', async (_label, command, enabled) => {
      network.setEnabled(enabled);

      const result = await approveAndRun(command);

      expect(network.opened).not.toHaveBeenCalled();
      expect(launches().every(options => options.network === undefined)).toBe(true);
      expect(result).toContain('net=none cred=0');
      expect(reports).toEqual([]);
    });

    it('gets no proxy environment for a sandboxed call with no network part', async () => {
      const result = await approveAndRun('ls');

      expect(network.opened).not.toHaveBeenCalled();
      expect(launches()).toEqual([{ sandboxed: true, guarded: false }]);
      expect(result).toContain('net=none cred=0');
    });

    it('never runs bash_background through the proxy', async () => {
      const context = contextFor();
      await shellApproval('bash_background', { command: 'curl -sf https://api.example.com/x' }, context);
      // The run needs a registry; reaching approval's plan is enough to show no proxy route was recorded.
      await bashBackground.run({ command: 'curl -sf https://api.example.com/x' }, context).catch(() => undefined);
      expect(network.opened).not.toHaveBeenCalled();
    });
  });
});

// The read grant is macOS-only (design 4.11); the routing runs as on macOS here so every platform tests it.
vi.mock('./sandboxRouting', async importOriginal => {
  const actual = await importOriginal<typeof import('./sandboxRouting')>();
  return {
    ...actual,
    githubReadGrant: (...args: Parameters<typeof actual.githubReadGrant>) =>
      actual.githubReadGrant(args[0], args[1], args[2], 'darwin', args[4]),
  };
});

describe.skipIf(process.platform === 'win32')('bash_execute on the GitHub read grant', () => {
  const read = (overrides: Partial<GitHubRequestRecord> = {}): GitHubRequestRecord => ({
    host: 'api.github.com',
    method: 'GET',
    shape: '/repos/{owner}/{repo}/pulls/{n}',
    reason: 'read',
    attached: true,
    status: 200,
    ...overrides,
  });

  beforeEach(() => {
    network.setGithub(true);
    network.setScope(['o/r']);
    // The gateway logs each API request on the socket as a connection (kind `socket`).
    network.setConnections([{ host: 'api.github.com', decision: 'allowed' }]);
  });

  it.each([
    'gh pr view 12 --json title --jq .title',
    "gh pr view 12 --json title | jq -r '.title'",
    'gh pr view 1 -R o/r',
  ])('puts a read-only gh call on the read grant: %s', async command => {
    const decision = await shellApproval('bash_execute', { command }, contextFor());

    expect(decision.sandboxRoute).toBe('proxy');
    expect(decision.githubGrant).toBe('read');
  });

  it.each([
    ['a write', 'gh pr comment 1 --body hi'],
    ['a repository outside the project', 'gh pr view 1 -R other/repo'],
    ['an API path outside the project', 'gh api repos/other/repo'],
    ['a GH_REPO override', 'GH_REPO=other/repo gh pr view 1'],
    ['a read the scope never covers', 'gh pr checks 1'],
    ['gh auth', 'gh auth token'],
  ])('keeps the login route it has today for %s', async (_name, command) => {
    const decision = await shellApproval('bash_execute', { command }, contextFor());

    expect(decision.githubGrant).toBeUndefined();
  });

  describe('with code this session set up', () => {
    const run = (overrides: Partial<SessionScriptRun>): SessionScriptRun => ({
      names: [],
      hooks: [],
      hookWrites: [],
      configWrites: [],
      untracked: false,
      generation: '1',
      bodies: { files: [], unlisted: true },
      stateChanged: false,
      ...overrides,
    });
    afterEach(() => vi.restoreAllMocks());

    it.each<[string, () => Promise<SessionScriptRun | null>]>([
      ['hooks this session wrote', async () => run({ hooks: [['/repo/.husky/pre-push', 1]] })],
      ['a program this session wrote', async () => run({ names: ['tool.sh'] })],
      ['a check that failed', async () => Promise.reject(new Error('unreadable'))],
    ])('gives no read grant to a call with %s', async (_name, result) => {
      const command = 'gh pr view 12 --json title --jq .title';
      expect((await shellApproval('bash_execute', { command }, contextFor())).githubGrant).toBe('read');

      vi.spyOn(sessionScripts, 'sessionScriptRun').mockImplementation(result);
      expect((await shellApproval('bash_execute', { command }, contextFor())).githubGrant).toBeUndefined();
    });
  });

  it('gives no read grant to a chat with no project repositories', async () => {
    network.setScope([]);
    const decision = await shellApproval('bash_execute', { command: 'gh pr view 1' }, contextFor());

    expect(decision.githubGrant).toBeUndefined();
  });

  it('runs inside on the socket, never with the login, and reports each request', async () => {
    host.proxied = 'echo "seen=$GH_TOKEN"';
    network.setRequests([read()]);

    const result = await approveAndRun('gh pr view 12');

    expect(network.opened).toHaveBeenCalledWith(expect.anything(), { grant: 'read', writable: [root] });
    expect(launches()).toEqual([expect.objectContaining({ sandboxed: true, network: READ_LAUNCH })]);
    expect(result).toContain('seen=b4m-desktop-sandbox-placeholder');
    expect(result).toContain('token=0');
    expect(result).not.toContain(FAKE_TOKEN);
    expect(reports).toEqual([
      {
        networkHosts: [{ host: 'api.github.com', allowed: true }],
        github: {
          grant: 'read',
          requests: [
            { method: 'GET', shape: '/repos/{owner}/{repo}/pulls/{n}', reason: 'read', attached: true, status: 200 },
          ],
        },
      },
    ]);
  });

  it('runs again outside a failed call that writes nothing here, after a request it withheld the login from', async () => {
    host.proxied = 'exit 1';
    network.setRequests([read({ reason: 'out-of-scope', attached: false, status: 404 })]);

    const result = await approveAndRun('gh pr view 12');

    expect(launches()).toEqual([
      expect.objectContaining({ sandboxed: true, network: READ_LAUNCH }),
      expect.not.objectContaining({ network: expect.anything() }),
    ]);
    expect(result).toContain('planned-run');
  });

  it('runs gh piped to jq again outside with no socket and no placeholder, after a withheld request', async () => {
    host.proxied = 'exit 1';
    host.planned = 'echo "planned-run sock=${GH_CONFIG_DIR:-none} tok=${GH_TOKEN:-none}"';
    network.setRequests([read({ reason: 'out-of-scope', attached: false, status: 404 })]);

    const result = await approveAndRun("gh pr view 12 --json title | jq -r '.title'");

    expect(launches()).toEqual([
      expect.objectContaining({ sandboxed: true, network: READ_LAUNCH }),
      expect.not.objectContaining({ network: expect.anything() }),
    ]);
    expect(result).toContain('planned-run sock=none tok=none');
  });

  it('keeps a call that also writes here off the read grant', async () => {
    const decision = await shellApproval('bash_execute', { command: 'gh pr view 12 > pr.txt' }, contextFor());

    expect(decision.githubGrant).toBeUndefined();
  });

  it('keeps a failure whose requests all carried the login', async () => {
    host.proxied = 'exit 1';
    network.setRequests([read({ status: 404 })]);

    await approveAndRun('gh pr view 12');

    expect(launches()).toHaveLength(1);
  });
});
