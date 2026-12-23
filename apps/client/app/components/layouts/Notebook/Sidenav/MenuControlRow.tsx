import type { ReactNode } from 'react';
import { Box, Typography } from '@mui/joy';
import type { Theme } from '@mui/joy/styles';

type MenuControlRowProps = {
  icon: ReactNode;
  label: string;
  testId: string;
  /** The inline control at the end of the row, usually a MenuPill. */
  children: ReactNode;
};

/**
 * A profile-menu row that holds an inline control instead of acting on click (Theme, Text size).
 * The control's buttons carry the `menuitem*` roles so ProfileMenu's roving focus reaches them.
 */
export function MenuControlRow({ icon, label, testId, children }: MenuControlRowProps) {
  return (
    <Box
      role="group"
      aria-label={label}
      data-testid={testId}
      sx={theme => ({
        display: 'flex',
        alignItems: 'center',
        // On a phone at a large text size the control drops below the label instead of covering it.
        flexWrap: 'wrap',
        columnGap: '12px',
        px: '10px',
        minHeight: '40px',
        color: theme.palette.sidenav?.navItemText,
      })}
    >
      <Box
        sx={theme => ({
          width: 22,
          height: 22,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          '--Icon-color': theme.palette.text.tertiary,
        })}
      >
        {icon}
      </Box>
      <Typography level="body-sm" sx={{ flex: '1 0 auto', color: 'inherit', fontSize: '14px', fontWeight: 400 }}>
        {label}
      </Typography>
      {children}
    </Box>
  );
}

/** The outlined pill that groups a MenuControlRow's buttons. `dense` fits a 32px menu row. */
export function MenuPill({ children, dense = false }: { children: ReactNode; dense?: boolean }) {
  return (
    <Box
      sx={theme => ({
        display: 'flex',
        alignItems: 'center',
        ml: 'auto',
        gap: dense ? 0 : '2px',
        p: dense ? '1px' : '2px',
        border: `1px solid ${theme.palette.neutral.outlinedBorder}`,
        borderRadius: '999px',
      })}
    >
      {children}
    </Box>
  );
}

/**
 * A pill button. Selected matches a selected notebook/project; unselected uses the same hover
 * background as a notebook row.
 */
export const menuPillButtonSx =
  (selected: boolean, dense = false) =>
  (theme: Theme) => ({
    borderRadius: '999px',
    minHeight: dense ? 20 : 26,
    minWidth: dense ? 20 : 26,
    ...(selected
      ? {
          backgroundColor: theme.palette.notebooklist.focusedBackground,
          '&:hover': { backgroundColor: theme.palette.notebooklist.focusedBackground },
        }
      : {
          '&:hover': { backgroundColor: theme.palette.notebooklist.hoverBg },
        }),
  });
