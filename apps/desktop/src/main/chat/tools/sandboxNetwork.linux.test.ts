import { execFileSync, spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { commandEnv, launchCommand } from './commandLaunch';
import { sandboxAvailable } from './sandbox';
import { socatPath } from './sandboxBubblewrap';
import { platformProxyBridge, SandboxNetworkGateway, type SandboxNetworkReport } from './sandboxNetwork';
import { startSandboxProxy, type SandboxProxyOptions } from './sandboxProxy';
import { bashExecute, shellApproval } from './shellTools';
import type { ToolContext } from './types';

vi.mock('./userPath', async importOriginal => ({
  ...(await importOriginal<typeof import('./userPath')>()),
  resolveLoginShellVariables: async () => ({}),
  resolveUserPath: async () => process.env.PATH ?? '',
}));

const UPSTREAM_BODY = 'hello from upstream';

let root: string;
let dataDirectory: string;
let upstream: http.Server;
let upstreamPort: number;
let gateway: SandboxNetworkGateway;
let reports: SandboxNetworkReport[];
let calls = 0;

/** Runs `launch` and returns its stdout; the exit status is the command's own business. */
async function runLaunch(launch: Awaited<ReturnType<typeof launchCommand>>, cwd: string): Promise<string> {
  const env = await commandEnv(launch);
  try {
    return await new Promise<string>((resolve, reject) => {
      const child = spawn(launch.executable, launch.args, { cwd, env });
      let out = '';
      child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
      child.on('error', reject);
      child.on('close', () => resolve(out));
    });
  } finally {
    await launch.cleanup();
  }
}

function contextFor(): ToolContext {
  calls += 1;
  return {
    roots: [root],
    workingDirectory: root,
    signal: new AbortController().signal,
    sessionId: 'linux-proxy',
    callId: `linux-call-${calls}`,
    shellSandbox: true,
    sandboxNetwork: gateway,
    reportSandboxNetwork: report => reports.push(report),
  };
}

async function approveAndRun(command: string): Promise<string> {
  const context = contextFor();
  await shellApproval('bash_execute', { command }, context);
  return bashExecute.run({ command, timeout: 30_000 }, context);
}

const runnable = process.platform === 'linux' && sandboxAvailable() && socatPath() !== null;

describe.skipIf(!runnable)('network inside the Linux sandbox through the proxy', () => {
  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-proxy-linux-')));
    dataDirectory = await mkdtemp(join(tmpdir(), 'b4m-proxy-linux-data-'));
    execFileSync('git', ['init', '-q', root]);
    upstream = http.createServer((_request, response) => response.end(`${UPSTREAM_BODY}\n`));
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', () => resolve()));
    upstreamPort = (upstream.address() as { port: number }).port;
    // A listed name resolves to a public address (so the private-range rule passes) and is dialled at the local
    // server, so the test needs no internet; everything between curl and the proxy is the real route.
    const start = (options: SandboxProxyOptions) =>
      startSandboxProxy({
        ...options,
        resolveHost: async () => ['93.184.216.34'],
        redirectDial: () => ({ address: '127.0.0.1', port: upstreamPort }),
      });
    gateway = new SandboxNetworkGateway(
      { enabled: async () => true, effectiveAllowlist: async () => [{ host: 'allowed.test', allowPlainHttp: true }] },
      dataDirectory,
      () => undefined,
      start,
      undefined,
      undefined,
      platformProxyBridge()
    );
  });
  afterAll(async () => {
    await gateway.close();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
    await rm(dataDirectory, { recursive: true, force: true });
  });

  it('lets a proxied curl reach a listed host from inside the sandbox', async () => {
    reports = [];
    const result = await approveAndRun('curl -sf http://allowed.test/');

    expect(result).toContain(UPSTREAM_BODY);
    expect(reports).toEqual([{ networkHosts: [{ host: 'allowed.test', allowed: true }] }]);
  }, 30_000);

  it('runs a call to a refused host again outside the sandbox, with no card and one result', async () => {
    reports = [];
    // Inside, curl is refused; outside (no proxy marker) the same call takes the other branch.
    const result = await approveAndRun(
      'if [ -n "$B4M_DESKTOP_SANDBOX_NETWORK" ]; then curl -sf http://refused.test/; else echo ran-outside; fi'
    );

    expect(result).toContain('ran-outside');
    expect(result).not.toContain('unsandboxed');
    expect(reports).toEqual([{ networkHosts: [{ host: 'refused.test', allowed: false }], fallback: 'refused' }]);
  }, 30_000);

  it('keeps raw sockets closed for a proxied launch, to the internet and to the host loopback alike', async () => {
    const call = await gateway.open({ sessionId: 'linux-proxy', callId: 'linux-raw' });
    expect(call).not.toBeNull();
    try {
      const launch = await launchCommand(
        `curl --noproxy '*' -s -m 3 -o /dev/null http://93.184.216.34/; echo "external=$?"; ` +
          `curl --noproxy '*' -s -m 3 -o /dev/null http://127.0.0.1:${upstreamPort}/; echo "host-loopback=$?"`,
        [root],
        [],
        root,
        { sandboxed: true, network: call?.launch }
      );
      const out = await runLaunch(launch, root);
      expect(out).toMatch(/external=[1-9]/);
      expect(out).toMatch(/host-loopback=[1-9]/);
    } finally {
      call?.release();
    }
  }, 30_000);

  it('gives a call with no proxy no route to the internet, and nothing listening where the proxy was', async () => {
    const call = await gateway.open({ sessionId: 'linux-proxy', callId: 'linux-none' });
    const port = new URL(call?.launch.env.HTTPS_PROXY ?? '').port;
    try {
      const launch = await launchCommand(
        `curl --noproxy '*' -s -m 3 -o /dev/null http://93.184.216.34/; echo "external=$?"; ` +
          `curl -s -m 3 -o /dev/null --proxy http://127.0.0.1:${port} http://allowed.test/; echo "proxy=$?"`,
        [root],
        [],
        root,
        { sandboxed: true }
      );
      const out = await runLaunch(launch, root);
      expect(out).toMatch(/external=[1-9]/);
      expect(out).toMatch(/proxy=[1-9]/);
    } finally {
      call?.release();
    }
  }, 30_000);

  it('writes inside the granted folder and refuses a write outside it', async () => {
    const launch = await launchCommand(
      `touch ${root}/inside && echo "inside=ok"; touch /usr/b4m-outside 2>/dev/null; echo "outside=$?"`,
      [root],
      [],
      root,
      { sandboxed: true }
    );

    const out = await runLaunch(launch, root);

    expect(out).toContain('inside=ok');
    expect(out).toMatch(/outside=[1-9]/);
  }, 30_000);
});
