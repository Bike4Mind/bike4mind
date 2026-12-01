import { FC, useState } from 'react';
import { Alert, Box, Button, CircularProgress, FormControl, FormLabel, Input, Stack, Typography } from '@mui/joy';
import { SLACK_CHANNEL_ID_PATTERN } from '@bike4mind/common';
import {
  useGetOrgSlackAppReadChannels,
  useSetOrgSlackChannelAppRead,
} from '@client/app/hooks/data/useOrgSlackWorkspace';
import { toast } from 'sonner';

interface OrgSlackAppReadProps {
  organizationId: string;
}

/**
 * Org-admin control for which channels members of this organization may read inside the app.
 * Off for every channel until enabled here. Sibling of OrgSlackApiPosting; the two opt-ins are independent.
 */
const OrgSlackAppRead: FC<OrgSlackAppReadProps> = ({ organizationId }) => {
  const { data: channels, isLoading, isError } = useGetOrgSlackAppReadChannels(organizationId);
  const setAppRead = useSetOrgSlackChannelAppRead(organizationId);
  const [channelId, setChannelId] = useState('');
  const [inviteHint, setInviteHint] = useState<string | null>(null);

  const trimmedChannelId = channelId.trim();
  const channelIdValid = SLACK_CHANNEL_ID_PATTERN.test(trimmedChannelId);

  // The mutation's onError already toasts the failure, so a rejected save just ends here.
  const handleEnable = async () => {
    const saved = await setAppRead.mutateAsync({ channelId: trimmedChannelId, appReadEnabled: true }).catch(() => null);
    if (!saved) return;
    setInviteHint(saved.botIsMember === false ? saved.channelId : null);
    setChannelId('');
    toast.success(`In-app reading enabled for ${saved.channelId}`);
  };

  const handleDisable = async (id: string) => {
    const saved = await setAppRead.mutateAsync({ channelId: id, appReadEnabled: false }).catch(() => null);
    if (!saved) return;
    if (inviteHint === id) setInviteHint(null);
    toast.success(`In-app reading disabled for ${id}`);
  };

  return (
    <Stack spacing={1.5} data-testid="org-slack-app-read">
      <Typography level="title-sm">In-app channel reading</Typography>
      <Typography level="body-sm" color="neutral">
        Let members of this organization see a channel&apos;s recent messages inside the app. Every channel is off until
        you enable it here.
      </Typography>

      {isLoading && <CircularProgress size="sm" />}
      {isError && (
        <Alert color="danger" variant="soft" size="sm">
          Failed to load in-app reading channels.
        </Alert>
      )}
      {channels && channels.length > 0 && (
        <Stack spacing={1}>
          {channels.map(channel => (
            <Stack key={channel.channelId} direction="row" alignItems="center" justifyContent="space-between" gap={1}>
              <Typography level="body-sm" fontFamily="code">
                {channel.channelId}
              </Typography>
              <Button
                data-testid={`org-slack-app-read-disable-${channel.channelId}`}
                size="sm"
                variant="outlined"
                color="neutral"
                onClick={() => handleDisable(channel.channelId)}
                disabled={setAppRead.isPending}
              >
                Disable
              </Button>
            </Stack>
          ))}
        </Stack>
      )}

      {inviteHint && (
        <Alert color="warning" variant="soft" size="sm" data-testid="org-slack-app-read-invite-hint">
          The bot is not in {inviteHint} yet. Invite it in Slack (/invite @&lt;bot name&gt;) so it can read the channel.
        </Alert>
      )}

      <Stack direction={{ xs: 'column', sm: 'row' }} gap={1} alignItems={{ sm: 'flex-end' }}>
        <FormControl sx={{ flex: 1 }}>
          <FormLabel>Channel ID</FormLabel>
          <Input
            size="sm"
            placeholder="C0123ABCDEF"
            value={channelId}
            onChange={event => setChannelId(event.target.value)}
            slotProps={{ input: { 'data-testid': 'org-slack-app-read-channel-input' } }}
          />
        </FormControl>
        <Box>
          <Button
            data-testid="org-slack-app-read-enable-btn"
            size="sm"
            onClick={handleEnable}
            disabled={!channelIdValid}
            loading={setAppRead.isPending}
          >
            Enable
          </Button>
        </Box>
      </Stack>
    </Stack>
  );
};

export default OrgSlackAppRead;
