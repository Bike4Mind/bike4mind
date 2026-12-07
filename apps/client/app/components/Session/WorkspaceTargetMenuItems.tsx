import type { SurfaceId, WorkspaceSurface, WorkspaceSurfaceIconKey } from '@bike4mind/common';
import { MenuItem, Typography } from '@mui/joy';
import CheckIcon from '@mui/icons-material/Check';
import ForumOutlinedIcon from '@mui/icons-material/ForumOutlined';
import TempleBuddhistOutlinedIcon from '@mui/icons-material/TempleBuddhistOutlined';
import { FC, ReactNode } from 'react';

// Opti's glyph must match its row in the sidebar nav (layouts/Notebook/Sidenav/SidenavNav.tsx).
const WORKSPACE_ICONS: Record<WorkspaceSurfaceIconKey, ReactNode> = {
  notebook: <ForumOutlinedIcon />,
  opti: <TempleBuddhistOutlinedIcon />,
};

/** Test-id suffix for a workspace: the surface string, or `main` for the main notebook list. */
export const workspaceTestIdSuffix = (id: SurfaceId): string => id ?? 'main';

/**
 * Menu items, one per workspace, for the "Clone to" / "Fork into" / "Move to" session actions.
 * With `label` they render as an indented group under that heading; without one, as plain items
 * (a submenu's panel names them already). `currentId`, when given, is checked; the caller orders
 * `targets`.
 */
const WorkspaceTargetMenuItems: FC<{
  label?: string;
  targets: WorkspaceSurface[];
  currentId?: SurfaceId;
  /** Prefix of each item's data-testid, completed with `-<surface>` (see workspaceTestIdSuffix). */
  testIdPrefix: string;
  onSelect: (target: WorkspaceSurface) => void;
  disabled?: boolean;
}> = ({ label, targets, currentId, testIdPrefix, onSelect, disabled }) => (
  <>
    {label && (
      <Typography
        level="body-xs"
        data-testid={`${testIdPrefix}-label`}
        sx={{ px: 1.5, pt: 0.75, pb: 0.25, color: 'text.tertiary', fontWeight: 600 }}
      >
        {label}
      </Typography>
    )}
    {targets.map(target => (
      <MenuItem
        key={workspaceTestIdSuffix(target.id)}
        data-testid={`${testIdPrefix}-${workspaceTestIdSuffix(target.id)}`}
        onClick={() => onSelect(target)}
        disabled={disabled}
        sx={label ? { pl: 2.5 } : undefined}
      >
        {WORKSPACE_ICONS[target.iconKey]}
        {target.label}
        {currentId !== undefined && target.id === currentId && (
          <CheckIcon fontSize="small" sx={{ ml: 'auto' }} aria-label="current workspace" />
        )}
      </MenuItem>
    ))}
  </>
);

export default WorkspaceTargetMenuItems;
