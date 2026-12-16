/**
 * Sandbox Orchestrator - decision engine that coordinates sandbox execution
 * with the permission system.
 *
 * Responsibilities:
 * - Manage sandbox mode state (disabled / auto-allow / permissions)
 * - Determine whether a command should be sandboxed, run unsandboxed, or blocked
 * - Coordinate with the runtime adapter for command wrapping
 * - Provide status information for the /sandbox command
 */
import type {
  SandboxConfig,
  SandboxDecision,
  SandboxMode,
  SandboxStats,
  SandboxStatus,
  SandboxViolation,
} from './types.js';
import { DEFAULT_SANDBOX_CONFIG } from './types.js';
import path from 'path';
import { resolveSandboxPath, type SandboxRuntime } from './runtime/SandboxRuntimeAdapter.js';
import type { ProxyManager } from './proxy/ProxyManager.js';
import type { ViolationLogStore } from './logging/ViolationLogStore.js';

export class SandboxOrchestrator {
  private config: SandboxConfig;
  private runtime: SandboxRuntime | null;
  private proxyManager: ProxyManager | null;
  private stats: SandboxStats = { sandboxed: 0, unsandboxed: 0, blocked: 0, violations: 0 };
  private violationStore: ViolationLogStore | null = null;

  constructor(config?: SandboxConfig, runtime?: SandboxRuntime | null, proxyManager?: ProxyManager | null) {
    // Clone so a runtime mutation (e.g. setNetworkEnabled) never writes through to
    // the shared DEFAULT_SANDBOX_CONFIG singleton both entrypoints fall back to.
    this.config = structuredClone(config ?? DEFAULT_SANDBOX_CONFIG);
    // Saved configs carry full arrays, so schema defaults never reach them; always enforce the built-in denies
    const fsConfig = this.config.filesystem;
    fsConfig.deniedPaths = [...new Set([...DEFAULT_SANDBOX_CONFIG.filesystem.deniedPaths, ...fsConfig.deniedPaths])];
    const deniedPaths = fsConfig.deniedPaths.map(resolveSandboxPath);
    fsConfig.allowedReadPaths = fsConfig.allowedReadPaths.filter(allowedPath => {
      const resolvedAllowedPath = resolveSandboxPath(allowedPath);
      return !deniedPaths.some(deniedPath => {
        const relativePath = path.relative(deniedPath, resolvedAllowedPath);
        return (
          relativePath === '' ||
          (!relativePath.startsWith(`..${path.sep}`) && relativePath !== '..' && !path.isAbsolute(relativePath))
        );
      });
    });
    this.runtime = runtime ?? null;
    this.proxyManager = proxyManager ?? null;
  }

  /**
   * Determine whether a command should be sandboxed.
   *
   * Decision logic:
   * 1. If sandbox is disabled -> unsandboxed (no permission change)
   * 2. If command matches an excluded command -> unsandboxed (requires permission),
   *    or blocked when allowUnsandboxedCommands is false
   * 3. If runtime is not available -> unsandboxed with warning,
   *    or blocked when allowUnsandboxedCommands is false
   *    (the same rule sandboxEscalation applies to a retry outside the sandbox)
   * 4. Otherwise -> sandbox the command
   */
  shouldSandbox(
    command: string,
    cwd: string,
    validateWorkingDirectory?: (cwd: string) => string | undefined
  ): SandboxDecision {
    // 1. Sandbox disabled
    if (!this.config.enabled || this.config.mode === 'disabled') {
      return { type: 'unsandboxed', requiresPermission: true };
    }

    // 2. Check excluded commands
    const baseCommand = this.getBaseCommand(command);
    if (this.isExcludedCommand(baseCommand)) {
      if (!this.config.allowUnsandboxedCommands) {
        return {
          type: 'blocked',
          reason: `Command '${baseCommand}' is excluded from sandboxing and unsandboxed commands are not allowed`,
        };
      }
      return {
        type: 'unsandboxed',
        requiresPermission: true,
        reason: `Command '${baseCommand}' is excluded from sandboxing`,
      };
    }

    // 3. Runtime not available
    if (!this.runtime) {
      if (!this.config.allowUnsandboxedCommands) {
        return {
          type: 'blocked',
          reason:
            'no sandbox runtime is available on this platform (Seatbelt on macOS, bubblewrap on Linux) ' +
            'and unsandboxed commands are not allowed. Runtimes exist only for macOS and Linux: install one, ' +
            'or set allowUnsandboxedCommands to true (a repo config may force it to false) to run commands ' +
            'without the sandbox',
        };
      }
      return {
        type: 'unsandboxed',
        requiresPermission: true,
        reason: 'Sandbox runtime not available on this platform',
      };
    }

    const workingDirectoryError = validateWorkingDirectory?.(cwd);
    if (workingDirectoryError) return { type: 'blocked', reason: workingDirectoryError };

    // 4. Sandbox the command
    const proxyEnv = this.proxyManager?.getProxyEnv() ?? {};
    const proxyPort =
      this.config.network.enabled && this.proxyManager?.isRunning() ? this.proxyManager.getPort() : null;
    const proxySocketPath = proxyPort !== null ? this.proxyManager?.getSocketPath() : null;
    const wrappedCommand = this.runtime.wrapCommand({
      command,
      cwd,
      filesystemConfig: this.config.filesystem,
      // Single choke point: a stale network.enabled flag without a running proxy grants nothing.
      // Each runtime confines egress to the proxy (Seatbelt by port, Bubblewrap through the socket).
      networkEnabled: proxyPort !== null,
      ...(proxyPort !== null && { proxyPort }),
      ...(proxySocketPath && { proxySocketPath }),
      allowContainerSockets: this.config.allowContainerSockets === true,
      env: proxyEnv,
      ...(this.runtime.platform === 'linux' &&
        this.config.platform.linux.seccompProfile && {
          seccompProfile: this.config.platform.linux.seccompProfile,
        }),
    });

    return { type: 'sandbox', wrappedCommand };
  }

  /** Get the current sandbox mode */
  getMode(): SandboxMode {
    return this.config.mode;
  }

  /** Set the sandbox mode (does not persist - caller must save config) */
  setMode(mode: SandboxMode): void {
    this.config.mode = mode;
    this.config.enabled = mode !== 'disabled';
  }

  /** Check if sandbox is enabled and runtime is available */
  isAvailable(): boolean {
    return this.runtime !== null && this.runtime.isAvailable();
  }

  /** Check if sandbox is currently active (enabled + available) */
  isActive(): boolean {
    return this.config.enabled && this.config.mode !== 'disabled' && this.isAvailable();
  }

  /** Get the current sandbox configuration */
  getConfig(): SandboxConfig {
    return this.config;
  }

  /**
   * Toggle network egress at runtime and keep the runtime flag and the actual
   * proxy in lockstep - this is the SINGLE lifecycle owner. Fail-closed: when
   * enabling, the proxy must be running afterwards or the flag stays false. The
   * flag is not trusted on its own either - shouldSandbox additionally gates on
   * proxyManager.isRunning().
   * Returns whether network is enabled on return. Does not persist - caller saves.
   */
  async setNetworkEnabled(enabled: boolean): Promise<boolean> {
    if (!enabled) {
      // Flip off first so a concurrent shouldSandbox denies, then tear down.
      this.config.network.enabled = false;
      this.proxyManager?.setEnabled(false);
      await this.proxyManager?.stop().catch(() => {});
      return false;
    }

    // Enabling requires a proxy to filter through - without one, egress would be
    // raw and unfiltered, so fail closed rather than set the flag.
    if (!this.proxyManager) {
      this.config.network.enabled = false;
      return false;
    }

    // Enabling: start the proxy FIRST; only grant egress if it actually runs.
    this.proxyManager.setEnabled(true);
    try {
      await this.proxyManager.start();
    } catch {
      // fall through to the isRunning check -> fail closed
    }
    if (!this.proxyManager.isRunning()) {
      this.proxyManager.setEnabled(false);
      this.config.network.enabled = false;
      return false;
    }
    this.config.network.enabled = true;
    return true;
  }

  /** Get the ProxyManager instance (if any) */
  getProxyManager(): ProxyManager | null {
    return this.proxyManager;
  }

  /**
   * Trust a domain for network egress. Updates BOTH the persisted config (the
   * source of truth getConfig/saveSandboxConfig read) and the live proxy - the
   * config is structuredClone'd at construction, so updating only the proxy would
   * leave getConfig()'s allowedDomains stale and a later /sandbox:network or
   * /sandbox:enable save would silently drop the grant. No-op on a duplicate.
   */
  addAllowedDomain(domain: string): void {
    if (!this.config.network.allowedDomains.includes(domain)) {
      this.config.network.allowedDomains.push(domain);
    }
    this.proxyManager?.addAllowedDomain(domain);
  }

  /** Get full status information for display */
  getStatus(): SandboxStatus {
    return {
      mode: this.config.mode,
      enabled: this.config.enabled,
      platform: this.runtime?.platform ?? null,
      runtimeAvailable: this.runtime?.isAvailable() ?? false,
      runtimeName: this.runtime?.name ?? null,
      proxyRunning: this.proxyManager?.isRunning() ?? false,
      proxyPort: this.proxyManager?.getPort() ?? null,
      config: this.config,
      stats: { ...this.stats },
    };
  }

  // --- Stats tracking ---

  recordSandboxed(): void {
    this.stats.sandboxed++;
  }

  recordUnsandboxed(): void {
    this.stats.unsandboxed++;
  }

  recordBlocked(): void {
    this.stats.blocked++;
  }

  recordViolations(count = 1): void {
    this.stats.violations += count;
  }

  getStats(): SandboxStats {
    return { ...this.stats };
  }

  resetStats(): void {
    this.stats = { sandboxed: 0, unsandboxed: 0, blocked: 0, violations: 0 };
  }

  // --- Violation store ---

  setViolationStore(store: ViolationLogStore): void {
    this.violationStore = store;
  }

  getViolationStore(): ViolationLogStore | null {
    return this.violationStore;
  }

  /** Record a violation to store and increment stats */
  async recordViolation(violation: SandboxViolation): Promise<void> {
    this.stats.violations++;
    await this.violationStore?.record(violation).catch(() => {});
  }

  /**
   * Extract the base command name from a full command string.
   * e.g., "docker compose up -d" -> "docker"
   */
  private getBaseCommand(command: string): string {
    const trimmed = command.trim();
    // Handle env var prefixes like "FOO=bar command"
    const withoutEnv = trimmed.replace(/^(\w+=\S+\s+)*/, '');
    const parts = withoutEnv.split(/\s+/);
    const first = parts[0] || '';
    // Handle paths like /usr/bin/docker -> docker
    return first.split('/').pop() || first;
  }

  /** Check if a command is in the excluded list */
  private isExcludedCommand(baseCommand: string): boolean {
    return this.config.excludedCommands.some(excluded => baseCommand === excluded);
  }
}
