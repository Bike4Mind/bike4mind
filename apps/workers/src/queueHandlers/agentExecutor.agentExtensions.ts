/**
 * The agent executor's extension registry: whatever a mounted package contributes (tool-map
 * guards and surface profiles).
 *
 * Built once at module load and frozen, so a run can neither add nor drop an entry.
 */

import '@bike4mind/server-utils/lib/settings/registerContributedSettings';
import { z } from 'zod';
import {
  createAgentExtensionRegistry,
  type AgentExtensionContribution,
  type AgentExtensionLogger,
  type AgentExtensionRegistry,
} from '@bike4mind/agents';
import { Logger } from '@bike4mind/observability';
import type { IOptiPlanState } from '@bike4mind/database';
import type { ToolDefinition } from '@bike4mind/services/llm';
import { premiumAgentExtensions } from '@bike4mind/server-utils/premium-generated/premiumAgentExtensions.generated';

export type ExecutorToolMap = Record<string, ToolDefinition>;
export type ExecutorAgentExtensions = AgentExtensionRegistry<ExecutorToolMap, IOptiPlanState>;
export type ExecutorAgentExtensionContribution = AgentExtensionContribution<ExecutorToolMap, IOptiPlanState>;

const executorToolMapSchema = z.record(
  z.string(),
  z.object({
    name: z.string(),
    implementation: z.custom<ToolDefinition['implementation']>(value => typeof value === 'function'),
    artifactType: z.string().optional(),
  })
);

export function createExecutorAgentExtensions(
  contributions: readonly ExecutorAgentExtensionContribution[],
  logger?: Pick<AgentExtensionLogger, 'warn'>
): ExecutorAgentExtensions {
  const registry = createAgentExtensionRegistry<ExecutorToolMap, IOptiPlanState>({
    logger,
    validateToolMap: tools => executorToolMapSchema.safeParse(tools).success,
  });
  for (const contribution of contributions) registry.registerContribution(contribution);
  registry.freeze();
  return registry;
}

// The generated module is typed against the registry's default generics; a contribution's guards
// receive and return this executor's tool map at runtime.
export const executorAgentExtensions: ExecutorAgentExtensions = createExecutorAgentExtensions(
  premiumAgentExtensions as unknown as readonly ExecutorAgentExtensionContribution[],
  new Logger({ metadata: { handler: 'agentExtensions' } })
);
