import { describe, it, expect, vi } from 'vitest';
import {
  handleSandboxDisableCommand,
  handleSandboxEnableCommand,
  handleSandboxModeCommand,
} from './sandboxModeCommands.js';
import type { SandboxOrchestrator } from '../sandbox/SandboxOrchestrator.js';

function makeDeps({ networkEnabled = false, proxyStarts = true, available = true } = {}) {
  const orchestrator = {
    isAvailable: () => available,
    isActive: () => available,
    setMode: vi.fn(),
    setNetworkEnabled: vi.fn(async (enabled: boolean) => enabled && proxyStarts),
    getConfig: () => ({ network: { enabled: networkEnabled } }),
    getProxyManager: () => ({ isRunning: () => proxyStarts, getPort: () => 8888 }),
  };
  const save = vi.fn(async () => {});
  const setSandboxState = vi.fn();
  return {
    orchestrator,
    save,
    setSandboxState,
    deps: {
      orchestrator: orchestrator as unknown as SandboxOrchestrator,
      configStore: { saveSandboxConfig: save },
      permissionManager: { setSandboxState },
    },
  };
}

describe('sandbox mode commands', () => {
  it.each([
    ['enable', handleSandboxEnableCommand],
    ['disable', handleSandboxDisableCommand],
    ['mode', (deps: ReturnType<typeof makeDeps>['deps']) => handleSandboxModeCommand(deps, 'permissions')],
  ])('%s reports a missing orchestrator and never saves', async (_name, run) => {
    const { deps, save } = makeDeps();
    expect(await run({ ...deps, orchestrator: null as unknown as SandboxOrchestrator })).toBe(
      'Sandbox not initialized'
    );
    expect(save).not.toHaveBeenCalled();
  });

  it('enable and mode change nothing without a runtime', async () => {
    const { deps, orchestrator, save } = makeDeps({ available: false });
    const message = 'Sandbox runtime not available on this platform';
    expect(await handleSandboxEnableCommand(deps)).toBe(message);
    expect(await handleSandboxModeCommand(deps, 'permissions')).toBe(message);
    expect(orchestrator.setMode).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('enable with network off saves only the mode and leaves the proxy alone', async () => {
    const { deps, orchestrator, save, setSandboxState } = makeDeps();
    expect(await handleSandboxEnableCommand(deps)).toBe('Sandbox enabled (auto-allow mode)');
    expect(orchestrator.setMode).toHaveBeenCalledWith('auto-allow');
    expect(orchestrator.setNetworkEnabled).not.toHaveBeenCalled();
    expect(setSandboxState).toHaveBeenCalledWith('auto-allow', true);
    expect(save.mock.calls).toEqual([[{ mode: 'auto-allow' }]]);
  });

  it('enable starts the proxy but does not save network on', async () => {
    const { deps, orchestrator, save } = makeDeps({ networkEnabled: true });
    expect(await handleSandboxEnableCommand(deps)).toBe(
      '\u{1F310} Network proxy started on port 8888\nSandbox enabled (auto-allow mode)'
    );
    expect(orchestrator.setNetworkEnabled).toHaveBeenCalledWith(true);
    expect(save.mock.calls).toEqual([[{ mode: 'auto-allow' }]]);
  });

  it('enable saves network off when the proxy fails to start', async () => {
    const { deps, save } = makeDeps({ networkEnabled: true, proxyStarts: false });
    expect(await handleSandboxEnableCommand(deps)).toBe(
      '\u26A0\uFE0F  Network filtering requested but the proxy failed to start; egress disabled\nSandbox enabled (auto-allow mode)'
    );
    expect(save.mock.calls).toEqual([[{ mode: 'auto-allow', networkEnabled: false }]]);
  });

  it('disable stops the proxy and saves both settings, even without a runtime', async () => {
    const { deps, orchestrator, save, setSandboxState } = makeDeps({ available: false });
    expect(await handleSandboxDisableCommand(deps)).toBe('Sandbox disabled');
    expect(orchestrator.setNetworkEnabled).toHaveBeenCalledWith(false);
    expect(orchestrator.setMode).toHaveBeenCalledWith('disabled');
    expect(setSandboxState).toHaveBeenCalledWith('disabled', false);
    expect(save.mock.calls).toEqual([[{ mode: 'disabled', networkEnabled: false }]]);
  });

  it('mode saves the chosen mode and rejects any other argument', async () => {
    const { deps, orchestrator, save, setSandboxState } = makeDeps();
    for (const arg of [undefined, 'disabled', 'nope']) {
      expect(await handleSandboxModeCommand(deps, arg)).toBe('Usage: /sandbox:mode <auto-allow|permissions>');
    }
    expect(save).not.toHaveBeenCalled();
    expect(setSandboxState).not.toHaveBeenCalled();
    expect(await handleSandboxModeCommand(deps, 'permissions')).toBe('Sandbox mode set to: permissions');
    expect(orchestrator.setMode).toHaveBeenCalledWith('permissions');
    expect(setSandboxState).toHaveBeenCalledWith('permissions', true);
    expect(save.mock.calls).toEqual([[{ mode: 'permissions' }]]);
  });
});
