import type { DeepAgentRoleOption } from '@client/app/hooks/data/deepAgents';

// Mirrors the built-in toolbelt profiles in b4m-core/agents/src/deepAgent/runtime/toolbelts.ts.
export const FALLBACK_ROLE_OPTIONS: readonly DeepAgentRoleOption[] = [
  { role: 'default', description: 'General-purpose web agent: research + light computation.' },
  { role: 'paper-repro', description: 'Scientific paper reproduction: read sources, compute, record evidence.' },
];

/** The served role list, or the built-in fallback while it loads, fails, or comes back empty. */
export function resolveRoleOptions(data: unknown): readonly DeepAgentRoleOption[] {
  return Array.isArray(data) && data.length > 0 ? (data as DeepAgentRoleOption[]) : FALLBACK_ROLE_OPTIONS;
}

export function roleOptionLabel({ role, description }: DeepAgentRoleOption): string {
  return description ? `${role} - ${description}` : role;
}
