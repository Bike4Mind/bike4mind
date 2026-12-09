import React from 'react';
import { Box, Typography } from '@mui/joy';
import HistoryToggleOffIcon from '@mui/icons-material/HistoryToggleOff';
import { TEMPORARY_SESSION_RETENTION_DAYS } from '@bike4mind/common';

export const TEMPORARY_CHAT_COPY = {
  title: 'Temporary chat',
  kept: 'Works normally while open and uses credits as usual.',
  notKept: 'Not in your notebook list or search, and cannot be shared, exported to a file or used for memory.',
  deletion: `Deleted ${TEMPORARY_SESSION_RETENTION_DAYS} days after it was started.`,
} as const;

/** Marks the open chat as temporary; shown for a temporary session and on /new while the switch is on. */
const TemporaryChatBanner: React.FC = () => (
  <Box
    data-testid="temporary-chat-marker"
    role="status"
    sx={{
      display: 'flex',
      alignItems: 'flex-start',
      gap: 1,
      width: '100%',
      mt: 1,
      px: 1.5,
      py: 1,
      borderRadius: 'sm',
      border: '1px solid',
      borderColor: 'neutral.outlinedBorder',
      backgroundColor: 'background.level1',
      flexWrap: 'wrap',
    }}
  >
    <HistoryToggleOffIcon sx={{ fontSize: 18, mt: '2px', color: 'text.secondary' }} />
    <Box sx={{ flex: 1, minWidth: 0 }}>
      <Typography level="title-sm">{TEMPORARY_CHAT_COPY.title}</Typography>
      <Typography level="body-xs" textColor="text.secondary">
        {TEMPORARY_CHAT_COPY.kept} {TEMPORARY_CHAT_COPY.notKept} {TEMPORARY_CHAT_COPY.deletion}
      </Typography>
    </Box>
  </Box>
);

export default TemporaryChatBanner;
