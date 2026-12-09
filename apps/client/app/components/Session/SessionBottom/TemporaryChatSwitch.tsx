import React, { useEffect, useRef } from 'react';
import { useLocation } from '@tanstack/react-router';
import Switch from '@mui/joy/Switch';
import Tooltip from '@mui/joy/Tooltip';
import Typography from '@mui/joy/Typography';
import { TEMPORARY_SESSION_RETENTION_DAYS } from '@bike4mind/common';
import { useTemporaryChat } from '@client/app/stores/useTemporaryChat';

/**
 * The Temporary chat switch, shown only on /new outside a project: a project chat is shared context,
 * and the server drops the project from a temporary session anyway. Leaving /new resets it, so the
 * next new chat starts as an ordinary notebook (useSendMessage restores it when the creating send fails).
 */
const TemporaryChatSwitch: React.FC = () => {
  const location = useLocation();
  const onNew = location.pathname === '/new';
  const search = location.search as { projectId?: string } | undefined;
  const inProject = !!search?.projectId;
  const enabled = useTemporaryChat(s => s.enabled);
  const setEnabled = useTemporaryChat(s => s.setEnabled);

  const firstRun = useRef(true);

  // A fresh visit to /new starts off; a failed creating send that returned here restored it.
  useEffect(() => {
    const state = useTemporaryChat.getState();
    if (!onNew || inProject || (firstRun.current && !state.restored)) state.reset();
    else if (state.restored) state.clearRestored();
    firstRun.current = false;
  }, [onNew, inProject]);

  if (!onNew || inProject) return null;

  return (
    <Tooltip
      title={`Not saved to your notebooks; deleted after ${TEMPORARY_SESSION_RETENTION_DAYS} days`}
      disableInteractive
    >
      <Typography
        component="label"
        level="body-sm"
        startDecorator={
          <Switch
            size="sm"
            checked={enabled}
            onChange={event => setEnabled(event.target.checked)}
            slotProps={{ input: { 'aria-label': 'Temporary chat', 'data-testid': 'temporary-chat-switch' } as object }}
          />
        }
        sx={{ whiteSpace: 'nowrap', cursor: 'pointer', gap: 1 }}
      >
        Temporary
      </Typography>
    </Tooltip>
  );
};

export default TemporaryChatSwitch;
