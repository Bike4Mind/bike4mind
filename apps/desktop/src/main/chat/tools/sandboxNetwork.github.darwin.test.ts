import { execFile, execFileSync } from 'node:child_process';
import { readFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { commandEnv, launchCommand } from './commandLaunch';
import { GitHubTokenCache, type GitHubCredentials } from './githubToken';
import { seatbeltAvailable } from './sandbox';
import { stopDenialStream } from './sandboxDenials';
import { SandboxNetworkGateway, type SandboxNetworkReport } from './sandboxNetwork';
import { startSandboxProxy, type SandboxProxyOptions } from './sandboxProxy';
import { bashExecute, shellApproval } from './shellTools';
import type { ToolContext } from './types';

vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: async () => process.env.PATH ?? '',
}));

/**
 * This Mac's own gh login, read from the account's real home (tests run with a temporary HOME). Opt-in, since it
 * reaches github.com: `B4M_DARWIN_GITHUB=1 pnpm --filter @bike4mind/desktop exec vitest run <this file>`.
 */
async function realLogin(): Promise<GitHubCredentials | null> {
  if (process.env.B4M_DARWIN_GITHUB !== '1' || !seatbeltAvailable()) return null;
  const gh = execFileSync('/bin/bash', ['-lc', 'command -v gh'], { encoding: 'utf8' }).trim();
  const token = await new Promise<string>(resolve =>
    execFile(
      gh,
      ['auth', 'token', '--hostname', 'github.com'],
      { env: { ...process.env, HOME: userInfo().homedir } },
      (error, out) => resolve(error ? '' : String(out).trim())
    )
  );
  return token ? { token, gh } : null;
}
const REAL_LOGIN = await realLogin();

/** Shaped like a gh token so the cache accepts it; never a real one. */
const FAKE_TOKEN = `gho_${'T'.repeat(36)}`;

let root: string;
let dataDirectory: string;
let calls = 0;

function contextFor(gateway: SandboxNetworkGateway, reports: SandboxNetworkReport[]): ToolContext {
  calls += 1;
  return {
    roots: [root],
    workingDirectory: root,
    signal: new AbortController().signal,
    sessionId: 'darwin-github',
    callId: `darwin-github-${calls}`,
    shellSandbox: true,
    sandboxNetwork: gateway,
    reportSandboxNetwork: report => reports.push(report),
  };
}

async function approveAndRun(
  gateway: SandboxNetworkGateway,
  command: string,
  reports: SandboxNetworkReport[] = []
): Promise<{ result: string; sandboxRoute: unknown; proxyDeferred: unknown }> {
  const context = contextFor(gateway, reports);
  const prompt = await shellApproval('bash_execute', { command }, context);
  const result = await bashExecute.run({ command, timeout: 60_000 }, context);
  return { result, sandboxRoute: prompt.sandboxRoute, proxyDeferred: prompt.proxyDeferred };
}

describe.skipIf(!seatbeltAvailable())('GitHub login for calls through the sandbox proxy', () => {
  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-proxy-github-')));
    dataDirectory = await mkdtemp(join(tmpdir(), 'b4m-proxy-github-data-'));
    execFileSync('git', ['init', '-q', root]);
  });
  afterAll(async () => {
    stopDenialStream();
    await rm(root, { recursive: true, force: true });
    await rm(dataDirectory, { recursive: true, force: true });
  });

  describe('with a stand-in gh and GitHub API', () => {
    let upstream: http.Server;
    let gateway: SandboxNetworkGateway;
    let fakeGh: string;
    let savedPath: string | undefined;
    let warnings: string[];

    beforeAll(async () => {
      // Answers like the API: 200 for the expected token, 401 for any other.
      upstream = http.createServer((request, response) => {
        const authorized = request.headers.authorization === `token ${FAKE_TOKEN}`;
        response.statusCode = authorized ? 200 : 401;
        response.end(authorized ? '{"rate":{"limit":5000}}\n' : '{"message":"Bad credentials"}\n');
      });
      await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', () => resolve()));
      const port = (upstream.address() as { port: number }).port;
      // A stand-in for gh: inside, it calls the API with whatever GH_TOKEN the call got; outside, it says so.
      await mkdir(join(root, 'bin'));
      fakeGh = join(root, 'bin', 'gh');
      await writeFile(
        fakeGh,
        [
          '#!/bin/bash',
          // As `gh auth git-credential get` answers, from GH_TOKEN.
          'if [ "$1 $2 $3" = "auth git-credential get" ]; then printf "username=x-access-token\\npassword=%s\\n" "$GH_TOKEN"; exit 0; fi',
          'if [ -z "$B4M_DESKTOP_SANDBOX_NETWORK" ]; then echo ran-outside; exit 0; fi',
          // `--revoked` sends a token the API refuses, as a revoked login would.
          'token="$GH_TOKEN"; [ "$3" = "--revoked" ] && token=revoked',
          // `--show-token` prints the token and its base64 form, as a debug trace might, to check the redaction.
          'if [ "$3" = "--show-token" ]; then echo "token=$GH_TOKEN"; echo "basic=$(printf %s "x-access-token:$GH_TOKEN" | base64)"; fi',
          'curl -sf -H "Authorization: token ${token:-none}" http://api.github.test/rate_limit || ' +
            '{ echo "HTTP 401: Bad credentials" >&2; exit 1; }',
          '',
        ].join('\n'),
        { mode: 0o755 }
      );
      // Run by bare name, as the login requires: the stand-in comes first on PATH.
      savedPath = process.env.PATH;
      process.env.PATH = `${join(root, 'bin')}:${process.env.PATH ?? ''}`;
      warnings = [];
      gateway = new SandboxNetworkGateway(
        {
          enabled: async () => true,
          effectiveAllowlist: async () => [{ host: 'api.github.test', allowPlainHttp: true }],
        },
        dataDirectory,
        message => warnings.push(message),
        (options: SandboxProxyOptions) =>
          startSandboxProxy({
            ...options,
            resolveHost: async () => ['93.184.216.34'],
            redirectDial: () => ({ address: '127.0.0.1', port }),
          }),
        Date.now,
        { get: async () => ({ token: FAKE_TOKEN, gh: fakeGh }) }
      );
    });
    afterAll(async () => {
      process.env.PATH = savedPath;
      await gateway.close();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
    });

    it('runs gh api inside with GH_TOKEN, and never shows the token', async () => {
      const reports: SandboxNetworkReport[] = [];
      const { result, sandboxRoute, proxyDeferred } = await approveAndRun(
        gateway,
        'gh api /rate_limit --show-token',
        reports
      );

      expect(sandboxRoute).toBe('proxy');
      expect(proxyDeferred).toBeUndefined();
      expect(result).toContain('"limit":5000');
      expect(result).not.toContain(FAKE_TOKEN);
      expect(result).toContain('token=[GH_TOKEN redacted]');
      expect(result).toContain('basic=[GH_TOKEN redacted]');
      expect(result).not.toContain(Buffer.from(`x-access-token:${FAKE_TOKEN}`).toString('base64'));
      expect(reports).toEqual([{ networkHosts: [{ host: 'api.github.test', allowed: true }] }]);
      expect(JSON.stringify(reports)).not.toContain(FAKE_TOKEN);
    }, 60_000);

    it('falls back outside, with one result and no card, when the login is refused', async () => {
      const reports: SandboxNetworkReport[] = [];
      // Inside, the call sends a token the API refuses, as a revoked login would.
      const { result } = await approveAndRun(gateway, 'gh api /rate_limit --revoked', reports);

      expect(result).toContain('ran-outside');
      expect(result).not.toContain('Bad credentials');
      expect(result).not.toContain('unsandboxed');
      expect(reports).toEqual([
        { networkHosts: [{ host: 'api.github.test', allowed: true }], fallback: 'network-error' },
      ]);
    }, 60_000);

    it("gives git the login through gh for github.com only, in place of the user's own helper", async () => {
      // A user helper such as the keychain one, which the sandbox could not reach.
      const userConfig = join(root, 'user.gitconfig');
      await writeFile(
        userConfig,
        '[credential]\n\thelper = "!f() { echo username=user; echo password=from-user-helper; }; f"\n'
      );
      const call = await gateway.open({ sessionId: 'darwin-github', callId: 'darwin-helper' }, { github: true });
      expect(call).not.toBeNull();
      const fill = (host: string) =>
        `printf 'protocol=https\\nhost=${host}\\n\\n' | GIT_CONFIG_GLOBAL=${userConfig} git credential fill | grep password=`;
      const launch = await launchCommand(`${fill('github.com')}; ${fill('gitlab.com')}`, [root], [], root, {
        sandboxed: true,
        network: call?.launch,
      });
      try {
        const env = await commandEnv(launch);
        const out = execFileSync(launch.executable, launch.args, { cwd: root, env, encoding: 'utf8' });
        expect(out.trim().split('\n')).toEqual([`password=${FAKE_TOKEN}`, 'password=from-user-helper']);
      } finally {
        await launch.cleanup();
        call?.release();
      }
    }, 60_000);

    it('keeps the token out of the proxy log and the warnings', async () => {
      const log = await readFile(join(dataDirectory, 'sandbox-network-log.jsonl'), 'utf8').catch(() => '');
      expect(log).not.toBe('');
      expect(log).not.toContain(FAKE_TOKEN);
      expect(warnings.join('\n')).not.toContain(FAKE_TOKEN);
    });
  });

  describe.skipIf(REAL_LOGIN === null)('with the real gh and GitHub', () => {
    let gateway: SandboxNetworkGateway;

    beforeAll(async () => {
      gateway = new SandboxNetworkGateway(
        {
          enabled: async () => true,
          effectiveAllowlist: async () => [{ host: 'github.com' }, { host: 'api.github.com' }],
        },
        dataDirectory,
        () => undefined,
        undefined,
        undefined,
        new GitHubTokenCache(async () => REAL_LOGIN)
      );
    });
    afterAll(async () => {
      await gateway.close();
    });

    it('runs gh api /rate_limit inside as the signed-in user', async () => {
      const reports: SandboxNetworkReport[] = [];
      const { result, sandboxRoute } = await approveAndRun(gateway, 'gh api /rate_limit --jq .rate.limit', reports);

      expect(sandboxRoute).toBe('proxy');
      // 60 is the signed-out limit; a signed-in call gets far more.
      expect(Number(/^(\d+)$/m.exec(result)?.[1])).toBeGreaterThan(60);
      expect(reports).toEqual([{ networkHosts: [{ host: 'api.github.com', allowed: true }] }]);
      expect(result).not.toContain(REAL_LOGIN?.token);
    }, 60_000);

    it.each([
      ['https', 'https://github.com/Bike4Mind/bike4mind.git'],
      ['ssh, rewritten to https', 'git@github.com:Bike4Mind/bike4mind.git'],
    ])(
      'runs git ls-remote inside against an %s remote',
      async (_kind, remote) => {
        const reports: SandboxNetworkReport[] = [];
        const { result, sandboxRoute } = await approveAndRun(gateway, `git ls-remote ${remote} HEAD`, reports);

        expect(sandboxRoute).toBe('proxy');
        expect(result).toMatch(/^[0-9a-f]{40}\tHEAD$/m);
        expect(reports).toEqual([{ networkHosts: [{ host: 'github.com', allowed: true }] }]);
      },
      60_000
    );
  });
});
