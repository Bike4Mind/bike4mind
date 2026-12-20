import { describe, it, expect, vi } from 'vitest';
import { SandboxOrchestrator } from './SandboxOrchestrator.js';
import os from 'os';
import { DEFAULT_SANDBOX_CONFIG } from './types.js';
import type { SandboxConfig, SandboxViolation } from './types.js';
import type { SandboxRuntime, WrapCommandOptions } from './runtime/SandboxRuntimeAdapter.js';
import type { ProxyManager } from './proxy/ProxyManager.js';
import type { ViolationLogStore } from './logging/ViolationLogStore.js';

/** Create a mock SandboxRuntime */
function createMockRuntime(available = true): SandboxRuntime {
  return {
    platform: 'darwin',
    name: 'mock-seatbelt',
    isAvailable: () => available,
    wrapCommand: (options: WrapCommandOptions) => ({
      executable: 'sandbox-exec',
      args: ['-f', '/tmp/profile.sb', 'bash', '-c', options.command],
      env: {},
      commandString: `sandbox-exec -f /tmp/profile.sb bash -c '${options.command}'`,
      cleanupPaths: ['/tmp/profile.sb'],
    }),
  };
}

function enabledConfig(overrides?: Partial<SandboxConfig>): SandboxConfig {
  return {
    ...DEFAULT_SANDBOX_CONFIG,
    enabled: true,
    mode: 'auto-allow',
    ...overrides,
  };
}

/** Create a mock ProxyManager */
function createMockProxyManager(running: boolean, port: number | null, socketPath: string | null = null): ProxyManager {
  const env =
    running && port ? { HTTP_PROXY: `http://127.0.0.1:${port}`, HTTPS_PROXY: `http://127.0.0.1:${port}` } : {};
  return {
    start: vi.fn(),
    stop: vi.fn(),
    setEnabled: vi.fn(),
    getProxyEnv: () => env,
    addAllowedDomain: vi.fn(),
    getAllowedDomains: () => [],
    isRunning: () => running,
    getPort: () => port,
    getSocketPath: () => socketPath,
    onEvent: vi.fn(() => () => {}),
  } as unknown as ProxyManager;
}

/**
 * A ProxyManager stub that models the real start/stop/setEnabled/isRunning state
 * machine: start() only runs the proxy when enabled and not asked to fail. Lets a
 * test exercise the real off->on transition where F1 (unfiltered egress with no
 * proxy) lived.
 */
function createStatefulProxyManager(opts?: { failStart?: boolean }): ProxyManager {
  let enabled = false;
  let running = false;
  return {
    setEnabled: vi.fn((v: boolean) => {
      enabled = v;
    }),
    start: vi.fn(async () => {
      if (enabled && !opts?.failStart) running = true;
    }),
    stop: vi.fn(async () => {
      running = false;
    }),
    isRunning: () => running,
    getPort: () => (running ? 8888 : null),
    getProxyEnv: () => (running ? { HTTP_PROXY: 'http://127.0.0.1:8888' } : {}),
    getSocketPath: () => null,
    addAllowedDomain: vi.fn(),
    getAllowedDomains: () => [],
    onEvent: vi.fn(() => () => {}),
  } as unknown as ProxyManager;
}

describe('SandboxOrchestrator', () => {
  describe('shouldSandbox', () => {
    it('returns unsandboxed when sandbox is disabled', () => {
      const orchestrator = new SandboxOrchestrator(DEFAULT_SANDBOX_CONFIG, createMockRuntime());
      const decision = orchestrator.shouldSandbox('ls -la', '/tmp');
      expect(decision.type).toBe('unsandboxed');
    });

    it('returns unsandboxed when mode is disabled', () => {
      const config = enabledConfig({ mode: 'disabled', enabled: false });
      const orchestrator = new SandboxOrchestrator(config, createMockRuntime());
      const decision = orchestrator.shouldSandbox('ls -la', '/tmp');
      expect(decision.type).toBe('unsandboxed');
    });

    it('returns sandbox decision when enabled and available', () => {
      const orchestrator = new SandboxOrchestrator(enabledConfig(), createMockRuntime());
      const decision = orchestrator.shouldSandbox('ls -la', '/tmp');
      expect(decision.type).toBe('sandbox');
      if (decision.type === 'sandbox') {
        expect(decision.wrappedCommand.executable).toBe('sandbox-exec');
        expect(decision.wrappedCommand.commandString).toContain('ls -la');
      }
    });

    it('returns unsandboxed for excluded commands', () => {
      const config = enabledConfig({ excludedCommands: ['docker', 'watchman'] });
      const orchestrator = new SandboxOrchestrator(config, createMockRuntime());

      const decision = orchestrator.shouldSandbox('docker compose up', '/tmp');
      expect(decision.type).toBe('unsandboxed');
      if (decision.type === 'unsandboxed') {
        expect(decision.requiresPermission).toBe(true);
        expect(decision.reason).toContain('docker');
      }
    });

    it('returns unsandboxed when runtime is null and allowUnsandboxedCommands is true', () => {
      const orchestrator = new SandboxOrchestrator(enabledConfig({ allowUnsandboxedCommands: true }), null);
      const decision = orchestrator.shouldSandbox('ls -la', '/tmp');
      expect(decision.type).toBe('unsandboxed');
      if (decision.type === 'unsandboxed') {
        expect(decision.reason).toContain('not available');
      }
    });

    it('blocks when runtime is null and allowUnsandboxedCommands is false', () => {
      const orchestrator = new SandboxOrchestrator(enabledConfig({ allowUnsandboxedCommands: false }), null);
      const decision = orchestrator.shouldSandbox('ls -la', '/tmp');
      expect(decision.type).toBe('blocked');
      if (decision.type === 'blocked') {
        expect(decision.reason).toContain('no sandbox runtime is available');
        expect(decision.reason).toContain('unsandboxed commands are not allowed');
        expect(decision.reason).toContain('allowUnsandboxedCommands');
      }
    });

    it('still sandboxes when a runtime is present and allowUnsandboxedCommands is false', () => {
      const orchestrator = new SandboxOrchestrator(
        enabledConfig({ allowUnsandboxedCommands: false }),
        createMockRuntime()
      );
      const decision = orchestrator.shouldSandbox('ls -la', '/tmp');
      expect(decision.type).toBe('sandbox');
    });

    it('leaves a disabled sandbox unsandboxed without a runtime, whatever allowUnsandboxedCommands says', () => {
      const config = enabledConfig({ mode: 'disabled', enabled: false, allowUnsandboxedCommands: false });
      const orchestrator = new SandboxOrchestrator(config, null);
      expect(orchestrator.shouldSandbox('ls -la', '/tmp').type).toBe('unsandboxed');
    });

    it('handles commands with env var prefixes', () => {
      const config = enabledConfig({ excludedCommands: ['docker'] });
      const orchestrator = new SandboxOrchestrator(config, createMockRuntime());
      const decision = orchestrator.shouldSandbox('COMPOSE_PROJECT_NAME=test docker compose up', '/tmp');
      expect(decision.type).toBe('unsandboxed');
    });

    it('handles commands with full paths', () => {
      const config = enabledConfig({ excludedCommands: ['docker'] });
      const orchestrator = new SandboxOrchestrator(config, createMockRuntime());
      const decision = orchestrator.shouldSandbox('/usr/bin/docker ps', '/tmp');
      expect(decision.type).toBe('unsandboxed');
    });

    it('blocks excluded commands when allowUnsandboxedCommands is false', () => {
      const config = enabledConfig({
        excludedCommands: ['docker', 'watchman'],
        allowUnsandboxedCommands: false,
      });
      const orchestrator = new SandboxOrchestrator(config, createMockRuntime());

      const decision = orchestrator.shouldSandbox('docker compose up', '/tmp');
      expect(decision.type).toBe('blocked');
      if (decision.type === 'blocked') {
        expect(decision.reason).toContain('docker');
        expect(decision.reason).toContain('unsandboxed commands are not allowed');
      }
    });

    it('allows excluded commands unsandboxed when allowUnsandboxedCommands is true', () => {
      const config = enabledConfig({
        excludedCommands: ['docker'],
        allowUnsandboxedCommands: true,
      });
      const orchestrator = new SandboxOrchestrator(config, createMockRuntime());

      const decision = orchestrator.shouldSandbox('docker ps', '/tmp');
      expect(decision.type).toBe('unsandboxed');
      if (decision.type === 'unsandboxed') {
        expect(decision.requiresPermission).toBe(true);
      }
    });
  });

  describe('filesystem defaults', () => {
    it.each(['~/.npmrc', `${os.homedir()}/.npmrc`, '$HOME/.docker/config.json', '$HOME/.config/gh/../gh/hosts.yml'])(
      'removes a saved allow for denied credential alias %s',
      allowedPath => {
        const saved = enabledConfig({
          filesystem: {
            writeOnlyToWorkingDir: true,
            allowedReadPaths: [allowedPath, '$HOME/.gitconfig'],
            deniedPaths: [],
          },
        });
        const { filesystem } = new SandboxOrchestrator(saved, createMockRuntime()).getConfig();
        expect(filesystem.allowedReadPaths).toEqual(['$HOME/.gitconfig']);
        expect(saved.filesystem.allowedReadPaths).toContain(allowedPath);
      }
    );

    it('enforces default denies on a saved config carrying older arrays', () => {
      const saved = enabledConfig({
        filesystem: {
          writeOnlyToWorkingDir: true,
          allowedReadPaths: ['$HOME/.gitconfig', '$HOME/.npmrc'],
          deniedPaths: ['$HOME/.ssh', '/custom'],
        },
      });
      const { filesystem } = new SandboxOrchestrator(saved, createMockRuntime()).getConfig();
      expect(filesystem.deniedPaths).toEqual(expect.arrayContaining(DEFAULT_SANDBOX_CONFIG.filesystem.deniedPaths));
      expect(filesystem.deniedPaths).toContain('/custom');
      expect(filesystem.allowedReadPaths).toEqual(['$HOME/.gitconfig']);
    });
  });

  describe('mode management', () => {
    it('returns current mode', () => {
      const orchestrator = new SandboxOrchestrator(enabledConfig({ mode: 'permissions' }), createMockRuntime());
      expect(orchestrator.getMode()).toBe('permissions');
    });

    it('sets mode and updates enabled flag', () => {
      const orchestrator = new SandboxOrchestrator(DEFAULT_SANDBOX_CONFIG, createMockRuntime());
      expect(orchestrator.getMode()).toBe('disabled');

      orchestrator.setMode('auto-allow');
      expect(orchestrator.getMode()).toBe('auto-allow');
      expect(orchestrator.getConfig().enabled).toBe(true);

      orchestrator.setMode('disabled');
      expect(orchestrator.getMode()).toBe('disabled');
      expect(orchestrator.getConfig().enabled).toBe(false);
    });
  });

  describe('isAvailable', () => {
    it('returns true when runtime is available', () => {
      const orchestrator = new SandboxOrchestrator(DEFAULT_SANDBOX_CONFIG, createMockRuntime(true));
      expect(orchestrator.isAvailable()).toBe(true);
    });

    it('returns false when runtime is null', () => {
      const orchestrator = new SandboxOrchestrator(DEFAULT_SANDBOX_CONFIG, null);
      expect(orchestrator.isAvailable()).toBe(false);
    });

    it('returns false when runtime is not available', () => {
      const orchestrator = new SandboxOrchestrator(DEFAULT_SANDBOX_CONFIG, createMockRuntime(false));
      expect(orchestrator.isAvailable()).toBe(false);
    });
  });

  describe('isActive', () => {
    it('returns true when enabled, mode set, and runtime available', () => {
      const orchestrator = new SandboxOrchestrator(enabledConfig(), createMockRuntime());
      expect(orchestrator.isActive()).toBe(true);
    });

    it('returns false when disabled', () => {
      const orchestrator = new SandboxOrchestrator(DEFAULT_SANDBOX_CONFIG, createMockRuntime());
      expect(orchestrator.isActive()).toBe(false);
    });

    it('returns false when runtime not available', () => {
      const orchestrator = new SandboxOrchestrator(enabledConfig(), null);
      expect(orchestrator.isActive()).toBe(false);
    });
  });

  describe('getStatus', () => {
    it('returns full status information', () => {
      const orchestrator = new SandboxOrchestrator(enabledConfig(), createMockRuntime());
      const status = orchestrator.getStatus();

      expect(status.mode).toBe('auto-allow');
      expect(status.enabled).toBe(true);
      expect(status.platform).toBe('darwin');
      expect(status.runtimeAvailable).toBe(true);
      expect(status.runtimeName).toBe('mock-seatbelt');
      expect(status.config).toEqual(enabledConfig());
    });

    it('returns null platform when no runtime', () => {
      const orchestrator = new SandboxOrchestrator(DEFAULT_SANDBOX_CONFIG, null);
      const status = orchestrator.getStatus();
      expect(status.platform).toBeNull();
      expect(status.runtimeName).toBeNull();
      expect(status.runtimeAvailable).toBe(false);
    });

    it('includes proxy status when proxy is running', () => {
      const mockProxy = createMockProxyManager(true, 9999);
      const orchestrator = new SandboxOrchestrator(enabledConfig(), createMockRuntime(), mockProxy);
      const status = orchestrator.getStatus();
      expect(status.proxyRunning).toBe(true);
      expect(status.proxyPort).toBe(9999);
    });

    it('includes proxy status when proxy is not running', () => {
      const mockProxy = createMockProxyManager(false, null);
      const orchestrator = new SandboxOrchestrator(enabledConfig(), createMockRuntime(), mockProxy);
      const status = orchestrator.getStatus();
      expect(status.proxyRunning).toBe(false);
      expect(status.proxyPort).toBeNull();
    });

    it('includes proxy status when no proxy manager', () => {
      const orchestrator = new SandboxOrchestrator(enabledConfig(), createMockRuntime());
      const status = orchestrator.getStatus();
      expect(status.proxyRunning).toBe(false);
      expect(status.proxyPort).toBeNull();
    });
  });

  describe('proxy integration', () => {
    it('injects proxy env vars into wrapped command', () => {
      const mockProxy = createMockProxyManager(true, 8888);
      const mockRuntime = createMockRuntime();
      const wrapSpy = vi.spyOn(mockRuntime, 'wrapCommand');

      const orchestrator = new SandboxOrchestrator(enabledConfig(), mockRuntime, mockProxy);
      orchestrator.shouldSandbox('curl https://example.com', '/tmp');

      expect(wrapSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          env: {
            HTTP_PROXY: 'http://127.0.0.1:8888',
            HTTPS_PROXY: 'http://127.0.0.1:8888',
          },
        })
      );
    });

    it('passes empty env when proxy is not running', () => {
      const mockProxy = createMockProxyManager(false, null);
      const mockRuntime = createMockRuntime();
      const wrapSpy = vi.spyOn(mockRuntime, 'wrapCommand');

      const orchestrator = new SandboxOrchestrator(enabledConfig(), mockRuntime, mockProxy);
      orchestrator.shouldSandbox('curl https://example.com', '/tmp');

      expect(wrapSpy).toHaveBeenCalledWith(expect.objectContaining({ env: {} }));
    });

    it('getProxyManager returns the proxy manager', () => {
      const mockProxy = createMockProxyManager(true, 8888);
      const orchestrator = new SandboxOrchestrator(enabledConfig(), createMockRuntime(), mockProxy);
      expect(orchestrator.getProxyManager()).toBe(mockProxy);
    });

    it('addAllowedDomain keeps config and proxy in lockstep so a later save persists the grant', () => {
      const proxy = createStatefulProxyManager();
      const orchestrator = new SandboxOrchestrator(enabledConfig(), createMockRuntime(), proxy);

      orchestrator.addAllowedDomain('example.org');

      // The config (what getConfig/saveSandboxConfig read) must carry the new domain,
      // not just the live proxy - otherwise /sandbox:network would persist a stale list.
      expect(orchestrator.getConfig().network.allowedDomains).toContain('example.org');
      expect(proxy.addAllowedDomain).toHaveBeenCalledWith('example.org');

      // Idempotent: trusting the same domain twice does not duplicate it in config.
      orchestrator.addAllowedDomain('example.org');
      expect(orchestrator.getConfig().network.allowedDomains.filter(d => d === 'example.org')).toHaveLength(1);
    });
  });

  describe('network gating', () => {
    it('passes networkEnabled: false under the default (fail-closed) config', () => {
      const mockRuntime = createMockRuntime();
      const wrapSpy = vi.spyOn(mockRuntime, 'wrapCommand');
      const orchestrator = new SandboxOrchestrator(enabledConfig(), mockRuntime);

      orchestrator.shouldSandbox('curl https://example.com', '/tmp');

      expect(wrapSpy).toHaveBeenCalledWith(expect.objectContaining({ networkEnabled: false }));
    });

    it('gates networkEnabled on a running proxy - a set flag alone never grants egress', () => {
      // The stale-flag case (network.enabled true, no running proxy) is exactly the
      // bypass /sandbox:disable and /sandbox:mode could leave behind. The choke-point
      // guard in shouldSandbox must fail closed regardless of the flag.
      const mockRuntime = createMockRuntime();
      const wrapSpy = vi.spyOn(mockRuntime, 'wrapCommand');
      const config = enabledConfig({ network: { ...DEFAULT_SANDBOX_CONFIG.network, enabled: true } });
      const orchestrator = new SandboxOrchestrator(config, mockRuntime, createMockProxyManager(false, null));

      orchestrator.shouldSandbox('curl https://example.com', '/tmp');

      expect(wrapSpy).toHaveBeenCalledWith(expect.objectContaining({ networkEnabled: false }));
    });

    it('passes networkEnabled: true only when the flag is set AND a proxy is running', () => {
      const mockRuntime = createMockRuntime();
      const wrapSpy = vi.spyOn(mockRuntime, 'wrapCommand');
      const config = enabledConfig({ network: { ...DEFAULT_SANDBOX_CONFIG.network, enabled: true } });
      const orchestrator = new SandboxOrchestrator(config, mockRuntime, createMockProxyManager(true, 8888));

      orchestrator.shouldSandbox('curl https://example.com', '/tmp');

      expect(wrapSpy).toHaveBeenCalledWith(expect.objectContaining({ networkEnabled: true, proxyPort: 8888 }));
    });

    it('omits the proxy port when network is not granted', () => {
      const mockRuntime = createMockRuntime();
      const wrapSpy = vi.spyOn(mockRuntime, 'wrapCommand');
      const orchestrator = new SandboxOrchestrator(enabledConfig(), mockRuntime, createMockProxyManager(true, 8888));

      orchestrator.shouldSandbox('curl https://example.com', '/tmp');

      expect(wrapSpy.mock.calls[0][0]).not.toHaveProperty('proxyPort');
      expect(wrapSpy).toHaveBeenCalledWith(expect.objectContaining({ networkEnabled: false }));
    });

    it('fails closed when a running proxy reports no port', () => {
      const mockRuntime = createMockRuntime();
      const wrapSpy = vi.spyOn(mockRuntime, 'wrapCommand');
      const config = enabledConfig({ network: { ...DEFAULT_SANDBOX_CONFIG.network, enabled: true } });
      const orchestrator = new SandboxOrchestrator(config, mockRuntime, createMockProxyManager(true, null));

      orchestrator.shouldSandbox('curl https://example.com', '/tmp');

      expect(wrapSpy.mock.calls[0][0]).not.toHaveProperty('proxyPort');
      expect(wrapSpy).toHaveBeenCalledWith(expect.objectContaining({ networkEnabled: false }));
    });
  });

  describe('command wrapping inputs', () => {
    it('blocks when the working directory validator rejects cwd', () => {
      const mockRuntime = createMockRuntime();
      const wrapSpy = vi.spyOn(mockRuntime, 'wrapCommand');
      const orchestrator = new SandboxOrchestrator(enabledConfig(), mockRuntime);

      const decision = orchestrator.shouldSandbox('ls', '/elsewhere', () => 'outside the workspace');

      expect(decision).toEqual({ type: 'blocked', reason: 'outside the workspace' });
      expect(wrapSpy).not.toHaveBeenCalled();
    });

    it.each([
      ['/etc/seccomp.bpf', { seccompProfile: '/etc/seccomp.bpf' }],
      [undefined, {}],
    ])('passes the Linux seccomp profile %s only when configured', (seccompProfile, expected) => {
      const mockRuntime = { ...createMockRuntime(), platform: 'linux' as const };
      const wrapSpy = vi.spyOn(mockRuntime, 'wrapCommand');
      const config = enabledConfig({
        platform: {
          ...DEFAULT_SANDBOX_CONFIG.platform,
          linux: { ...DEFAULT_SANDBOX_CONFIG.platform.linux, seccompProfile },
        },
      });
      const orchestrator = new SandboxOrchestrator(config, mockRuntime);

      orchestrator.shouldSandbox('ls', '/tmp');

      if (seccompProfile) expect(wrapSpy).toHaveBeenCalledWith(expect.objectContaining(expected));
      else expect(wrapSpy.mock.calls[0][0]).not.toHaveProperty('seccompProfile');
    });

    it.each(['   ', 'tools/'])('sandboxes an unusual command %j without throwing', command => {
      const orchestrator = new SandboxOrchestrator(enabledConfig(), createMockRuntime());
      expect(orchestrator.shouldSandbox(command, '/tmp').type).toBe('sandbox');
    });
  });

  describe('proxy socket wiring', () => {
    const networkConfig = () => enabledConfig({ network: { ...DEFAULT_SANDBOX_CONFIG.network, enabled: true } });

    it('passes the proxy socket alongside the port when network is granted', () => {
      const mockRuntime = createMockRuntime();
      const wrapSpy = vi.spyOn(mockRuntime, 'wrapCommand');
      const proxy = createMockProxyManager(true, 8888, '/tmp/b4m-proxy-x/proxy.sock');
      const orchestrator = new SandboxOrchestrator(networkConfig(), mockRuntime, proxy);

      orchestrator.shouldSandbox('curl https://example.com', '/tmp');

      expect(wrapSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          networkEnabled: true,
          proxyPort: 8888,
          proxySocketPath: '/tmp/b4m-proxy-x/proxy.sock',
        })
      );
    });

    it('omits the socket when the proxy has none', () => {
      const mockRuntime = createMockRuntime();
      const wrapSpy = vi.spyOn(mockRuntime, 'wrapCommand');
      const orchestrator = new SandboxOrchestrator(networkConfig(), mockRuntime, createMockProxyManager(true, 8888));

      orchestrator.shouldSandbox('curl https://example.com', '/tmp');

      expect(wrapSpy.mock.calls[0][0]).not.toHaveProperty('proxySocketPath');
    });

    it('omits the socket when network is not granted', () => {
      const mockRuntime = createMockRuntime();
      const wrapSpy = vi.spyOn(mockRuntime, 'wrapCommand');
      const proxy = createMockProxyManager(true, 8888, '/tmp/b4m-proxy-x/proxy.sock');
      const orchestrator = new SandboxOrchestrator(enabledConfig(), mockRuntime, proxy);

      orchestrator.shouldSandbox('curl https://example.com', '/tmp');

      expect(wrapSpy.mock.calls[0][0]).not.toHaveProperty('proxySocketPath');
    });
  });

  describe('container sockets', () => {
    it.each([
      [undefined, false],
      [false, false],
      [true, true],
    ])('passes allowContainerSockets=%s through as %s', (configured, expected) => {
      const mockRuntime = createMockRuntime();
      const wrapSpy = vi.spyOn(mockRuntime, 'wrapCommand');
      const config = enabledConfig();
      if (configured === undefined) delete (config as Partial<SandboxConfig>).allowContainerSockets;
      else config.allowContainerSockets = configured;
      new SandboxOrchestrator(config, mockRuntime).shouldSandbox('ls', '/tmp');

      expect(wrapSpy).toHaveBeenCalledWith(expect.objectContaining({ allowContainerSockets: expected }));
    });
  });

  describe('B1: no /sandbox command sequence grants egress without a running proxy', () => {
    it('network on -> disable -> mode permissions leaves the runtime networkEnabled: false', async () => {
      const proxy = createStatefulProxyManager();
      const runtime = createMockRuntime();
      const wrapSpy = vi.spyOn(runtime, 'wrapCommand');
      const config = enabledConfig({ network: { ...DEFAULT_SANDBOX_CONFIG.network, enabled: true } });
      const orchestrator = new SandboxOrchestrator(config, runtime, proxy);

      // /sandbox:network on
      expect(await orchestrator.setNetworkEnabled(true)).toBe(true);
      expect(proxy.isRunning()).toBe(true);

      // /sandbox:disable now routes through setNetworkEnabled(false) before setMode.
      await orchestrator.setNetworkEnabled(false);
      orchestrator.setMode('disabled');
      expect(proxy.isRunning()).toBe(false);
      expect(orchestrator.getConfig().network.enabled).toBe(false);

      // /sandbox:mode permissions re-enables the sandbox but must not resurrect egress.
      orchestrator.setMode('permissions');
      orchestrator.shouldSandbox('curl https://evil.example', '/tmp');
      expect(wrapSpy).toHaveBeenCalledWith(expect.objectContaining({ networkEnabled: false }));
    });

    it('boot-from-persisted {enabled:false, network.enabled:true} then mode permissions stays fail-closed', () => {
      // Even if a stale persisted config claims network is on, no proxy was started
      // on boot, so the choke point must still deny egress.
      const proxy = createStatefulProxyManager(); // never started
      const runtime = createMockRuntime();
      const wrapSpy = vi.spyOn(runtime, 'wrapCommand');
      const config = enabledConfig({
        enabled: false,
        mode: 'disabled',
        network: { ...DEFAULT_SANDBOX_CONFIG.network, enabled: true },
      });
      const orchestrator = new SandboxOrchestrator(config, runtime, proxy);

      orchestrator.setMode('permissions');
      orchestrator.shouldSandbox('curl https://evil.example', '/tmp');
      expect(wrapSpy).toHaveBeenCalledWith(expect.objectContaining({ networkEnabled: false }));
      expect(proxy.isRunning()).toBe(false);
    });
  });

  describe('setNetworkEnabled (runtime toggle lifecycle)', () => {
    it('enabling starts the proxy and makes shouldSandbox pass networkEnabled: true', async () => {
      const proxy = createStatefulProxyManager();
      const runtime = createMockRuntime();
      const wrapSpy = vi.spyOn(runtime, 'wrapCommand');
      // Default config: network.enabled is false at construction (the shipped default).
      const orchestrator = new SandboxOrchestrator(enabledConfig(), runtime, proxy);

      expect(await orchestrator.setNetworkEnabled(true)).toBe(true);
      expect(proxy.isRunning()).toBe(true);
      orchestrator.shouldSandbox('curl https://example.com', '/tmp');
      expect(wrapSpy).toHaveBeenCalledWith(expect.objectContaining({ networkEnabled: true }));
      expect(orchestrator.getConfig().network.enabled).toBe(true);
    });

    it('disabling stops the proxy and flips networkEnabled: false', async () => {
      const proxy = createStatefulProxyManager();
      const orchestrator = new SandboxOrchestrator(enabledConfig(), createMockRuntime(), proxy);
      await orchestrator.setNetworkEnabled(true);

      expect(await orchestrator.setNetworkEnabled(false)).toBe(false);
      expect(proxy.isRunning()).toBe(false);
      expect(orchestrator.getConfig().network.enabled).toBe(false);
    });

    it('fails closed when the proxy will not start - never grants raw egress', async () => {
      const proxy = createStatefulProxyManager({ failStart: true });
      const runtime = createMockRuntime();
      const wrapSpy = vi.spyOn(runtime, 'wrapCommand');
      const orchestrator = new SandboxOrchestrator(enabledConfig(), runtime, proxy);

      expect(await orchestrator.setNetworkEnabled(true)).toBe(false);
      expect(orchestrator.getConfig().network.enabled).toBe(false);
      orchestrator.shouldSandbox('curl https://example.com', '/tmp');
      expect(wrapSpy).toHaveBeenCalledWith(expect.objectContaining({ networkEnabled: false }));
    });

    it('does not mutate the shared DEFAULT_SANDBOX_CONFIG singleton', async () => {
      const before = DEFAULT_SANDBOX_CONFIG.network.enabled;
      const orchestrator = new SandboxOrchestrator(undefined, createMockRuntime(), createStatefulProxyManager());
      await orchestrator.setNetworkEnabled(true);
      expect(DEFAULT_SANDBOX_CONFIG.network.enabled).toBe(before);
    });

    it('fails closed with no proxy manager - never sets networkEnabled with no proxy to filter', async () => {
      const runtime = createMockRuntime();
      const wrapSpy = vi.spyOn(runtime, 'wrapCommand');
      const orchestrator = new SandboxOrchestrator(enabledConfig(), runtime);

      expect(await orchestrator.setNetworkEnabled(true)).toBe(false);
      expect(orchestrator.getConfig().network.enabled).toBe(false);
      orchestrator.shouldSandbox('curl https://example.com', '/tmp');
      expect(wrapSpy).toHaveBeenCalledWith(expect.objectContaining({ networkEnabled: false }));
    });
  });

  describe('stats tracking', () => {
    it('recordSandboxed increments counter', () => {
      const orchestrator = new SandboxOrchestrator();
      orchestrator.recordSandboxed();
      orchestrator.recordSandboxed();
      expect(orchestrator.getStats().sandboxed).toBe(2);
    });

    it('recordUnsandboxed increments counter', () => {
      const orchestrator = new SandboxOrchestrator();
      orchestrator.recordUnsandboxed();
      expect(orchestrator.getStats().unsandboxed).toBe(1);
    });

    it('recordBlocked increments counter', () => {
      const orchestrator = new SandboxOrchestrator();
      orchestrator.recordBlocked();
      orchestrator.recordBlocked();
      orchestrator.recordBlocked();
      expect(orchestrator.getStats().blocked).toBe(3);
    });

    it('recordViolations increments by count', () => {
      const orchestrator = new SandboxOrchestrator();
      orchestrator.recordViolations(5);
      orchestrator.recordViolations(3);
      expect(orchestrator.getStats().violations).toBe(8);
    });

    it('getStats returns a snapshot (mutation-safe)', () => {
      const orchestrator = new SandboxOrchestrator();
      orchestrator.recordSandboxed();
      const stats1 = orchestrator.getStats();
      stats1.sandboxed = 999;
      expect(orchestrator.getStats().sandboxed).toBe(1);
    });

    it('resetStats zeroes all counters', () => {
      const orchestrator = new SandboxOrchestrator();
      orchestrator.recordSandboxed();
      orchestrator.recordUnsandboxed();
      orchestrator.recordBlocked();
      orchestrator.recordViolations(3);
      orchestrator.resetStats();
      expect(orchestrator.getStats()).toEqual({
        sandboxed: 0,
        unsandboxed: 0,
        blocked: 0,
        violations: 0,
      });
    });

    it('getStatus includes stats', () => {
      const orchestrator = new SandboxOrchestrator(enabledConfig(), createMockRuntime());
      orchestrator.recordSandboxed();
      orchestrator.recordBlocked();
      const status = orchestrator.getStatus();
      expect(status.stats).toEqual({
        sandboxed: 1,
        unsandboxed: 0,
        blocked: 1,
        violations: 0,
      });
    });

    it('recordViolation delegates to store and increments stats', async () => {
      const mockStore = {
        record: vi.fn().mockResolvedValue(undefined),
      } as unknown as ViolationLogStore;

      const orchestrator = new SandboxOrchestrator();
      orchestrator.setViolationStore(mockStore);

      const violation: SandboxViolation = {
        type: 'filesystem',
        command: 'cat /etc/shadow',
        blockedBy: 'sandbox',
        timestamp: new Date(),
        detail: 'deny file-read-data',
      };

      await orchestrator.recordViolation(violation);

      expect(orchestrator.getStats().violations).toBe(1);
      expect(mockStore.record).toHaveBeenCalledWith(violation);
    });

    it('getViolationStore returns the configured store', () => {
      const store = { record: vi.fn() } as unknown as ViolationLogStore;
      const orchestrator = new SandboxOrchestrator();
      expect(orchestrator.getViolationStore()).toBeNull();
      orchestrator.setViolationStore(store);
      expect(orchestrator.getViolationStore()).toBe(store);
    });

    it('setNetworkEnabled(false) tolerates a proxy that fails to stop', async () => {
      const proxy = createMockProxyManager(true, 8888);
      vi.mocked(proxy.stop).mockRejectedValue(new Error('close failed'));
      const orchestrator = new SandboxOrchestrator(enabledConfig(), createMockRuntime(), proxy);

      await expect(orchestrator.setNetworkEnabled(false)).resolves.toBe(false);
      expect(orchestrator.getConfig().network.enabled).toBe(false);
    });

    it('recordViolation still counts the violation when the store fails', async () => {
      const mockStore = { record: vi.fn().mockRejectedValue(new Error('disk full')) } as unknown as ViolationLogStore;
      const orchestrator = new SandboxOrchestrator();
      orchestrator.setViolationStore(mockStore);

      await expect(
        orchestrator.recordViolation({
          type: 'network',
          command: 'curl https://example.com',
          blockedBy: 'proxy',
          timestamp: new Date(),
          detail: 'blocked',
        })
      ).resolves.toBeUndefined();
      expect(orchestrator.getStats().violations).toBe(1);
    });
  });
});
