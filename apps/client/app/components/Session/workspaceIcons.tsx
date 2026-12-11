import type { WorkspaceSurfaceIconKey } from '@bike4mind/common';
import ForumOutlinedIcon from '@mui/icons-material/ForumOutlined';
import TempleBuddhistOutlinedIcon from '@mui/icons-material/TempleBuddhistOutlined';
import WidgetsOutlinedIcon from '@mui/icons-material/WidgetsOutlined';
import type { ComponentProps, ComponentType } from 'react';

type IconProps = ComponentProps<typeof ForumOutlinedIcon>;

// Icon keys a contributed workspace may name; an unknown key draws the generic glyph.
const WORKSPACE_ICONS: Readonly<Record<string, ComponentType<IconProps>>> = {
  notebook: ForumOutlinedIcon,
  temple: TempleBuddhistOutlinedIcon,
};

/** The glyph for a workspace, shared by the sidebar nav row and the clone/fork/move menus. */
export function WorkspaceIcon({ iconKey, ...props }: { iconKey: WorkspaceSurfaceIconKey } & IconProps) {
  const Icon = Object.prototype.hasOwnProperty.call(WORKSPACE_ICONS, iconKey)
    ? WORKSPACE_ICONS[iconKey]
    : WidgetsOutlinedIcon;
  return <Icon {...props} />;
}
