import type { Story, StoryDefault } from './ladleTypes';
import Chip from '@mui/joy/Chip';
import Sheet from '@mui/joy/Sheet';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { HostConnectFailure } from '@shared/hostProtocol';
import { HostErrorDetail } from '../chat/HostStatus';

/*
 * A remote host's Connections card while Desktop keeps retrying it: the latest attempt's failure
 * (HostConnectionState.lastFailure, shown through hostPresentation retryFailure) sits under the
 * status. The stderr texts are what OpenSSH writes.
 */

function RetryingCard({ status, detail, failure }: { status: string; detail: string; failure: HostConnectFailure }) {
  return (
    <Sheet variant="outlined" sx={{ borderRadius: 'sm', px: 1.5, py: 1.25, width: 480 }}>
      <Stack spacing={1}>
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
          <Typography level="title-sm" sx={{ flex: 1 }}>
            home-server
          </Typography>
          <Chip size="sm" variant="soft" color={status === 'Reconnecting' ? 'warning' : 'neutral'}>
            {status}
          </Chip>
        </Stack>
        <Typography level="body-xs" textColor="text.secondary">
          {detail}
        </Typography>
        <HostErrorDetail failure={failure} color="warning" route={null} testId="story-retry-failure" />
      </Stack>
    </Sheet>
  );
}

export const RetryFailures: Story = () => (
  <Stack spacing={1.5} sx={{ p: 2 }}>
    <RetryingCard
      status="Reconnecting"
      detail="Attempt 5"
      failure={{
        kind: 'sshFailed',
        detail: 'ssh: Could not resolve hostname home-server: nodename nor servname provided, or not known',
        stderrTail: 'ssh: Could not resolve hostname home-server: nodename nor servname provided, or not known\n',
      }}
    />
    <RetryingCard
      status="Reconnecting"
      detail="Attempt 2"
      failure={{
        kind: 'sshFailed',
        detail: 'ssh: connect to host 192.168.1.20 port 22: Connection refused',
        stderrTail: 'ssh: connect to host 192.168.1.20 port 22: Connection refused\n',
      }}
    />
    <RetryingCard
      status="Offline"
      detail="Could not be reached. It keeps trying in the background."
      failure={{
        kind: 'sshFailed',
        detail: 'ssh: connect to host home-server port 22: Operation timed out',
        stderrTail: 'ssh: connect to host home-server port 22: Operation timed out\n',
      }}
    />
  </Stack>
);

export default { title: 'Hosts / Retry failures' } satisfies StoryDefault;
