import { FC, type ReactNode, useRef, useState } from 'react';
import { Box, Typography, Tooltip, useTheme } from '@mui/joy';

const creditFormat = new Intl.NumberFormat('en-US');

interface PromptCacheExpiryHintProps {
  children: ReactNode;
  /** What the next message pays to re-cache the chat now that the cache is gone; null hides the hint. */
  credits: number | null;
}

/** Tints the TTL chip amber once the cache has expired; the cost shows on hover or focus. */
const PromptCacheExpiryHint: FC<PromptCacheExpiryHintProps> = ({ children, credits }) => {
  const theme = useTheme();
  const anchorRef = useRef<HTMLDivElement>(null);
  const dark = theme.palette.mode === 'dark';
  const expired = credits !== null;
  const [pointed, setPointed] = useState(false);
  const open = expired && pointed;

  const bg = dark ? '#3b2a0e' : '#fdf6cf';
  const border = dark ? 'rgba(234, 179, 8, 0.45)' : 'rgba(180, 122, 6, 0.4)';
  const accent = dark ? '#f2c14e' : '#9a6b00';

  return (
    <Tooltip
      arrow
      placement="top-end"
      describeChild
      open={open}
      onOpen={() => setPointed(true)}
      onClose={() => setPointed(false)}
      variant="outlined"
      // Stay inside floating/docked window layers, but escape the opaque composer wrapper.
      slotProps={{
        root: {
          open,
          container: () => anchorRef.current?.closest<HTMLElement>('[data-chat-overlay-root]') ?? document.body,
        },
      }}
      // Menus (1500) and file drops (1300) stay above it.
      sx={{
        zIndex: 1200,
        px: 1.25,
        py: 0.75,
        borderRadius: '8px',
        background: bg,
        borderColor: border,
        boxShadow: dark ? '0 4px 12px rgba(0, 0, 0, 0.35)' : '0 4px 12px rgba(120, 80, 0, 0.12)',
        '& .MuiTooltip-arrow::before': { borderTopColor: bg, borderRightColor: bg },
      }}
      title={
        expired ? (
          <Box
            data-testid="prompt-cache-expiry-hint"
            sx={{ display: 'flex', flexDirection: 'column', gap: '2px', whiteSpace: 'nowrap' }}
          >
            <Typography sx={{ fontSize: '12px', lineHeight: '16px', fontWeight: 600, color: 'text.primary' }}>
              Cache expired
            </Typography>
            <Typography sx={{ fontSize: '12px', lineHeight: '16px', color: 'text.tertiary' }}>
              Next message about {creditFormat.format(credits)} credits
            </Typography>
          </Box>
        ) : (
          ''
        )
      }
    >
      <Box
        ref={anchorRef}
        data-testid="prompt-cache-expiry-anchor"
        data-expired={expired || undefined}
        sx={{
          display: 'flex',
          // Outranks the chip's own neutral colour, hover included; Joy paints the icon from its own token.
          '&[data-expired] > button, &[data-expired] > button:hover': { color: accent, '--Icon-color': 'currentColor' },
        }}
      >
        {children}
      </Box>
    </Tooltip>
  );
};

export default PromptCacheExpiryHint;
