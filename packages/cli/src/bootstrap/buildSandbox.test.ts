import { describe, it, expect, vi, beforeEach } from 'vitest';

let runtimePlatform = 'linux';
let runtimeMissing = false;

// A runtime that is "available" so buildSandbox enters the network branch.
vi.mock('../sandbox/runtime/SandboxRuntimeAdapter.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../sandbox/runtime/SandboxRuntimeAdapter.js')>();
  return {
    ...actual,
    createSandboxRuntime: async () =>
      runtimeMissing
        ? null
        : {
            platform: runtimePlatform,
            name: 'mock-runtime',
            isAvailable: () => true,
            wrapCommand: () => ({ executable: 'sh', args: [], env: {}, commandString: '', cleanupPaths: [] }),
          },
  };
});

// Whether the mock proxy's start() actually brings it up. Toggled per test so we
// can exercise BOTH the fail-closed branch (start no-ops, isRunning stays false)
// and the happy branch (start succeeds, isRunning true -> "filtering on port N").
let proxyStarts = false;
let proxyOptions: unknown;

vi.mock('../sandbox/proxy/ProxyManager.js', () => ({
  ProxyManager: class {
    constructor(_config: unknown, options: unknown) {
      proxyOptions = options;
    }
    private running = false;
    setEnabled = vi.fn();
    start = vi.fn(async () => {
      if (proxyStarts) this.running = true;
    });
    stop = vi.fn(async () => {
      this.running = false;
    });
    isRunning = () => this.running;
    getPort = () => (this.running ? 8080 : null);
    getProxyEnv = () => ({});
    addAllowedDomain = vi.fn();
    getAllowedDomains = () => [];
    onEvent = vi.fn(() => () => {});
  },
}));

import { buildSandbox } from './buildSandbox.js';
import { DEFAULT_SANDBOX_CONFIG } from '../sandbox/types.js';

function networkEnabledConfig() {
  return {
    sandbox: {
      ...DEFAULT_SANDBOX_CONFIG,
      enabled: true,
      mode: 'auto-allow',
      network: { ...DEFAULT_SANDBOX_CONFIG.network, enabled: true },
    },
  } as never;
}

async function run(info: (line: string) => void, warn: (line: string) => void, config = networkEnabledConfig()) {
  return buildSandbox({
    config,
    sessionId: 'sess-1',
    permissionManager: { setSandboxState: vi.fn() } as never,
    checkpointStore: { init: vi.fn().mockResolvedValue(undefined) } as never,
    log: { info, warn },
  });
}

describe('buildSandbox network branch', () => {
  beforeEach(() => {
    proxyStarts = false;
    runtimePlatform = 'linux';
    runtimeMissing = false;
  });

  it.each([
    ['linux', true],
    ['darwin', false],
  ])('asks for the proxy unix socket only on Linux (%s)', async (platform, unixSocket) => {
    runtimePlatform = platform;
    await run(vi.fn(), vi.fn());
    expect(proxyOptions).toEqual({ unixSocket });
  });

  it('warns and forces network off when the proxy will not start', async () => {
    proxyStarts = false;
    const info = vi.fn();
    const warn = vi.fn();

    const { sandboxOrchestrator } = await run(info, warn);

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('proxy failed to start'));
    expect(sandboxOrchestrator.getConfig().network.enabled).toBe(false);
    // Nothing was routed to stdout-style info claiming the proxy is filtering.
    expect(info).not.toHaveBeenCalledWith(expect.stringContaining('Network proxy: filtering'));
  });

  it('reports the filtering port and keeps network on when the proxy starts', async () => {
    proxyStarts = true;
    const info = vi.fn();
    const warn = vi.fn();

    const { sandboxOrchestrator } = await run(info, warn);

    expect(info).toHaveBeenCalledWith(expect.stringContaining('Network proxy: filtering on port 8080'));
    expect(sandboxOrchestrator.getConfig().network.enabled).toBe(true);
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('proxy failed to start'));
  });
});

describe('buildSandbox without a runtime', () => {
  beforeEach(() => {
    runtimeMissing = true;
  });

  const configWith = (allowUnsandboxedCommands: boolean) =>
    ({
      sandbox: { ...DEFAULT_SANDBOX_CONFIG, enabled: true, mode: 'auto-allow', allowUnsandboxedCommands },
    }) as never;

  it('warns that commands will be refused when unsandboxed commands are off', async () => {
    const warn = vi.fn();
    await run(vi.fn(), warn, configWith(false));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Commands will be refused'));
  });

  it('does not warn about refusal when unsandboxed commands are allowed', async () => {
    const warn = vi.fn();
    await run(vi.fn(), warn, configWith(true));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('runtime not available'));
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('Commands will be refused'));
  });
});
