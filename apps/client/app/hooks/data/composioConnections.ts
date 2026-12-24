import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { toast } from 'sonner';
import { api } from '@client/app/contexts/ApiContext';

export type ComposioConnection = {
  integration: string;
  connectedAccountId: string;
  status: string;
};

export type ComposioStatus = {
  connections: ComposioConnection[];
  enabledApps: string[];
};

export const COMPOSIO_CONNECTIONS_KEY = ['integrations', 'composio', 'status'] as const;

/** The signed-in user's connections and the apps an admin enabled, or null when the feature is off (the route answers 404). */
export const useComposioConnections = () =>
  useQuery({
    queryKey: COMPOSIO_CONNECTIONS_KEY,
    queryFn: async (): Promise<ComposioStatus | null> => {
      // Resolve a 404 instead of rejecting so the shared axios interceptor does not log the expected "off" answer.
      const response = await api.get<Partial<ComposioStatus>>('/api/integrations/composio/status', {
        validateStatus: status => (status >= 200 && status < 300) || status === 404,
      });
      if (response.status === 404) return null;
      return { connections: response.data.connections ?? [], enabledApps: response.data.enabledApps ?? [] };
    },
    retry: count => count < 2,
  });

const errorMessage = (error: unknown) =>
  isAxiosError(error) ? error.response?.data?.error || error.message : error instanceof Error ? error.message : '';

export const useConnectComposioApp = (appName: string) =>
  useMutation({
    mutationFn: async (integration: string): Promise<string> => {
      const { data } = await api.post<{ redirectUrl: string }>('/api/integrations/composio/connect', {
        integration,
      });
      return data.redirectUrl;
    },
    onSuccess: redirectUrl => {
      window.location.href = redirectUrl;
    },
    onError: error => {
      console.error('Connect app error:', error);
      toast.error(`Failed to connect ${appName}: ${errorMessage(error)}`, { duration: 6000 });
    },
  });

export const useDisconnectComposioApp = (appName: string) => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (connectedAccountId: string): Promise<void> => {
      await api.delete('/api/integrations/composio/disconnect', { data: { connectedAccountId } });
    },
    onSuccess: async () => {
      toast.success(`${appName} disconnected.`);
      await queryClient.invalidateQueries({ queryKey: COMPOSIO_CONNECTIONS_KEY });
    },
    onError: () => toast.error(`Could not disconnect ${appName}. Please try again.`),
  });
};
