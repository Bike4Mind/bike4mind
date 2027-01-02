import { useQuery, useQueryClient } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { toast } from 'sonner';
import { api } from '@client/app/contexts/ApiContext';
import { IAgent } from '@bike4mind/common';
import useSessionLayout from '@client/app/hooks/useSessionLayout';
import { useIsFullyAuthenticated } from '@client/app/hooks/useAccessToken';
import { isOptimisticId } from '@client/app/utils/llm';

export const useGetAgents = (enabled: boolean = true) => {
  // Gate on the fully-authenticated state so this doesn't fire during the login
  // mfaPending window, where it would 401 (#804).
  const isFullyAuthenticated = useIsFullyAuthenticated();
  return useQuery({
    queryKey: ['agents'],
    queryFn: async (): Promise<IAgent[]> => {
      const response = await api.get<{ data: IAgent[]; hasMore: boolean; total: number }>('/api/agents');
      return response.data.data;
    },
    enabled: enabled && isFullyAuthenticated,
    staleTime: 5 * 60 * 1000, // 5 minutes - only refetch when agents actually change
    refetchOnWindowFocus: false, // Prevent refetch when switching tabs/windows
    refetchOnReconnect: false, // Prevent refetch on network reconnection
  });
};

// Agents already reported as lost in this page load, so a refetch or remount stays quiet.
const reportedLostAgents = new Set<string>();

export const useGetSessionAgents = (sessionId: string | null) => {
  const pendingOptimisticId = useSessionLayout(s => s.pendingOptimisticId);
  // Suppress the network request while the session is in the optimistic
  // pre-navigation window, or if the ID is still an optimistic placeholder -
  // hitting the server with a client-only ID would 500.
  //
  // Keep the queryKey scoped to the actual `sessionId`, NOT a remapped `null`.
  // Callers like `useSendMessage` and `AgentBench` invalidate via
  // `queryClient.invalidateQueries({ queryKey: ['session-agents', <id>] })` using
  // the live session id - if the read site re-keyed to `null` those invalidations
  // would silently no-op on optimistic sessions.
  const isOptimistic = isOptimisticId(sessionId) || (!!pendingOptimisticId && sessionId === pendingOptimisticId);

  const queryClient = useQueryClient();

  return useQuery({
    queryKey: ['session-agents', sessionId],
    queryFn: async (): Promise<IAgent[]> => {
      const response = await api.get<{ agents: IAgent[]; unavailableAgentIds?: string[] }>(
        `/api/sessions/${sessionId}/agents`
      );
      const { agents, unavailableAgentIds = [] } = response.data;
      // Listed before and still attached but no longer usable: lost, not detached.
      const previous = queryClient.getQueryData<IAgent[]>(['session-agents', sessionId]) ?? [];
      const fallback = agents.length === 0 ? ' Replies now use the default assistant.' : '';
      const lostKey = (agentId: string) => `${sessionId}:${agentId}`;
      for (const agent of previous.filter(a => unavailableAgentIds.includes(a.id))) {
        reportedLostAgents.add(lostKey(agent.id));
        toast.info(`${agent.name} is no longer available to you.${fallback}`, {
          id: `agent-unavailable-${sessionId}-${agent.id}`,
        });
      }
      // Lost before this page loaded: the response carries ids only, so there is no name to show.
      const unnamed = unavailableAgentIds.map(lostKey).filter(key => !reportedLostAgents.has(key));
      if (unnamed.length > 0) {
        unnamed.forEach(key => reportedLostAgents.add(key));
        toast.info(`An agent in this notebook is no longer available to you.${fallback}`, {
          id: `agent-unavailable-${sessionId}`,
        });
      }
      return agents;
    },
    enabled: !!sessionId && !isOptimistic,
    // A 404 is a settled "not yours to list"; anything else may be transient.
    retryOnMount: query => !(isAxiosError(query.state.error) && query.state.error.response?.status === 404),
    staleTime: 5 * 60 * 1000, // 5 minutes - session agents don't change often
    refetchOnWindowFocus: false, // Prevent refetch when switching tabs/windows
    refetchOnReconnect: false, // Prevent refetch on network reconnection
  });
};
