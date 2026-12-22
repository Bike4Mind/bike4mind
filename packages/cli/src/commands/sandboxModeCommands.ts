/**
 * Handlers for the `/sandbox:enable`, `/sandbox:disable` and `/sandbox:mode` slash commands.
 *
 * Extracted from the index.tsx command switch so what each one saves is unit-testable.
 * Each returns the text to print; the caller only console.logs it.
 */
import type { SandboxConfigChange } from '../sandbox/types.js';
import type { SandboxNetworkDeps } from './sandboxNetworkCommand.js';

export async function handleSandboxEnableCommand(deps: SandboxNetworkDeps): Promise<string> {
  const { orchestrator, configStore, permissionManager } = deps;
  if (!orchestrator) return 'Sandbox not initialized';
  if (!orchestrator.isAvailable()) return 'Sandbox runtime not available on this platform';

  orchestrator.setMode('auto-allow');
  permissionManager?.setSandboxState('auto-allow', orchestrator.isActive());

  const lines: string[] = [];
  const change: SandboxConfigChange = { mode: 'auto-allow' };
  // Start the network proxy through the single lifecycle owner so it fails
  // closed (no runtime network-on without a running proxy) if enabled.
  if (orchestrator.getConfig().network.enabled) {
    const on = await orchestrator.setNetworkEnabled(true);
    const pm = orchestrator.getProxyManager();
    if (on && pm?.isRunning()) {
      lines.push(`\u{1F310} Network proxy started on port ${pm.getPort()}`);
    } else {
      lines.push('\u26A0\uFE0F  Network filtering requested but the proxy failed to start; egress disabled');
      change.networkEnabled = false;
    }
  }
  // Network on is never saved here: the session value may come from the repo, not the user.
  await configStore.saveSandboxConfig(change);
  lines.push('Sandbox enabled (auto-allow mode)');
  return lines.join('\n');
}

export async function handleSandboxDisableCommand(deps: SandboxNetworkDeps): Promise<string> {
  const { orchestrator, configStore, permissionManager } = deps;
  if (!orchestrator) return 'Sandbox not initialized';

  // Route through the single lifecycle owner so the proxy is torn down with the flag,
  // and save network off too so a later boot does not load a stale `true`.
  await orchestrator.setNetworkEnabled(false);
  orchestrator.setMode('disabled');
  permissionManager?.setSandboxState('disabled', false);
  await configStore.saveSandboxConfig({ mode: 'disabled', networkEnabled: false });
  return 'Sandbox disabled';
}

export async function handleSandboxModeCommand(deps: SandboxNetworkDeps, arg: string | undefined): Promise<string> {
  const { orchestrator, configStore, permissionManager } = deps;
  if (!orchestrator) return 'Sandbox not initialized';
  if (arg !== 'auto-allow' && arg !== 'permissions') return 'Usage: /sandbox:mode <auto-allow|permissions>';
  if (!orchestrator.isAvailable()) return 'Sandbox runtime not available on this platform';

  orchestrator.setMode(arg);
  permissionManager?.setSandboxState(arg, orchestrator.isActive());
  await configStore.saveSandboxConfig({ mode: arg });
  return `Sandbox mode set to: ${arg}`;
}
