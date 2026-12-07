import { useEffect, useRef } from 'react';
import { Box, Button, CircularProgress, IconButton, Tooltip, Typography } from '@mui/joy';
import CloseIcon from '@mui/icons-material/Close';
import { Link } from '@tanstack/react-router';
import { NotebookFilepondProvider } from '@client/app/components/Session/NotebookFilepondProvider';
import SessionBottom from '@client/app/components/Session/SessionBottom';
import SessionMiddle from '@client/app/components/Session/SessionMiddle';
import { ChatCompletionProvider } from '@client/app/contexts/ChatCompletionContext';
import { useSessions } from '@client/app/contexts/SessionsContext';
import { useSubscribeToSession, useSubscribeToSessionQuests } from '@client/app/hooks/data/sessions';
import { useStreamingState } from '@client/app/hooks/useStreamingState';

type DirectChatPanelProps = {
  sessionId: string;
  onClose: () => void;
};

/**
 * A Direct run's notebook beside the production editor: its messages and a composer for follow-ups. The chat
 * components follow the app-wide current session, so the panel opens this one and renders nothing of the chat until
 * it is current; the queued Direct launch (useProgrammaticSubmit) is sent from here once it is. Mirrors the docked
 * body of SessionContainer.
 */
const DirectChatPanel = ({ sessionId, onClose }: DirectChatPanelProps) => {
  const { changeSession, currentSessionId } = useSessions();
  const isCurrent = currentSessionId === sessionId;
  // changeSession leaves the current session alone when the open fails; this keeps it from retrying every render.
  const attemptedRef = useRef<string | null>(null);
  useEffect(() => {
    if (isCurrent || attemptedRef.current === sessionId) return;
    attemptedRef.current = sessionId;
    void changeSession(sessionId);
  }, [changeSession, isCurrent, sessionId]);

  const isStreaming = useStreamingState(s => s.isStreamingSession(sessionId));
  useSubscribeToSessionQuests(sessionId, isStreaming);
  useSubscribeToSession(sessionId);

  return (
    <Box
      data-testid="production-direct-chat-panel"
      sx={{
        display: 'flex',
        flexDirection: 'column',
        flexShrink: 0,
        width: { xs: '100%', lg: 420 },
        height: { xs: 560, lg: 'calc(100vh - 160px)' },
        minHeight: 420,
        position: { lg: 'sticky' },
        top: { lg: 0 },
        overflow: 'hidden',
        border: '1px solid',
        borderColor: 'divider',
        borderRadius: '8px',
        backgroundColor: 'background.body',
      }}
    >
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          gap: 1,
          height: 48,
          px: 2,
          flexShrink: 0,
          borderBottom: '1px solid',
          borderColor: 'divider',
          backgroundColor: 'background.surface',
        }}
      >
        <Typography level="title-sm" sx={{ flex: 1 }}>
          Direct chat
        </Typography>
        <Button
          component={Link}
          to={`/notebooks/${sessionId}`}
          size="sm"
          variant="plain"
          data-testid="production-direct-chat-open-full-link"
        >
          Open full chat
        </Button>
        <Tooltip title="Close chat" disableInteractive>
          <IconButton
            size="sm"
            variant="plain"
            color="neutral"
            onClick={onClose}
            aria-label="Close chat"
            data-testid="production-direct-chat-close-btn"
          >
            <CloseIcon sx={{ fontSize: 16 }} />
          </IconButton>
        </Tooltip>
      </Box>
      {isCurrent ? (
        <NotebookFilepondProvider>
          <ChatCompletionProvider sessionId={sessionId}>
            <Box sx={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', pl: 2, pr: 1 }}>
              <SessionMiddle isFullWidth={false} sessionId={sessionId} />
            </Box>
            <Box sx={{ flexShrink: 0, width: '100%' }}>
              <SessionBottom />
            </Box>
          </ChatCompletionProvider>
        </NotebookFilepondProvider>
      ) : (
        <Box sx={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <CircularProgress size="sm" data-testid="production-direct-chat-loading" />
        </Box>
      )}
    </Box>
  );
};

export default DirectChatPanel;
