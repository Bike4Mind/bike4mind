import { useEffect } from 'react';
import { Box, Button, Typography } from '@mui/joy';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { COMPOSIO_INTEGRATIONS, getComposioIntegration, type ComposioIntegration } from '@bike4mind/common';
import { useConfirmation } from '@client/app/hooks/useConfirmation';
import {
  COMPOSIO_CONNECTIONS_KEY,
  useComposioConnections,
  useConnectComposioApp,
  useDisconnectComposioApp,
  type ComposioConnection,
} from '@client/app/hooks/data/composioConnections';
import { useQueryClient } from '@tanstack/react-query';
import IntegrationLogo from '@client/app/components/integrations/IntegrationLogo';

const ACTIVE = 'ACTIVE';
const NEEDS_RECONNECT = ['EXPIRED', 'FAILED'];

/** An active connection wins over a stale one; pending or inactive accounts read as not connected. */
const pickConnection = (connections: ComposioConnection[], integrationId: string) => {
  const mine = connections.filter(c => c.integration === integrationId);
  return mine.find(c => c.status === ACTIVE) ?? mine.find(c => NEEDS_RECONNECT.includes(c.status));
};

const ComposioAppRow = ({
  integration,
  connection,
  enabled,
}: {
  integration: ComposioIntegration;
  connection: ComposioConnection | undefined;
  enabled: boolean;
}) => {
  const { t } = useTranslation();
  const confirm = useConfirmation();
  const connect = useConnectComposioApp(integration.name);
  const disconnect = useDisconnectComposioApp(integration.name);

  const isConnected = connection?.status === ACTIVE;
  const needsReconnect = enabled && !!connection && NEEDS_RECONNECT.includes(connection.status);
  const unlinkOnly = !enabled || isConnected;
  const loading = connect.isPending || disconnect.isPending;

  const handleDisconnect = () => {
    if (!connection) return;
    confirm({
      type: 'danger',
      title: `Unlink ${integration.name}`,
      description: `Bike4Mind will lose access to your ${integration.name} account. You can link it again at any time.`,
      okLabel: 'Unlink',
      onOk: () => disconnect.mutate(connection.connectedAccountId),
    });
  };

  const borderColor = needsReconnect
    ? 'warning.outlinedBorder'
    : isConnected
      ? 'success.outlinedBorder'
      : 'neutral.outlinedBorder';

  return (
    <Box
      className="connected-app-container"
      data-testid={`composio-app-${integration.id}`}
      sx={theme => ({
        backgroundColor: theme.palette.mode === 'light' ? '#FFFFFF' : theme.palette.background.body,
        display: 'flex',
        flexDirection: 'column',
        p: '16px',
        gap: '12px',
        border: '1px solid',
        borderRadius: '8px',
        borderColor,
        height: '100%',
        transition: 'border-color 0.2s ease',
      })}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' }}>
        <Box sx={{ flex: 1, minWidth: 0, display: 'flex', gap: '16px', alignItems: 'center' }}>
          <IntegrationLogo logo={integration.logo} />
          <Box sx={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
            <Typography level="title-md" sx={{ fontSize: '16px', fontWeight: 500 }}>
              {integration.name}
            </Typography>
            <Typography level="body-sm" sx={{ fontSize: '14px', color: 'text.tertiary' }}>
              {integration.description}
            </Typography>
          </Box>
        </Box>
        <Box sx={{ display: 'flex', gap: '8px', flexShrink: 0 }}>
          {needsReconnect && (
            <Button
              variant="plain"
              color="neutral"
              disabled={loading}
              onClick={handleDisconnect}
              data-testid={`composio-app-unlink-expired-btn-${integration.id}`}
              sx={{ whiteSpace: 'nowrap' }}
            >
              {t('settings.connected_apps.unlink')}
            </Button>
          )}
          <Button
            loading={loading}
            color={needsReconnect ? 'warning' : unlinkOnly ? 'danger' : undefined}
            onClick={unlinkOnly ? handleDisconnect : () => connect.mutate(integration.id)}
            data-testid={`composio-app-action-btn-${integration.id}`}
            sx={{ whiteSpace: 'nowrap' }}
          >
            {needsReconnect
              ? t('settings.connected_apps.reconnect', 'Reconnect')
              : unlinkOnly
                ? t('settings.connected_apps.unlink')
                : t('settings.connected_apps.link')}
          </Button>
        </Box>
      </Box>
      {needsReconnect && (
        <Typography level="body-xs" sx={{ color: 'warning.600', fontSize: '12px' }}>
          {t(
            'settings.connected_apps.connection_expired',
            'Connection expired. Reconnect to keep using this integration, or unlink it.'
          )}
        </Typography>
      )}
    </Box>
  );
};

/** Grid items for the Connected Apps section. Renders nothing when the feature is off. */
const ComposioConnectedApps = () => {
  const queryClient = useQueryClient();
  const { data: status } = useComposioConnections();

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const result = params.get('composio');
    if (!result) return;
    if (result === 'connected') {
      const name = getComposioIntegration(params.get('app'))?.name;
      toast.success(name ? `${name} connected successfully!` : 'App connected successfully!');
    } else if (result === 'error') {
      toast.error('Could not connect the app. Please try again.', { duration: 6000 });
    }
    params.delete('composio');
    params.delete('app');
    const query = params.toString();
    window.history.replaceState(
      null,
      '',
      `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`
    );
    void queryClient.invalidateQueries({ queryKey: COMPOSIO_CONNECTIONS_KEY });
  }, [queryClient]);

  if (!status) return null;

  return (
    <>
      {COMPOSIO_INTEGRATIONS.map(integration => {
        const enabled = status.enabledApps.includes(integration.id);
        const connection = pickConnection(status.connections, integration.id);
        if (!enabled && !connection) return null;
        return (
          <ComposioAppRow key={integration.id} integration={integration} connection={connection} enabled={enabled} />
        );
      })}
    </>
  );
};

export default ComposioConnectedApps;
