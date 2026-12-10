import React from 'react';
import { Box } from '@mui/joy';
import { isTemporarySession } from '@bike4mind/common';
import { useSessions } from '@client/app/contexts/SessionsContext';
import TemporaryChatBanner from './TemporaryChatBanner';

/**
 * Shows TemporaryChatBanner for an open temporary chat. On /new the splash explains the choice instead
 * (TemporaryChatIntro). Rendered by SessionContainer outside the SessionTop wrapper, hidden below 600px.
 */
const TemporaryChatMarker: React.FC = () => {
  const { currentSession } = useSessions();
  if (!isTemporarySession(currentSession)) return null;
  return (
    <Box sx={{ flexShrink: 0, px: '8px' }}>
      <TemporaryChatBanner />
    </Box>
  );
};

export default TemporaryChatMarker;
