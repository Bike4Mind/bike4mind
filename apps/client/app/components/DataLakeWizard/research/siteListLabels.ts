import type { ColorPaletteProp } from '@mui/joy/styles';
import type { SvgIconComponent } from '@mui/icons-material';
import BlockIcon from '@mui/icons-material/Block';
import CheckCircleOutlineIcon from '@mui/icons-material/CheckCircleOutline';
import VisibilityOutlinedIcon from '@mui/icons-material/VisibilityOutlined';

export type SiteListKey = 'trusted' | 'review' | 'blocked';

export const SITE_LIST_KEYS: readonly SiteListKey[] = ['trusted', 'review', 'blocked'];

export const SITE_LIST_LABELS: Record<
  SiteListKey,
  { title: string; subtitle: string; color: ColorPaletteProp; Icon: SvgIconComponent }
> = {
  trusted: { title: 'Always use', subtitle: 'Always grab', color: 'success', Icon: CheckCircleOutlineIcon },
  review: { title: 'Ask me first', subtitle: 'Show me, let me decide', color: 'warning', Icon: VisibilityOutlinedIcon },
  blocked: { title: 'Never use', subtitle: 'Never listen to these', color: 'danger', Icon: BlockIcon },
};
