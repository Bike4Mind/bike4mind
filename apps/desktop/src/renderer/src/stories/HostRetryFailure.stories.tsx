import type { Story, StoryDefault } from './ladleTypes';
import Box from '@mui/joy/Box';
import type { HostConnectionState } from '@shared/hostConnection';
import type { HostConnectFailure } from '@shared/hostProtocol';
import { chatBackedHostBridge } from '../__fixtures__/chatBackedHostBridge';
import { ConnectionsSettings } from '../chat/ConnectionsSettings';

/*
 * Settings > Connections for a remote host Desktop keeps retrying: the latest attempt's failure
 * (HostConnectionState.lastFailure, shown through hostPresentation retryFailure) sits under the
 * status. The stderr texts are what OpenSSH writes.
 */

const HOST_ID = 'home-server';

function stubBridge(state: HostConnectionState) {
  const host = window as unknown as { b4m?: Record<string, unknown> };
  host.b4m = {
    ...host.b4m,
    host: chatBackedHostBridge({
      remote: { hostId: HOST_ID, label: 'home-server', state },
      aliases: [{ alias: 'home-server', hostId: HOST_ID }],
      descriptions: { 'home-server': { alias: 'home-server', hostname: 'home-server', user: 'dev', port: 22 } },
    }),
    update: { getState: async () => ({ currentVersion: '2.0.0' }) },
    auth: { signIn: async () => undefined },
    shell: { openExternal: async () => undefined },
    chat: { pickProjectDirectory: async () => null },
  };
}

function Retrying({ state }: { state: HostConnectionState }) {
  stubBridge(state);
  return (
    <Box sx={{ p: 2, width: 640 }}>
      <ConnectionsSettings />
    </Box>
  );
}

const unresolved: HostConnectFailure = {
  kind: 'sshFailed',
  detail: 'ssh: Could not resolve hostname home-server: nodename nor servname provided, or not known',
  stderrTail: 'ssh: Could not resolve hostname home-server: nodename nor servname provided, or not known\n',
};

const unknownKey: HostConnectFailure = {
  kind: 'sshFailed',
  detail: 'Host key verification failed.',
  stderrTail:
    'No ED25519 host key is known for home-server and you have requested strict checking.\nHost key verification failed.\n',
};

export const NameNotResolved: Story = () => (
  <Retrying state={{ status: 'reconnecting', attempt: 5, nextRetryAt: Date.now() + 30_000, lastFailure: unresolved }} />
);

export const UnknownHostKey: Story = () => (
  <Retrying state={{ status: 'reconnecting', attempt: 2, nextRetryAt: Date.now() + 2_000, lastFailure: unknownKey }} />
);

export const Unreachable: Story = () => (
  <Retrying
    state={{
      status: 'offline',
      reason: 'unreachable',
      lastSeenAt: Date.now() - 3_600_000,
      lastFailure: {
        kind: 'sshFailed',
        detail: 'ssh: connect to host home-server port 22: Operation timed out',
        stderrTail: 'ssh: connect to host home-server port 22: Operation timed out\n',
      },
    }}
  />
);

export default { title: 'Hosts / Retry failures' } satisfies StoryDefault;
