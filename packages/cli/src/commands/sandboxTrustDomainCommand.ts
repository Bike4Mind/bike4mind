/**
 * Handler for the `/sandbox:trust-domain <domain> [...]` slash command.
 *
 * Extracted from the index.tsx command switch so both halves are unit-testable:
 * SandboxOrchestrator.addAllowedDomain applies the grant to this session (its config
 * and the live proxy), and saveSandboxConfig adds the typed domains to the user's
 * global list.
 * Returns the lines to print; the caller only console.logs them.
 */
import type { SandboxConfigChange } from '../sandbox/types.js';
import type { SandboxOrchestrator } from '../sandbox/SandboxOrchestrator.js';

export interface SandboxTrustDomainDeps {
  orchestrator: SandboxOrchestrator | null | undefined;
  configStore: { saveSandboxConfig: (change: SandboxConfigChange) => Promise<void> };
}

export async function handleSandboxTrustDomainCommand(
  deps: SandboxTrustDomainDeps,
  domains: string[]
): Promise<string> {
  const { orchestrator, configStore } = deps;
  if (!orchestrator) return 'Sandbox not initialized';
  // The command args are split on a single space upstream, so a double space yields
  // empty tokens; trim and drop them before they land in the allow-list as ''.
  const clean = domains.map(d => d.trim()).filter(Boolean);
  if (clean.length === 0) return 'Usage: /sandbox:trust-domain <domain> [...]';
  if (!orchestrator.getProxyManager()) return 'Network proxy not initialized';

  const lines: string[] = [];
  for (const domain of clean) {
    orchestrator.addAllowedDomain(domain);
    lines.push(`  Added: ${domain}`);
  }
  // Save only the domains the user typed, not the session's merged list. The live proxy
  // allow-list is already widened by addAllowedDomain; if the persist fails, say so
  // rather than rejecting silently out of the handler (the caller has no try/catch).
  try {
    await configStore.saveSandboxConfig({ addAllowedDomains: clean });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return `${lines.join('\n')}\nWarning: failed to persist the trusted domains (${msg}); they apply for this session only.`;
  }
  lines.push(`Trusted ${clean.length} domain(s)`);
  return lines.join('\n');
}
