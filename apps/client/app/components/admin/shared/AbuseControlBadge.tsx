import { Box } from '@mui/joy';
import type { AbuseControlGroup } from '@bike4mind/common';
import { StatusChip } from './StatusChip';

/** "Abuse control" chip for a setting tagged with an abuse-control group; renders nothing otherwise. */
export function AbuseControlBadge({
  settingKey,
  abuseControl,
  hidden,
}: {
  settingKey: string;
  abuseControl?: AbuseControlGroup;
  hidden?: boolean;
}) {
  if (!abuseControl || hidden) return null;
  return (
    <Box component="span" sx={{ ml: 1 }}>
      <StatusChip tone="neutral" label="Abuse control" data-testid={`admin-setting-${settingKey}-abuse-badge`} />
    </Box>
  );
}
