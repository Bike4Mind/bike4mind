import Typography from '@mui/joy/Typography';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';

/** The right-aligned letter that runs a menu item while the menu is open; see onMenuShortcutKeyDown. */
export function MenuShortcut({ letter }: { letter: string }) {
  return (
    <Typography aria-hidden level="body-xs" textColor="text.tertiary" sx={{ ml: 3, fontFamily: 'monospace' }}>
      {letter}
    </Typography>
  );
}

/**
 * A bare letter runs the item whose data-shortcut it is, by clicking it so the item's own handler
 * decides what happens (closing, switching view). Marked handled so Joy's type-to-focus stays out.
 */
export function onMenuShortcutKeyDown(event: ReactKeyboardEvent<HTMLElement> & { defaultMuiPrevented?: boolean }) {
  if (event.metaKey || event.ctrlKey || event.altKey || !/^[a-z]$/i.test(event.key)) return;
  const item = event.currentTarget.querySelector<HTMLElement>(`[data-shortcut="${event.key.toUpperCase()}"]`);
  if (!item || item.getAttribute('aria-disabled') === 'true') return;
  event.preventDefault();
  event.defaultMuiPrevented = true;
  item.click();
}
