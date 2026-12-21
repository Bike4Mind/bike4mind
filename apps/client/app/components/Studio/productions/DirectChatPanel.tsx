import { useEffect, useRef, useState } from 'react';
import { Box, Button, CircularProgress, IconButton, Stack, Tooltip, Typography } from '@mui/joy';
import AddCommentOutlinedIcon from '@mui/icons-material/AddCommentOutlined';
import CloseIcon from '@mui/icons-material/Close';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import { Link } from '@tanstack/react-router';
import type { StudioCompositionResponse } from '@bike4mind/common';
import { NotebookFilepondProvider } from '@client/app/components/Session/NotebookFilepondProvider';
import SessionBottom from '@client/app/components/Session/SessionBottom';
import SessionMiddle from '@client/app/components/Session/SessionMiddle';
import { ChatCompletionProvider } from '@client/app/contexts/ChatCompletionContext';
import { useSessions } from '@client/app/contexts/SessionsContext';
import { useSubscribeToSession, useSubscribeToSessionQuests } from '@client/app/hooks/data/sessions';
import { useChatInput } from '@client/app/hooks/useChatInput';
import { useStreamingState } from '@client/app/hooks/useStreamingState';
import { DirectDialog } from './DirectButton';
import DirectProgressTracker from './DirectProgressTracker';
import { directFollowUps } from './directFollowUps';
import type { DirectProgress } from './useDirectRunProgress';

type DirectChatPanelProps = {
  sessionId: string;
  composition: StudioCompositionResponse;
  /** The latest run's steps in this session (useDirectRunProgress). */
  progress: DirectProgress;
  isRunning: boolean;
  onExport: () => void;
  onClose: () => void;
};

/**
 * A Direct run's notebook beside the production editor: the run's progress, its messages, follow-up suggestions and
 * a composer. The chat components follow the app-wide current session, so the panel opens this one and renders
 * nothing of the chat until it is current; the queued Direct launch (useProgrammaticSubmit) is sent from here once it
 * is. Mirrors the docked body of SessionContainer.
 */
const DirectChatPanel = ({ sessionId, composition, progress, isRunning, onExport, onClose }: DirectChatPanelProps) => {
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
  const setProgrammaticSubmit = useChatInput(state => state.setProgrammaticSubmit);
  const [newChatOpen, setNewChatOpen] = useState(false);

  const followUps = progress.started && !isRunning ? directFollowUps(composition, progress) : [];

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
        <Tooltip title="New Direct chat" disableInteractive>
          <span>
            <IconButton
              size="sm"
              variant="plain"
              color="neutral"
              disabled={isRunning}
              onClick={() => setNewChatOpen(true)}
              aria-label="New Direct chat"
              data-testid="production-direct-chat-new-btn"
            >
              <AddCommentOutlinedIcon sx={{ fontSize: 16 }} />
            </IconButton>
          </span>
        </Tooltip>
        <Tooltip title="Open full chat" disableInteractive>
          <IconButton
            component={Link}
            to={`/notebooks/${sessionId}`}
            size="sm"
            variant="plain"
            color="neutral"
            aria-label="Open full chat"
            data-testid="production-direct-chat-open-full-link"
          >
            <OpenInNewIcon sx={{ fontSize: 16 }} />
          </IconButton>
        </Tooltip>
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
      {progress.started && <DirectProgressTracker progress={progress} />}
      {isCurrent ? (
        <NotebookFilepondProvider>
          <ChatCompletionProvider sessionId={sessionId}>
            <Box sx={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', pl: 2, pr: 1 }}>
              <SessionMiddle isFullWidth={false} sessionId={sessionId} />
            </Box>
            {followUps.length > 0 && (
              <Stack
                direction="row"
                spacing={0.75}
                flexWrap="wrap"
                useFlexGap
                data-testid="production-direct-followups"
                sx={{ px: 2, pt: 1, flexShrink: 0 }}
              >
                {followUps.map(chip => (
                  <Button
                    key={chip.id}
                    size="sm"
                    variant={'action' in chip ? 'solid' : 'outlined'}
                    color={'action' in chip ? 'primary' : 'neutral'}
                    onClick={() => ('action' in chip ? onExport() : setProgrammaticSubmit(chip.message))}
                    data-testid={`production-direct-followup-${chip.id}`}
                    sx={{ borderRadius: '16px', minHeight: 28 }}
                  >
                    {chip.label}
                  </Button>
                ))}
              </Stack>
            )}
            {/* On phones SessionBottom sizes its box to the screen (100vw); this panel is narrower and clips it. */}
            <Box sx={{ flexShrink: 0, width: '100%', '& .session-bottom-container': { width: '100%' } }}>
              <SessionBottom />
            </Box>
          </ChatCompletionProvider>
        </NotebookFilepondProvider>
      ) : (
        <Box sx={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <CircularProgress size="sm" data-testid="production-direct-chat-loading" />
        </Box>
      )}
      {newChatOpen && <DirectDialog composition={composition} open onClose={() => setNewChatOpen(false)} />}
    </Box>
  );
};

export default DirectChatPanel;
