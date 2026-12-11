import { brandAlpha, grayAlpha } from '@client/app/utils/themes/colors';

/*
 * The composer's + menu rows (AttachFileButton), shared with the chat settings menu
 * (ChatSettingsMenu) so the two menus look the same.
 */

// The green square toggle the Tools panel uses (SquareSlideToggle), scaled down to sit inside a
// 32px row; its thumb is sized in percent, so it keeps its proportions.
export const MENU_TOGGLE_W = 34;
export const MENU_TOGGLE_H = 20;

// Rows styled like the sidebar's Quick Filters (Notebook/Search/QuickFilters.tsx): 32px rows,
// 6px corners, 8px side padding, 12px from icon to label and the same hover fill - keep the two in
// sync. 14px labels and 4px between rows are this menu's own. Joy paints the hover through its
// variant vars, not a plain &:hover.
export const plusMenuListSx = (mode: 'light' | 'dark', isMobile: boolean) => {
  const hoverBg = mode === 'dark' ? grayAlpha[775][30] : brandAlpha[100][12];
  return {
    '--List-padding': '0px',
    '--List-gap': '4px',
    // Taller rows in the phone sheet, so each is easy to tap.
    '--ListItem-minHeight': isMobile ? '44px' : '32px',
    '--ListItem-radius': '6px',
    '--ListItem-paddingX': '8px',
    '--ListItem-paddingY': '0px',
    '--ListItemDecorator-size': '30px',
    '& .MuiListItemButton-root': {
      fontSize: '14px',
      '--variant-plainHoverBg': hoverBg,
      '--variant-plainActiveBg': hoverBg,
      transition: 'background-color 0.15s ease',
    },
    '& .MuiListItemButton-root.Mui-selected': { backgroundColor: hoverBg, color: 'text.primary' },
  };
};
