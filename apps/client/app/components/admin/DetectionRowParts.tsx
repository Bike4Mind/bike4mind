import React from 'react';
import { Box, IconButton, Stack, Typography } from '@mui/joy';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import { adminFocus } from './shared/adminStyles';
import { HasPaidChip, type PaidChip } from './HasPaidChip';
import { SpendingNowChip, type SpendingNow } from './SpendingNowChip';

/** Cells shared by a single detection's row and a case's row, so the two line up under one header. */

const muted = { color: 'admin.inkMuted' } as const;

/** The first cell: the control that opens the row's details, who it is about and what flagged them. */
export const WhoCell: React.FC<{
  who: string;
  /** Heads the case's section, where a detection's row is only a row. */
  heading?: boolean;
  flaggedBy: string;
  /** Shown here on a phone, where the "Last seen" column is left out. */
  lastSeen: React.ReactNode;
  open: boolean;
  onToggle: () => void;
  panelId: string;
  toggleTestId: string;
  children?: React.ReactNode;
}> = ({ who, heading = false, flaggedBy, lastSeen, open, onToggle, panelId, toggleTestId, children }) => (
  <Stack
    direction={{ xs: 'row-reverse', sm: 'row' }}
    justifyContent={{ xs: 'space-between', sm: 'flex-start' }}
    gap={0.75}
    alignItems="center"
    sx={{ minWidth: 0 }}
  >
    <IconButton
      size="sm"
      variant="plain"
      color="neutral"
      aria-expanded={open}
      aria-controls={open ? panelId : undefined}
      aria-label={`${open ? 'Hide' : 'Show'} details for ${who}`}
      onClick={onToggle}
      data-testid={toggleTestId}
      sx={{
        ...adminFocus,
        flexShrink: 0,
        ml: { xs: 0, sm: -0.75 },
        mr: { xs: -0.75, sm: 0 },
        '& svg': {
          transition: 'transform 120ms',
          transform: open ? 'rotate(90deg)' : 'none',
          '@media (prefers-reduced-motion: reduce)': { transition: 'none' },
        },
      }}
    >
      <ChevronRightIcon />
    </IconButton>
    <Box sx={{ minWidth: 0 }}>
      <Typography
        component={heading ? 'h2' : 'div'}
        level="body-sm"
        fontWeight={500}
        noWrap
        title={who}
        sx={{ color: 'admin.ink' }}
      >
        {who}
      </Typography>
      <Typography level="body-xs" sx={{ ...muted, whiteSpace: 'normal' }}>
        {flaggedBy}
        <Box
          component="span"
          sx={{
            display: { xs: 'inline', sm: 'none' },
            '&& time': { display: 'inline', fontSize: 'inherit', color: 'inherit' },
          }}
          data-testid={`${toggleTestId}-last-seen`}
        >
          {' \u00b7 '}
          {lastSeen}
        </Box>
      </Typography>
      {children}
    </Box>
  </Stack>
);

export const CreditsLeftCell: React.FC<{
  /** Null when a balance could not be read; undefined when the row names no account. */
  credits: number | null | undefined;
  spending: SpendingNow | undefined;
  paid?: PaidChip;
  testId: string;
}> = ({ credits, spending, paid, testId }) => (
  <Stack
    direction={{ xs: 'row', sm: 'column' }}
    flexWrap="wrap"
    gap={0.375}
    columnGap={{ xs: 0.75, sm: 0.375 }}
    alignItems={{ xs: 'center', sm: 'flex-end' }}
    sx={{ minWidth: 0 }}
  >
    <Typography level="body-sm" sx={credits === undefined ? muted : { color: 'admin.ink' }} data-testid={testId}>
      {credits === undefined ? '-' : credits === null ? 'Unknown' : credits.toLocaleString()}
    </Typography>
    {spending && <SpendingNowChip spending={spending} testId={`${testId}-spending-now`} />}
    {paid && <HasPaidChip paid={paid} testId={`${testId}-has-paid`} />}
  </Stack>
);
