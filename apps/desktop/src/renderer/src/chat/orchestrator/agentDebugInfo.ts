import type { PrSummary } from '@shared/pullRequest';
import type { SubSessionDebugFacts } from '../sessionDebugInfo';
import type { AgentView } from './roster';

/**
 * The ids from the orchestrating session down to `agent`, root first. The root is not in the roster,
 * so the walk ends on the first parent id it cannot find there.
 */
export function parentChainOf(agent: AgentView, agents: readonly AgentView[]): string[] {
  const byId = new Map(agents.map(item => [item.id, item]));
  const chain = [agent.id];
  const seen = new Set(chain);
  let parentId = agent.parentId;
  while (parentId && !seen.has(parentId)) {
    chain.unshift(parentId);
    seen.add(parentId);
    parentId = byId.get(parentId)?.parentId ?? '';
  }
  return chain;
}

/** The PR's GitHub URL; undefined without a repo, since a bare number cannot be opened. */
export function prLinkOf(pr: PrSummary | undefined): string | undefined {
  return pr?.repo ? `https://github.com/${pr.repo}/pull/${pr.number}` : undefined;
}

/** The first 8 and last 6 characters, for the menu's label; the full id is what gets copied. */
export function shortSessionId(id: string): string {
  return id.length > 17 ? `${id.slice(0, 8)}...${id.slice(-6)}` : id;
}

export function agentDebugFacts(
  agent: AgentView,
  agents: readonly AgentView[],
  { presenting }: { presenting: boolean }
): SubSessionDebugFacts {
  const debug = agent.debug;
  return {
    ...(presenting ? {} : { title: agent.title }),
    parentChain: parentChainOf(agent, agents),
    state: agent.state,
    status: debug?.status,
    effort: debug?.effort,
    approvalMode: debug?.approvalMode,
    workingFolder: debug?.workingFolder,
    branch: agent.branch,
    pr: prLinkOf(agent.pr) ?? (agent.pr ? `#${agent.pr.number}` : undefined),
    host: debug?.hostId,
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
    messageCount: debug?.messageCount,
    usdCost: agent.usdCost,
    lastOutcome: agent.outcome,
  };
}
