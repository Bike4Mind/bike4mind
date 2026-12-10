import React from 'react';
import { Box } from '@mui/joy';
import { isTemporarySession } from '@bike4mind/common';
import { useSessions } from '@client/app/contexts/SessionsContext';
import { useTemporaryChat } from '@client/app/stores/useTemporaryChat';
import TemporaryChatBanner from './TemporaryChatBanner';

/**
 * Shows TemporaryChatBanner for an open temporary chat, or on /new while the Temporary chat button is on.
 * Rendered by SessionContainer outside the SessionTop wrapper, which is hidden below 600px.
 */
const TemporaryChatMarker: React.FC = () => {
  const { currentSession, currentSessionId } = useSessions();
  // With no session yet this is /new, the only place the choice can be on (it resets on leaving).
  const temporaryChatOn = useTemporaryChat(s => s.enabled);
  if (!isTemporarySession(currentSession) && !(!currentSessionId && temporaryChatOn)) return null;
  return (
    <Box sx={{ flexShrink: 0, px: '8px' }}>
      <TemporaryChatBanner />
    </Box>
  );
};

export default TemporaryChatMarker;
