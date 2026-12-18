import type { ReactNode } from 'react';
import { type Theme } from '@mui/joy/styles';
import { ThemeProvider } from '@mui/system';

/**
 * Lifts the Joy `popup` z-index just above `modal` for the subtree.
 *
 * Joy menus, select and autocomplete listboxes portal to <body> at `zIndex.popup`, which sits
 * below `zIndex.modal`. A non-modal surface pinned at the modal layer (the floating chat window)
 * would otherwise hide every popup opened from inside it. Portals keep React context, so the
 * scoped theme reaches them while popups elsewhere on the page keep the default scale.
 */
export const raisePopupsAboveModal = (theme: Theme): Theme => {
  // Joy types `vars.zIndex` as numbers, but each entry is a `var(--joy-zIndex-*)` string at runtime.
  const popupVarAboveModal = `calc(${theme.vars.zIndex.modal} + 1)` as unknown as number;
  return {
    ...theme,
    zIndex: { ...theme.zIndex, popup: theme.zIndex.modal + 1 },
    vars: { ...theme.vars, zIndex: { ...theme.vars.zIndex, popup: popupVarAboveModal } },
  };
};

const PopupsAboveModalLayer = ({ children }: { children: ReactNode }) => (
  // No `themeId`: this app provides a plain Joy theme, not a THEME_ID-namespaced Material+Joy one.
  <ThemeProvider<Theme> theme={raisePopupsAboveModal}>{children}</ThemeProvider>
);

export default PopupsAboveModalLayer;
