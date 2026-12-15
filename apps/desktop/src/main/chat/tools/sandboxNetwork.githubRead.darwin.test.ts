import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { commandEnv, launchCommand } from './commandLaunch';
import { GitHubTokenCache, type GitHubCredentials } from './githubToken';
import { sandboxAvailable } from './sandbox';
import { stopDenialStream } from './sandboxDenials';
import { GITHUB_PLACEHOLDER_TOKEN, SandboxNetworkGateway, type SandboxNetworkReport } from './sandboxNetwork';
import { bashExecute, shellApproval } from './shellTools';
import type { ToolContext } from './types';

vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: async () => process.env.PATH ?? '',
}));

/**
 * This Mac's own gh login, read from the account's real home (tests run with a temporary HOME). Opt-in, since it
 * reaches github.com, with read-only calls on the public project repository only:
 * `B4M_DARWIN_GITHUB=1 pnpm --filter @bike4mind/desktop exec vitest run <this file>`.
 * No check prints a result that could hold the login: they compare with booleans.
 */
async function realLogin(): Promise<GitHubCredentials | null> {
  if (process.env.B4M_DARWIN_GITHUB !== '1' || !sandboxAvailable()) return null;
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
const SESSION = 'darwin-github-read';

let root: string;
let dataDirectory: string;
let gateway: SandboxNetworkGateway;
let calls = 0;

const holdsLogin = (text: string): boolean => REAL_LOGIN !== null && text.includes(REAL_LOGIN.token);

async function approveAndRun(command: string, reports: SandboxNetworkReport[] = []) {
  calls += 1;
  const context: ToolContext = {
    roots: [root],
    workingDirectory: root,
    signal: new AbortController().signal,
    sessionId: SESSION,
    callId: `${SESSION}-${calls}`,
    shellSandbox: true,
    sandboxNetwork: gateway,
    reportSandboxNetwork: report => reports.push(report),
  };
  const prompt = await shellApproval('bash_execute', { command }, context);
  const result = await bashExecute.run({ command, timeout: 60_000 }, context);
  return { result, prompt };
}

describe.skipIf(REAL_LOGIN === null)('the GitHub read grant with the real gh and GitHub', () => {
  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-github-read-')));
    dataDirectory = await mkdtemp(join(tmpdir(), 'b4m-github-read-data-'));
    execFileSync('git', ['init', '-q', root]);
    execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://github.com/Bike4Mind/bike4mind.git']);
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
    gateway.fixChatScope(SESSION, root);
  });
  afterAll(async () => {
    stopDenialStream();
    await gateway.close();
    await rm(root, { recursive: true, force: true });
    await rm(dataDirectory, { recursive: true, force: true });
  });

  it('runs gh pr view piped to jq inside, with real data and the login attached', async () => {
    const reports: SandboxNetworkReport[] = [];
    const { result, prompt } = await approveAndRun('gh pr view 10404 --json number,title | jq -r .number', reports);

    expect(prompt.githubGrant).toBe('read');
    expect(/^10404$/m.test(result)).toBe(true);
    expect(holdsLogin(result) || holdsLogin(JSON.stringify(reports))).toBe(false);
    expect(reports).toHaveLength(1);
    expect(reports[0]?.fallback).toBeUndefined();
    expect(reports[0]?.github?.requests.length).toBeGreaterThan(0);
    expect(reports[0]?.github?.requests.every(request => request.attached && request.status === 200)).toBe(true);
  }, 90_000);

  it('runs several gh reads in one call inside, and keeps a loop of them on the route it has today', async () => {
    const reports: SandboxNetworkReport[] = [];
    const { result, prompt } = await approveAndRun(
      'gh issue view 10397 --json number --jq .number && gh issue view 10400 --json number --jq .number',
      reports
    );

    expect(prompt.githubGrant).toBe('read');
    expect(result.match(/^(10397|10400)$/gm)).toEqual(['10397', '10400']);
    expect(reports[0]?.fallback).toBeUndefined();

    // Approval only: the loop is not run.
    const loop = 'for n in 10397 10400; do gh issue view $n --json number --jq .number; done';
    const context: ToolContext = {
      roots: [root],
      workingDirectory: root,
      signal: new AbortController().signal,
      sessionId: SESSION,
      callId: `${SESSION}-loop`,
      shellSandbox: true,
      sandboxNetwork: gateway,
    };
    expect((await shellApproval('bash_execute', { command: loop }, context)).githubGrant).toBeUndefined();
  }, 90_000);

  it('answers as the signed-in user: the repository response carries its permissions', async () => {
    const { result, prompt } = await approveAndRun('gh api repos/Bike4Mind/bike4mind --jq ".permissions != null"');

    expect(prompt.githubGrant).toBe('read');
    // GitHub sends `permissions` only to a signed-in caller.
    expect(/^true$/m.test(result)).toBe(true);
  }, 90_000);

  it('withholds the login from a repository the remote names only after the chat started, and runs again outside', async () => {
    // The scope was fixed at chat start; a remote changed later does not extend it.
    execFileSync('git', ['-C', root, 'remote', 'set-url', 'origin', 'https://github.com/cli/cli.git']);
    try {
      const reports: SandboxNetworkReport[] = [];
      const { result, prompt } = await approveAndRun('gh repo view --json name --jq .name', reports);

      expect(prompt.githubGrant).toBe('read');
      expect(reports[0]?.fallback).toBe('login-withheld');
      expect(reports[0]?.github?.requests.some(request => request.reason === 'out-of-scope' && !request.attached)).toBe(
        true
      );
      // It ran again outside, where tests have a temporary HOME and so a signed-out gh; inside, gh would have the
      // placeholder and never ask to sign in.
      expect(result.includes('gh auth login')).toBe(true);
    } finally {
      execFileSync('git', ['-C', root, 'remote', 'set-url', 'origin', 'https://github.com/Bike4Mind/bike4mind.git']);
    }
  }, 90_000);

  it('keeps a gh write on the login route it has today', async () => {
    const context: ToolContext = {
      roots: [root],
      workingDirectory: root,
      signal: new AbortController().signal,
      sessionId: SESSION,
      callId: `${SESSION}-write`,
      shellSandbox: true,
      sandboxNetwork: gateway,
    };
    // Approval only: the comment is never sent.
    const prompt = await shellApproval('bash_execute', { command: 'gh pr comment 10404 --body hi' }, context);

    expect(prompt.githubGrant).toBeUndefined();
  });

  it('shows the call only the placeholder: gh auth token, the environment and a gh with an unwritable config', async () => {
    const call = await gateway.open(
      { sessionId: SESSION, callId: `${SESSION}-env` },
      { grant: 'read', writable: [root] }
    );
    if (!call) throw new Error('no read-grant call');
    try {
      const configDirectory = call.launch.env.GH_CONFIG_DIR ?? '';
      const launch = await launchCommand(
        `gh auth token; env; touch "${configDirectory}/written" 2>/dev/null && echo config-written; ` +
          'gh api repos/Bike4Mind/bike4mind --jq .full_name',
        [root],
        [],
        root,
        { sandboxed: true, network: call.launch }
      );
      const env = await commandEnv(launch);
      const out = await new Promise<string>(resolve =>
        execFile(launch.executable, launch.args, { cwd: root, env, timeout: 60_000 }, (_error, stdout, stderr) =>
          resolve(`${String(stdout)}\n${String(stderr)}`)
        )
      );
      await launch.cleanup();

      expect(holdsLogin(out)).toBe(false);
      expect(out.includes(GITHUB_PLACEHOLDER_TOKEN)).toBe(true);
      expect(out.includes('config-written')).toBe(false);
      expect(/^Bike4Mind\/bike4mind$/m.test(out)).toBe(true);
    } finally {
      call.release();
    }
  }, 90_000);
});
