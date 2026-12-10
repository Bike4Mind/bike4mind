import React, { useLayoutEffect, useRef } from 'react';
import { Box, Tooltip, Typography } from '@mui/joy';
import HistoryToggleOffOutlinedIcon from '@mui/icons-material/HistoryToggleOffOutlined';
import InfoOutlinedIcon from '@mui/icons-material/InfoOutlined';
import { ADMIN_ASSISTANT_SURFACE, isTemporarySession } from '@bike4mind/common';
import { useTemporaryChatPillAnchor } from '@client/app/stores/useTemporaryChatPillAnchor';
import { TEMPORARY_CHAT_INTRO_TEXT } from './TemporaryChatIntro';

/**
 * A temporary chat the user started from /new. The admin assistant's chats are temporary too, but they
 * keep their own retention, so the "deleted as soon as you close it" explanation would be wrong there.
 */
export const isUserTemporaryChat = (
  session: { retentionMode?: string | null; surface?: string | null } | null | undefined
): boolean => isTemporarySession(session) && session?.surface !== ADMIN_ASSISTANT_SURFACE;

const stopPropagation = (event: React.SyntheticEvent) => event.stopPropagation();

type TemporaryChatPillProps = {
  /** `label` shows the icon, "Temporary chat" and an info icon; `icon` is the clock alone, for tight headers. */
  variant?: 'label' | 'icon';
  /** Report the pill's place so ClientOutdatedBanner drops below it; only the desktop top bar's centred pill. */
  reportAnchor?: boolean;
};

/**
 * Marks an open temporary chat in a header: the top bar's centre on desktop, the phone header and the
 * floating and docked chat headers. Grey frosted glass like the scroll-to-bottom button (SessionMiddle),
 * not the blue of the New version available pill: a status, not something to act on. The full
 * explanation is in the tooltip, shared with the new-chat splash (TemporaryChatIntro).
 */
const TemporaryChatPill: React.FC<TemporaryChatPillProps> = ({ variant = 'label', reportAnchor = false }) => {
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!reportAnchor || !el) return;
    const report = () => {
      const rect = el.getBoundingClientRect();
      // Hidden (display: none, as SessionTop below 600px): leave the banner where it is.
      const anchor = rect.width ? { centerX: rect.left + rect.width / 2, bottom: rect.bottom } : null;
      useTemporaryChatPillAnchor.setState({ anchor });
    };
    report();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(report);
    observer?.observe(el);
    observer?.observe(document.documentElement);
    window.addEventListener('resize', report);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', report);
      useTemporaryChatPillAnchor.setState({ anchor: null });
    };
  }, [reportAnchor]);

  const iconOnly = variant === 'icon';
  return (
    <Tooltip
      title={TEMPORARY_CHAT_INTRO_TEXT}
      placement="bottom"
      variant="soft"
      enterTouchDelay={0}
      sx={{ maxWidth: 320 }}
    >
      <Box
        ref={ref}
        data-testid="temporary-chat-pill"
        role="status"
        aria-label={iconOnly ? 'Temporary chat' : undefined}
        tabIndex={0}
        // The floating chat's title bar is a drag handle: a tap here opens the explanation, not a drag.
        onMouseDown={stopPropagation}
        onTouchStart={stopPropagation}
        onPointerDown={stopPropagation}
        sx={theme => ({
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: '6px',
          flexShrink: 0,
          // 32px: the height of the search bar and icon buttons it sits between.
          height: '32px',
          width: iconOnly ? '32px' : undefined,
          px: iconOnly ? 0 : '12px',
          borderRadius: '999px',
          whiteSpace: 'nowrap',
          cursor: 'default',
          color: 'text.primary',
          // Same glass as the scroll-to-bottom button: the solid background is the fallback where
          // color-mix is unsupported, and saturate keeps what is behind from going grey.
          background: theme.vars.palette.background.surface,
          backgroundColor: `color-mix(in srgb, ${theme.vars.palette.background.surface} 55%, transparent)`,
          backdropFilter: 'blur(12px) saturate(160%)',
          WebkitBackdropFilter: 'blur(12px) saturate(160%)',
          border: '1px solid',
          borderColor: 'border.soft',
          '&:focus-visible': { outline: `2px solid ${theme.vars.palette.focusVisible}`, outlineOffset: '2px' },
        })}
      >
        <HistoryToggleOffOutlinedIcon sx={{ fontSize: iconOnly ? 18 : 16, color: 'inherit' }} />
        {!iconOnly && (
          <>
            <Typography level="body-xs" sx={{ color: 'inherit', fontWeight: 500 }}>
              Temporary chat
            </Typography>
            <InfoOutlinedIcon sx={{ fontSize: 15, color: 'text.tertiary' }} />
          </>
        )}
      </Box>
    </Tooltip>
  );
};

export default TemporaryChatPill;
