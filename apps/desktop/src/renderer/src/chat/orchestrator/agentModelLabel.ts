import { useEffect, useState } from 'react';
import { hostChat } from '../../host/hostChat';
import type { AgentView } from './roster';

type NameResolver = (modelId: string) => string;

const rawId: NameResolver = modelId => modelId;

/** The model's display name, or the raw id when the catalogue does not know it; '' when the agent has no model. */
export function agentModelLabel(agent: Pick<AgentView, 'model'>, resolveName: NameResolver = rawId): string {
  return agent.model ? resolveName(agent.model) : '';
}

/**
 * Resolves model ids to catalogue display names, the same source TaskDecisionPanel uses. Until the
 * catalogue loads (or if it fails to) every id resolves to itself, so a label is never blank.
 */
export function useModelNameResolver(): NameResolver {
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());
  useEffect(() => {
    let current = true;
    async function load() {
      try {
        const catalog = await hostChat.listModels();
        if (current) setNames(new Map(catalog.models.map(model => [model.id, model.name])));
      } catch {
        // Display names are a nicety: the raw id is an accurate label, so a failed lookup is not worth surfacing.
      }
    }
    void load();
    return () => {
      current = false;
    };
  }, []);
  return modelId => names.get(modelId) ?? modelId;
}
