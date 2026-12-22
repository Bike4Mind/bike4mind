import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import IconButton from '@mui/joy/IconButton';
import Sheet from '@mui/joy/Sheet';
import Stack from '@mui/joy/Stack';
import Tooltip from '@mui/joy/Tooltip';
import Typography from '@mui/joy/Typography';
import type { ChatQueuedMessage } from '@shared/chat';
import { ClockIcon, CloseIcon } from './icons';
import { queuedPreview, queuedSendsPreview } from './queuedMessages';
import { AUTOMATIC_TAGS } from './relayRows';

type RowProps = {
  message: ChatQueuedMessage;
  onCancel: (queuedId: string) => void;
  onSendNow?: (queuedId: string) => void;
  canSendNow: boolean;
  showHint: boolean;
};

const previewClampSx = {
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  // A message that grew by appending stays readable, without letting a long one take over the view.
  display: '-webkit-box',
  WebkitLineClamp: 3,
  WebkitBoxOrient: 'vertical',
  overflow: 'hidden',
} as const;

function CancelButton({ message, onCancel }: Pick<RowProps, 'message' | 'onCancel'>) {
  return (
    <IconButton
      size="sm"
      variant="plain"
      color="neutral"
      onClick={() => onCancel(message.id)}
      aria-label={message.relay ? 'Do not run this message' : 'Cancel this queued message'}
      data-testid="thread-queued-cancel-btn"
    >
      <CloseIcon />
    </IconButton>
  );
}

/**
 * The user's own queued message, drawn as the bubble it will become: same place, same width, but
 * an outline with a dashed edge, so it reads as theirs and as not sent yet. Once main takes it the
 * thread draws the real bubble with "Sent while working" where this caption was (MessageThread's
 * UserTurn), so the two states read as one.
 */
function DraftBubbleRow({ message, onCancel, onSendNow, canSendNow, showHint }: RowProps) {
  const attachmentCount = message.attachments?.length ?? 0;
  // Several sends merged into one message: the newest stays readable rather than vanishing
  // under the line clamp, and the caption says they go as one.
  const sendsPreview = queuedSendsPreview(message);
  return (
    <Stack alignItems="flex-end" spacing={0.25} data-testid="thread-queued-message" data-draft="true">
      <Sheet
        variant="outlined"
        color="primary"
        sx={{
          px: 2,
          py: 1.25,
          borderRadius: 'lg',
          borderStyle: 'dashed',
          bgcolor: 'transparent',
          maxWidth: '85%',
          minWidth: 0,
        }}
      >
        {sendsPreview ? (
          <>
            <Typography level="body-xs" textColor="text.tertiary" noWrap data-testid="thread-queued-earlier">
              {sendsPreview.earlier}
            </Typography>
            <Box sx={{ my: 0.75, borderTop: '1px dashed', borderColor: 'neutral.outlinedBorder' }} aria-hidden />
            <Typography
              level="body-sm"
              textColor="text.secondary"
              sx={previewClampSx}
              data-testid="thread-queued-newest"
            >
              {sendsPreview.newest}
            </Typography>
          </>
        ) : (
          <Typography level="body-sm" textColor="text.secondary" sx={previewClampSx}>
            {queuedPreview(message)}
          </Typography>
        )}
      </Sheet>

      <Stack
        direction="row"
        alignItems="center"
        justifyContent="flex-end"
        flexWrap="wrap"
        useFlexGap
        columnGap={0.75}
        sx={{ maxWidth: '100%' }}
      >
        <Typography
          level="body-xs"
          textColor="text.tertiary"
          sx={{ textAlign: 'right' }}
          data-testid="thread-queued-label"
        >
          {/* Inline rather than a startDecorator: a decorator turns this into a flex row, which
              eats the spaces around the separator and leaves the icon stranded when it wraps. */}
          <span>
            <Box component="span" sx={{ display: 'inline-flex', verticalAlign: 'middle', mr: 0.5 }}>
              <ClockIcon size={12} />
            </Box>
            <Typography component="span" fontWeight="lg" textColor="text.secondary">
              Queued
            </Typography>
            {sendsPreview && (
              <span data-testid="thread-queued-count">{` \u00b7 ${sendsPreview.count} messages, sent together`}</span>
            )}
            {showHint && (
              <>
                {' \u00b7 '}
                <Typography component="span" data-testid="thread-queued-hint">
                  goes in at the next step, or when the reply ends
                </Typography>
              </>
            )}
            {attachmentCount > 0 && ` \u00b7 +${attachmentCount}`}
          </span>
        </Typography>

        {canSendNow && onSendNow && (
          // Words, not an icon: the click stops the running reply, and the label has to say so
          // before the click rather than in a tooltip after a hover.
          <Tooltip title="Stop the current reply and send this message now" size="sm">
            <Button
              size="sm"
              variant="outlined"
              color="neutral"
              sx={{ whiteSpace: 'nowrap' }}
              onClick={() => onSendNow(message.id)}
              aria-label="Stop the reply and send this message now"
              data-testid="thread-queued-send-now-btn"
            >
              Stop and send
            </Button>
          </Tooltip>
        )}
        <CancelButton message={message} onCancel={onCancel} />
      </Stack>
    </Stack>
  );
}

/**
 * A message the user did not write: a relay from another conversation, or an automatic notice.
 * Named by its source and kept in a box, never drawn as the user's bubble, so it cannot read as
 * their own words about to go out. No "Stop and send" either: jumping the user's turn with
 * someone else's words is not something they asked for, and main refuses it too.
 */
function SourcedRow({ message, onCancel }: RowProps) {
  return (
    <Stack
      direction="row"
      alignItems="flex-start"
      spacing={1.5}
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
      <Typography
        level="body-xs"
        textColor="text.secondary"
        fontWeight="lg"
        noWrap
        sx={{ flexShrink: 0, pt: 0.25, maxWidth: 160 }}
        data-testid="thread-queued-label"
      >
        {message.automatic ? AUTOMATIC_TAGS[message.automatic.kind] : `From ${message.relay?.fromTitle ?? ''}`}
      </Typography>
      <Typography level="body-sm" sx={{ ...previewClampSx, flex: 1, minWidth: 0 }}>
        {queuedPreview(message)}
      </Typography>
      {message.attachments && message.attachments.length > 0 && (
        <Typography level="body-xs" textColor="text.tertiary" sx={{ flexShrink: 0 }}>
          +{message.attachments.length}
        </Typography>
      )}
      <CancelButton message={message} onCancel={onCancel} />
    </Stack>
  );
}

/**
 * What is waiting to be sent, drawn after the latest turn.
 *
 * Never styled like a sent message: a queued one has to read as still in the user's hands, so it
 * is an outline rather than a filled bubble and carries the one control that takes it back. A
 * queue nobody can see into or cancel would be worse than no queue at all - the user would have no
 * way to tell what is about to be said on their behalf.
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
    <Stack spacing={1} data-testid="thread-queued-list">
      {messages.map(message => {
        const props = { message, onCancel, onSendNow, canSendNow, showHint };
        return message.relay || message.automatic ? (
          <SourcedRow key={message.id} {...props} />
        ) : (
          <DraftBubbleRow key={message.id} {...props} />
        );
      })}
    </Stack>
  );
}
