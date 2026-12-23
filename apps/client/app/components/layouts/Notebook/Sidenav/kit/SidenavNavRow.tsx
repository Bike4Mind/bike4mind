import { Box, Typography, type BoxProps } from '@mui/joy';
import AddIcon from '@mui/icons-material/Add';
import type { ElementType, HTMLAttributes, KeyboardEvent, ReactNode, SyntheticEvent } from 'react';
import { SIDENAV } from './metrics';
import { iconSlotSx, navLabelSx, navRowSx, newActionTileSx } from './styles';

export const NavIcon = ({ children }: { children: ReactNode }) => <Box sx={iconSlotSx}>{children}</Box>;

export const NewActionIcon = () => (
  <Box sx={newActionTileSx}>
    <AddIcon sx={{ fontSize: '16px', color: '#fff' }} />
  </Box>
);

const tagInset = (SIDENAV.rowHeight - SIDENAV.tagHeight) / 2;

const trailingSlotSx = {
  ml: 'auto',
  mr: `${tagInset - SIDENAV.rowPadX}px`,
  display: 'flex',
  // Shrinks only on a line of its own, where the tag (navTagSx) then ellipsizes inside the row.
  minWidth: 0,
  '&:empty': { display: 'none' },
} as const;

// A tag that does not fit beside the label (large text on a phone) wraps under it rather than
// squeezing the label; the padding keeps a one-line row at SIDENAV.rowHeight.
const taggedRowSx = {
  flexWrap: 'wrap',
  height: 'auto',
  py: `${tagInset}px`,
  rowGap: `${tagInset}px`,
} as const;

export type SidenavNavRowProps = {
  icon: ReactNode;
  label: ReactNode;
  active?: boolean;
  disabled?: boolean;
  trailing?: ReactNode;
  onClick?: (e: SyntheticEvent<HTMLElement>) => void;
  component?: ElementType;
  to?: string;
  href?: string;
  type?: 'button';
  sx?: BoxProps['sx'];
} & Omit<HTMLAttributes<HTMLElement>, 'onClick' | 'children'> & {
    [dataAttr: `data-${string}`]: string | undefined;
  };

export const SidenavNavRow = ({
  icon,
  label,
  active = false,
  disabled = false,
  trailing,
  onClick,
  component,
  sx,
  ...rest
}: SidenavNavRowProps) => {
  const activate = (e: SyntheticEvent<HTMLElement>) => {
    // A disabled link row must not follow its href, which Enter still clicks through pointer-events: none.
    if (disabled) {
      e.preventDefault();
      return;
    }
    onClick?.(e);
  };
  // A caller-chosen element (a router Link, a <button>) brings its own semantics and keyboard.
  const asButton = component === undefined;
  return (
    <Box
      component={component}
      {...rest}
      {...(asButton && {
        role: 'button',
        tabIndex: 0,
        onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            activate(e);
          }
        },
      })}
      aria-current={active ? 'page' : undefined}
      aria-disabled={disabled || undefined}
      onClick={activate}
      sx={[
        theme => ({
          ...navRowSx(theme, active),
          ...(trailing ? taggedRowSx : undefined),
          ...(disabled && { opacity: 0.5, pointerEvents: 'none' }),
        }),
        ...(Array.isArray(sx) ? sx : [sx]),
      ]}
    >
      {icon}
      <Typography level="body-sm" sx={navLabelSx} noWrap>
        {label}
      </Typography>
      {/* Pulled into the row's padding so the tag sits evenly inset on three sides, and dropped
          when empty so a tag that renders nothing leaves the row as if it had none. */}
      {trailing && <Box sx={trailingSlotSx}>{trailing}</Box>}
    </Box>
  );
};
