import React, { useState } from 'react';
import { Box } from '@mui/joy';

/** The key hint at the end of a menu item (`\u21b5`, `C`, `R`). */
export function MenuShortcut({ children }: { children: React.ReactNode }) {
  return (
    <Box
      component="kbd"
      data-shortcut
      sx={{ ml: 'auto', pl: 2, fontFamily: 'body', fontSize: 'xs', color: 'text.tertiary', flex: 'none' }}
    >
      {children}
    </Box>
  );
}

/**
 * A controlled Dropdown's open state plus the Menu's keydown for single-letter shortcuts: `C` copies,
 * `R` renames, and so on. Each runs its action and closes the menu.
 */
export function useMenuShortcuts(shortcuts: Partial<Record<string, () => void>>) {
  const [open, setOpen] = useState(false);
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const run = shortcuts[event.key.toLowerCase()];
    if (!run) return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
    run();
  };
  return {
    open,
    onOpenChange: (_event: React.SyntheticEvent | null, next: boolean) => setOpen(next),
    onKeyDown,
  };
}
