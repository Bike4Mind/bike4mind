import { useEffect, useRef } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import IconButton from '@mui/joy/IconButton';
import Stack from '@mui/joy/Stack';
import Tooltip from '@mui/joy/Tooltip';
import Typography from '@mui/joy/Typography';
import type { ChatMessage } from '@shared/chat';
import { hostChat } from '../../../host/hostChat';
import { servingHostIds, useHostEntries } from '../../../host/hostRegistry';
import { useHostSessionCapabilities } from '../../../host/sessionCapabilities';
import { useSessionHost } from '../../../host/sessionHost';
import { ArrowRightIcon, ClapperIcon, CloseIcon, PlusIcon } from '../../icons';
import { MessageThread } from '../../MessageThread';
import { ReplyBox, useSessionMessages } from '../../orchestrator/AgentPeekDrawer';
import { skillsSourceFor, useSkills } from '../../useSkills';
import { studioColor, studioPanelSx } from '../design/studioTokens';

/** Wide enough for the cut player and its Export controls; the editor keeps the rest of a large window. */
export const DIRECT_PANEL_WIDTH = 'clamp(440px, 38vw, 560px)';

/** Counts the production tool calls that finished, so the editor reloads once per change the director made. */
export const finishedProductionCalls = (messages: readonly ChatMessage[]): number =>
  messages.reduce(
    (count, message) =>
      count +
      (message.toolCalls ?? []).filter(call => call.name.startsWith('production_') && call.status === 'done').length,
    0
  );

/**
 * The directed session's chat beside the production editor, as web Studio's DirectChatPanel: the transcript with its
 * approval cards, and a reply box. Reports whether a turn is running, so the editor can pause its own saves.
 */
export function DirectPanel({
  sessionId,
  onRunningChange,
  onProductionChanged,
  onClose,
  onOpenInChat,
  onNewDirection,
}: {
  sessionId: string;
  onRunningChange: (running: boolean) => void;
  onProductionChanged: () => void;
  onClose: () => void;
  onOpenInChat?: (sessionId: string) => void;
  onNewDirection?: () => void;
}) {
  const hostId = useSessionHost(sessionId);
  const capabilities = useHostSessionCapabilities(hostId);
  const hostEntries = useHostEntries();
  const skills = useSkills(
    { sessionId },
    skillsSourceFor(hostId, capabilities, servingHostIds(hostEntries).includes(hostId))
  );
  const { messages, loadError, inFlight } = useSessionMessages(sessionId, '', true);
  const changes = finishedProductionCalls(messages);

  const runningRef = useRef(onRunningChange);
  const changedRef = useRef(onProductionChanged);
  useEffect(() => {
    runningRef.current = onRunningChange;
    changedRef.current = onProductionChanged;
  });
  useEffect(() => runningRef.current(inFlight), [inFlight]);
  useEffect(() => () => runningRef.current(false), []);
  const seen = useRef<{ changes: number; inFlight: boolean } | null>(null);
  useEffect(() => {
    const before = seen.current;
    seen.current = { changes, inFlight };
    if (before && (before.changes !== changes || (before.inFlight && !inFlight))) changedRef.current();
  }, [changes, inFlight]);

  const stop = () => void hostChat.stopReply(sessionId);

  return (
    <Box
      role="region"
      aria-label="Direct chat"
      data-testid="studio-production-direct-panel"
      sx={{
        ...studioPanelSx,
        width: { xs: '100%', lg: DIRECT_PANEL_WIDTH },
        flexShrink: 0,
        height: { xs: 560, lg: 'calc(100vh - 160px)' },
        minHeight: 420,
        display: 'flex',
        flexDirection: 'column',
        gap: 1,
        p: 1.5,
        position: { lg: 'sticky' },
        top: { lg: 0 },
      }}
    >
      <Stack direction="row" alignItems="center" spacing={1}>
        <Box
          component="span"
          sx={{ display: 'inline-flex', color: studioColor('accent') }}
          data-testid="studio-production-direct-icon"
        >
          <ClapperIcon />
        </Box>
        <Typography level="title-sm" sx={{ flex: 1, color: studioColor('text-strong') }}>
          Direct
        </Typography>
        {inFlight && (
          <Typography
            level="body-xs"
            sx={{ color: studioColor('text-muted') }}
            data-testid="studio-production-direct-running"
          >
            Directing...
          </Typography>
        )}
        {onNewDirection && (
          <Tooltip title="New direction" size="sm">
            {/* A disabled button gets no pointer events, so the wrapper carries the hover. */}
            <span>
              <IconButton
                size="sm"
                variant="plain"
                color="neutral"
                aria-label="New direction"
                disabled={inFlight}
                onClick={onNewDirection}
                data-testid="studio-production-direct-new-btn"
              >
                <PlusIcon />
              </IconButton>
            </span>
          </Tooltip>
        )}
        {onOpenInChat && (
          <Tooltip title="Open in Chat" size="sm">
            <IconButton
              size="sm"
              variant="plain"
              color="neutral"
              aria-label="Open in Chat"
              onClick={() => onOpenInChat(sessionId)}
              data-testid="studio-production-direct-open-chat-btn"
            >
              <ArrowRightIcon />
            </IconButton>
          </Tooltip>
        )}
        <Tooltip title="Close" size="sm">
          <IconButton
            size="sm"
            variant="plain"
            color="neutral"
            aria-label="Close the Direct chat"
            onClick={onClose}
            data-testid="studio-production-direct-close-btn"
          >
            <CloseIcon />
          </IconButton>
        </Tooltip>
      </Stack>
      {loadError && (
        <Typography level="body-xs" sx={{ color: studioColor('danger') }}>
          {loadError}
        </Typography>
      )}
      <Box
        sx={{
          display: 'flex',
          flex: '1 1 0',
          minHeight: 0,
          overflow: 'hidden',
          '--joy-fontSize-md': '0.875rem',
          '--joy-fontSize-sm': '0.8125rem',
          '& > *': { minWidth: 0 },
        }}
      >
        <MessageThread
          compact
          messages={messages}
          sessionId={sessionId}
          streaming={inFlight}
          onRespond={(approvalId, answer) => void hostChat.respondToApproval(sessionId, approvalId, answer)}
          onContinue={() => void hostChat.continueTurn(sessionId)}
        />
      </Box>
      <ReplyBox
        key={JSON.stringify([hostId, sessionId])}
        agentId={sessionId}
        hostId={hostId}
        canAttach={capabilities.attachments}
        skills={skills}
        onSent={() => undefined}
        actionButton={
          inFlight ? (
            <Button
              size="sm"
              variant="outlined"
              color="danger"
              onClick={stop}
              data-testid="studio-production-direct-stop-btn"
            >
              Stop
            </Button>
          ) : null
        }
        stopTurn={{ streaming: inFlight, stop }}
      />
    </Box>
  );
}
