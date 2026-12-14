import { useId } from 'react';
import Box from '@mui/joy/Box';
import type { DialogueLook } from './dialogueTokens';
import type { SceneDefinition } from './sceneDefinition';

/** A border of whole pixels with notched corners, the pixel-art way, plus a hard drop shadow; no radius. */
const pixelFrame = (width: number, INK: string) =>
  [
    `0 -${width}px 0 0 ${INK}`,
    `0 ${width}px 0 0 ${INK}`,
    `-${width}px 0 0 0 ${INK}`,
    `${width}px 0 0 0 ${INK}`,
    `${width * 2}px ${width * 3}px 0 0 rgba(0, 0, 0, 0.3)`,
  ].join(', ');

/**
 * The host's latest reply as a speech bubble beside it, for while the conversation is out of sight:
 * its opening line or two, and the way to the whole reply.
 */
export function ReplyBubble({
  look,
  testId,
  anchor,
  board,
  snippet,
  onOpenConversation,
  onDismiss,
}: {
  look: DialogueLook;
  testId: string;
  anchor: SceneDefinition['map']['reply'];
  /** Kept clear of on a narrow scene. */
  board: SceneDefinition['map']['board'];
  snippet: string;
  onOpenConversation(): void;
  onDismiss(): void;
}) {
  const snippetId = useId();
  const { bubble } = look;
  const INK = bubble.border;
  const action = {
    p: 0,
    border: 0,
    bgcolor: 'transparent',
    color: bubble.ink,
    font: 'inherit',
    cursor: 'pointer',
    textUnderlineOffset: '2px',
    '&:hover': { color: bubble.link, textDecoration: 'underline' },
    '&:active': { color: bubble.linkActive },
    '&:focus-visible': { outline: `2px solid ${bubble.link}`, outlineOffset: 2 },
  } as const;
  // Ends just beside the host, its tail pointing at it. On a narrow scene the 180px floor would reach
  // over the quest board; shrink instead.
  const side =
    'right' in anchor
      ? {
          right: `${anchor.right}%`,
          maxWidth: `calc(${100 - anchor.right}% - ${board.left + board.width}%)`,
          tail: { right: -11, borderWidth: '7px 0 7px 9px', borderColor: `transparent transparent transparent ${INK}` },
        }
      : {
          left: `${anchor.left}%`,
          maxWidth: `calc(${board.left > anchor.left ? board.left : 100}% - ${anchor.left}%)`,
          tail: { left: -11, borderWidth: '7px 9px 7px 0', borderColor: `transparent ${INK} transparent transparent` },
        };
  const { tail, ...edge } = side;
  return (
    <Box
      data-testid={`${testId}-reply-bubble`}
      role="status"
      sx={{
        position: 'absolute',
        top: `${anchor.top}%`,
        ...edge,
        zIndex: 250,
        width: 'clamp(180px, 34%, 320px)',
        px: '0.75em',
        py: '0.5em',
        boxShadow: pixelFrame(2, INK),
        bgcolor: bubble.replyFill,
        color: bubble.ink,
        fontSize: 'clamp(11px, 2.4cqh, 14px)',
        lineHeight: 1.35,
        '&::after': {
          content: '""',
          position: 'absolute',
          top: '60%',
          borderStyle: 'solid',
          ...tail,
        },
      }}
    >
      <Box
        component="button"
        type="button"
        aria-label="Open conversation"
        aria-describedby={snippetId}
        onClick={onOpenConversation}
        sx={{
          ...action,
          display: 'block',
          width: '100%',
          textAlign: 'left',
          '&::before': { content: '""', position: 'absolute', inset: 0 },
          '&:focus-visible': { outline: 'none' },
          '&:focus-visible::before': { outline: `2px solid ${bubble.link}`, outlineOffset: 3 },
        }}
      >
        <Box
          component="span"
          id={snippetId}
          data-testid={`${testId}-reply-text`}
          sx={{ display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}
        >
          {snippet}
        </Box>
      </Box>
      <Box sx={{ display: 'flex', justifyContent: 'flex-end', mt: '0.35em' }}>
        <Box
          component="button"
          type="button"
          onClick={onDismiss}
          sx={{ ...action, position: 'relative', fontWeight: 500 }}
          data-testid={`${testId}-reply-dismiss-btn`}
        >
          Dismiss
        </Box>
      </Box>
    </Box>
  );
}
