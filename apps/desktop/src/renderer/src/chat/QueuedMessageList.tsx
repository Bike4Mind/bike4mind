import Button from '@mui/joy/Button';
import IconButton from '@mui/joy/IconButton';
import Stack from '@mui/joy/Stack';
import Tooltip from '@mui/joy/Tooltip';
import Typography from '@mui/joy/Typography';
import type { ChatQueuedMessage } from '@shared/chat';
import { CloseIcon } from './icons';
import { queuedPreview } from './queuedMessages';
import { AUTOMATIC_TAGS } from './relayRows';

/**
 * What is waiting to be sent, drawn after the latest turn.
 *
 * Deliberately not styled like a sent message: a queued one has to read as still in the user's
 * hands, so it carries the one control that takes it back. A queue nobody can see into or cancel
 * would be worse than no queue at all - the user would have no way to tell what is about to be
 * said on their behalf.
 *
 * Normally exactly one row: sending again while a message is pending appends to that message.
 * It still maps over a list so a release that hands back more than one has somewhere to draw.
 */
export function QueuedMessageList({
  messages,
  onCancel,
  onSendNow,
  canSendNow = false,
  showHint = false,
}: {
  messages: readonly ChatQueuedMessage[];
  onCancel: (queuedId: string) => void;
  /** Interrupt the live reply and run this one next. Omitted where there is nothing to interrupt. */
  onSendNow?: (queuedId: string) => void;
  /**
   * Whether a reply is actually running. Without one the control would have nothing to cut in
   * front of: the queue is about to drain by itself, so "now" and "wait" mean the same thing.
   */
  canSendNow?: boolean;
  /**
   * Say when a typed message goes in. Off in the child-agent drawer, which carries its own note.
   * Hedged on purpose: main takes it at the next step boundary when the turn has one, and
   * otherwise as a turn of its own once the reply ends.
   */
  showHint?: boolean;
}) {
  if (messages.length === 0) return null;

  return (
    <Stack spacing={0.5} data-testid="thread-queued-list">
      {messages.map(message => (
        <Stack
          key={message.id}
          direction="row"
          alignItems="flex-start"
          spacing={1}
          sx={{
            borderRadius: 'sm',
            border: '1px dashed',
            borderColor: 'neutral.outlinedBorder',
            bgcolor: 'background.level1',
            px: 1,
            py: 0.75,
          }}
          data-testid="thread-queued-message"
          data-relay={message.relay ? 'true' : undefined}
        >
          {/* A relayed message is named by its sender, not labelled "Queued": the user did not
              write it, and a row that does not say so reads as their own text about to go out. */}
          <Typography
            level="body-xs"
            textColor="text.tertiary"
            noWrap
            sx={{ flexShrink: 0, alignSelf: 'flex-start', pt: 0.25, maxWidth: 160 }}
          >
            {message.automatic
              ? AUTOMATIC_TAGS[message.automatic.kind]
              : message.relay
                ? `From ${message.relay.fromTitle}`
                : 'Queued'}
          </Typography>

          <Stack sx={{ flex: 1, minWidth: 0 }} spacing={0.25}>
            <Typography
              level="body-sm"
              sx={{
                whiteSpace: 'pre-wrap',
                overflowWrap: 'anywhere',
                // A message that grew by appending stays readable, without letting a long one
                // take over the view.
                display: '-webkit-box',
                WebkitLineClamp: 3,
                WebkitBoxOrient: 'vertical',
                overflow: 'hidden',
              }}
            >
              {queuedPreview(message)}
            </Typography>
            {showHint && !message.relay && !message.automatic && (
              <Typography level="body-xs" textColor="text.tertiary" data-testid="thread-queued-hint">
                Goes in at the next step, or when the reply ends
              </Typography>
            )}
          </Stack>

          {message.attachments && message.attachments.length > 0 && (
            <Typography level="body-xs" textColor="text.tertiary" sx={{ flexShrink: 0 }}>
              +{message.attachments.length}
            </Typography>
          )}

          {/* Never on a relay: jumping the user's own turn with another conversation's words is
              not something they asked for. Main refuses it too - this is so the row agrees. */}
          {canSendNow && onSendNow && !message.relay && !message.automatic && (
            // Words, not an icon: the click stops the running reply, and the label has to say so
            // before the click rather than in a tooltip after a hover.
            <Tooltip title="Stop the current reply and send this message now" size="sm">
              <Button
                size="sm"
                variant="outlined"
                color="neutral"
                sx={{ alignSelf: 'flex-start', flexShrink: 0, whiteSpace: 'nowrap' }}
                onClick={() => onSendNow(message.id)}
                aria-label="Stop the reply and send this message now"
                data-testid="thread-queued-send-now-btn"
              >
                Stop and send
              </Button>
            </Tooltip>
          )}

          <IconButton
            size="sm"
            variant="plain"
            color="neutral"
            sx={{ alignSelf: 'flex-start' }}
            onClick={() => onCancel(message.id)}
            aria-label={message.relay ? 'Do not run this message' : 'Cancel this queued message'}
            data-testid="thread-queued-cancel-btn"
          >
            <CloseIcon />
          </IconButton>
        </Stack>
      ))}
    </Stack>
  );
}
