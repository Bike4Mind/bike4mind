import { FC, ReactNode, createContext, useContext, useRef } from 'react';
import { Box, useTheme } from '@mui/joy';
import type { SxProps } from '@mui/joy/styles/types';
import { useOverflowCompact } from '@client/app/components/Session/AISettings/useOverflowCompact';
import { useIsMobile } from '@client/app/hooks/useIsMobile';
import { orange } from '@client/app/utils/themes/colors';

interface ComposerStatusLineProps {
  left?: ReactNode;
  right?: ReactNode;
  sx?: SxProps;
}

const ITEM_GAP = '8px';

/** Item height: taller on phones so each one is easy to tap. Every item on the line uses it. */
export const STATUS_ITEM_HEIGHT = { xs: '32px', sm: '24px' };

// The composer box's fill with a touch of the text colour mixed in: opaque, so it reads the same over
// the page (the bare meters on the right) and over the framed items' own fill (the left side).
const panelTint = (pct: number) =>
  `color-mix(in srgb, var(--joy-palette-background-panel), var(--joy-palette-text-primary) ${pct}%)`;

/** Hover and press for every item on the line, framed or bare, so they all answer alike. */
export const STATUS_HOVER_BG = panelTint(6);
export const STATUS_ACTIVE_BG = panelTint(10);

/**
 * Joy variables giving a plain Button or MenuButton the line's text and hover colours; the variables
 * rather than `&:hover` in sx, which loses to Joy's own rule. `color` (a CSS colour) replaces the
 * grey text in both states.
 */
export const statusItemVars = (color?: string) =>
  ({
    '--variant-plainColor': color ?? 'var(--joy-palette-text-tertiary)',
    '--variant-plainHoverColor': color ?? 'var(--joy-palette-text-primary)',
    '--variant-plainHoverBg': STATUS_HOVER_BG,
    '--variant-plainActiveBg': STATUS_ACTIVE_BG,
  }) as const;

/** The warning orange of the line (low balance, Research Mode without models), readable in both modes. */
export const useStatusWarningColor = () => (useTheme().palette.mode === 'dark' ? orange[450] : orange[600]);

/**
 * A framed item for the line's left side (NotebookFilesChip, ResearchModeIndicator): what the user
 * put into the chat, drawn in the composer box's own fill and border (SessionBottom) to set it apart
 * from the quiet meters on the right. Same height as every item, so the line never grows. For a
 * plain Joy Button; `color` (a CSS colour) tints the text and icon only.
 */
export const statusPillSx = (color?: string) =>
  ({
    height: STATUS_ITEM_HEIGHT,
    minHeight: STATUS_ITEM_HEIGHT,
    // Icon-only when compact: at least square, so it is as easy to tap as it is tall.
    minWidth: STATUS_ITEM_HEIGHT,
    px: '8px',
    '--Button-gap': '4px',
    border: '1px solid',
    borderColor: 'border.solid',
    borderRadius: '6px',
    whiteSpace: 'nowrap',
    fontSize: '12px',
    fontWeight: 400,
    fontVariantNumeric: 'tabular-nums',
    // On a light page the panel fill is nearly the page's own, which leaves the frames looking empty.
    // Swapped through a variable: a background under the scheme selector would outrank Joy's hover.
    '--status-pill-bg': 'var(--joy-palette-background-panel)',
    '[data-joy-color-scheme="light"] &': { '--status-pill-bg': 'var(--joy-palette-common-white)' },
    backgroundColor: 'var(--status-pill-bg)',
    ...statusItemVars(color),
    // Framed, so a step brighter at rest than the bare meters.
    ...(!color && { '--variant-plainColor': 'var(--joy-palette-text-secondary)' }),
  }) as const;

const StatusLineCompactContext = createContext(false);

/**
 * True on phones and when the status line has run out of room: its items drop their words and keep
 * an icon and a number (NotebookFilesChip, ResearchModeIndicator, CreditBalanceChipView), the full
 * wording moving to their tooltip and accessible name.
 */
export const useStatusLineCompact = () => useContext(StatusLineCompactContext);

/**
 * Quiet line above the composer box for notebook and account state (the notebook's files and
 * Research Mode on the left, context and the balance on the right). What travels with the message
 * stays inside the box. The caller sizes it to match the box, since the two are siblings.
 */
const ComposerStatusLine: FC<ComposerStatusLineProps> = ({ left, right, sx }) => {
  // The left side is the one that gives way (minWidth 0), so its overflow is the signal. It takes all
  // the free space (flex 1) rather than hugging its items: once they shrink to icons, a hugging box
  // would shrink with them and never measure wide enough to expand again.
  const leftRef = useRef<HTMLDivElement>(null);
  const compact = useOverflowCompact(leftRef);
  // Phones always show icons and numbers: the files and Research Mode lose their words, the balance
  // its "credits". Context is a percentage either way.
  const isMobile = useIsMobile();
  const lineCompact = compact || isMobile;

  return (
    <StatusLineCompactContext.Provider value={lineCompact}>
      <Box
        data-testid="composer-status-line"
        data-compact={lineCompact || undefined}
        sx={[
          {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 1,
            // Flush with the composer box's frame; a caller whose box has no side frame passes its
            // inner padding instead (SessionBottom).
            px: 0,
            // 40px tall with the 24px items, 48px on phones. SessionMiddle's scroll-to-bottom button
            // hangs into this line by its height minus 16px - keep in sync.
            pt: '8px',
            pb: '8px',
          },
          ...(Array.isArray(sx) ? sx : [sx]),
        ]}
      >
        {/* One gap between items on both sides; each item adds its own ~6px padding on top. */}
        <Box
          ref={leftRef}
          sx={{
            display: 'flex',
            alignItems: 'center',
            gap: ITEM_GAP,
            flex: 1,
            minWidth: 0,
            // Items keep their width instead of squeezing their text into each other, so running out
            // of room shows up as overflow - the signal that collapses them.
            '& > *': { flexShrink: 0 },
          }}
        >
          {left}
        </Box>
        {/* The right side is bare text whose own padding would hold it in from the edge: pull it out
            by that padding (the items' px 0.75) so the text, like the left frames, meets the edge. */}
        <Box sx={{ display: 'flex', alignItems: 'center', gap: ITEM_GAP, flexShrink: 0, mr: '-6px' }}>{right}</Box>
      </Box>
    </StatusLineCompactContext.Provider>
  );
};

export default ComposerStatusLine;
