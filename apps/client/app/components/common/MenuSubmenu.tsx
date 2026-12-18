import { Dropdown, MenuItem, MenuList } from '@mui/joy';
import type { SxProps } from '@mui/joy/styles/types';
import KeyboardArrowRightIcon from '@mui/icons-material/KeyboardArrowRight';
import {
  FC,
  FocusEvent,
  KeyboardEvent,
  MouseEvent,
  ReactNode,
  SyntheticEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';

const PANEL_ATTR = 'data-menu-submenu-panel';
const DEFAULT_PANEL_SX: SxProps = { borderRadius: '10px', boxShadow: 'md' };
const VIEWPORT_PADDING_PX = 8;
const GAP_PX = 4;
// Room to cross the gap between the row and its panel before the panel closes (ms).
const HOVER_CLOSE_DELAY_MS = 150;

// Joy menus read this flag to skip their default handling (closing on blur, on Escape, on a click).
type MuiPreventable = { defaultMuiPrevented?: boolean };

// Closes the submenu that is open now, if any. Only one is open at a time: sliding the pointer
// down the rows would otherwise leave the last row's panel up (for its hover delay) over the new one.
let closeOpenSubmenu: (() => void) | null = null;

const isInSubmenuPanel = (node: EventTarget | null): boolean =>
  node instanceof Element && node.closest(`[${PANEL_ATTR}]`) !== null;

/**
 * `onBlur` for a Joy `Menu` that holds `MenuSubmenu` rows: focus moving into one of their panels
 * (which are portalled, so outside the menu's DOM) must not close the menu.
 */
export const keepMenuOpenForSubmenu = (event: FocusEvent<HTMLElement> & MuiPreventable) => {
  if (isInSubmenuPanel(event.relatedTarget)) event.defaultMuiPrevented = true;
};

/**
 * A row of a Joy `Menu` that opens a second-level menu beside it, on hover, click, Enter or
 * ArrowRight. The panel is a portalled `MenuList` (so the parent's scroll does not clip it) inside
 * its own `Dropdown`, so it never touches the parent dropdown's state. Contract with the parent:
 * its `Menu` passes `onBlur={keepMenuOpenForSubmenu}`, and its `Dropdown` is controlled so
 * `onCloseMenu` can close it once an item is picked or focus leaves both menus.
 */
const MenuSubmenu: FC<{
  label: ReactNode;
  icon?: ReactNode;
  /** `-trigger` and `-panel` are appended for the row and the panel. */
  testId: string;
  onCloseMenu: () => void;
  disabled?: boolean;
  sx?: SxProps;
  /**
   * The panel's look. It is portalled out of the parent menu, so it inherits none of its styling:
   * pass the parent's surface and sizing here so both levels match.
   */
  panelSx?: SxProps;
  children: ReactNode;
}> = ({ label, icon, testId, onCloseMenu, disabled, sx, panelSx = DEFAULT_PANEL_SX, children }) => {
  const [open, setOpen] = useState(false);
  const [focusFirstOnOpen, setFocusFirstOnOpen] = useState(false);
  const triggerRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLUListElement>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelClose = useCallback(() => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = null;
  }, []);
  const scheduleClose = useCallback(() => {
    cancelClose();
    closeTimer.current = setTimeout(() => setOpen(false), HOVER_CLOSE_DELAY_MS);
  }, [cancelClose]);
  useEffect(() => cancelClose, [cancelClose]);

  const closeNow = useCallback(() => {
    cancelClose();
    setOpen(false);
  }, [cancelClose]);
  useEffect(() => {
    if (open) return;
    if (closeOpenSubmenu === closeNow) closeOpenSubmenu = null;
  }, [open, closeNow]);
  useEffect(
    () => () => {
      if (closeOpenSubmenu === closeNow) closeOpenSubmenu = null;
    },
    [closeNow]
  );

  const openPanel = (withFocus: boolean) => {
    if (disabled) return;
    if (closeOpenSubmenu !== closeNow) closeOpenSubmenu?.();
    closeOpenSubmenu = closeNow;
    cancelClose();
    setFocusFirstOnOpen(withFocus);
    setOpen(true);
  };

  // Beside the parent menu with its first item level with the row, on the right, else the left;
  // on a screen too narrow for either (a phone), just under the row, right-aligned with the menu,
  // or just over it when the bottom has no room. Nudged up when it would leave the bottom. A
  // measurement of what just rendered, so it is set on the element rather than kept in state.
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const trigger = triggerRef.current;
    if (!open || !panel || !trigger) return;
    const row = trigger.getBoundingClientRect();
    const menu = (trigger.closest('[role="menu"]') ?? trigger).getBoundingClientRect();
    const box = panel.getBoundingClientRect();
    const firstItem = panel.firstElementChild?.getBoundingClientRect();
    const itemInset = firstItem ? firstItem.top - box.top : 0;
    const maxLeft = window.innerWidth - VIEWPORT_PADDING_PX - box.width;
    const maxTop = window.innerHeight - VIEWPORT_PADDING_PX - box.height;
    let left: number;
    let top = row.top - itemInset;
    if (menu.right + GAP_PX <= maxLeft) left = menu.right + GAP_PX;
    else if (menu.left - GAP_PX - box.width >= VIEWPORT_PADDING_PX) left = menu.left - GAP_PX - box.width;
    else {
      left = Math.max(VIEWPORT_PADDING_PX, Math.min(menu.right - box.width, maxLeft));
      top = row.bottom + GAP_PX;
      // Nudged up, the panel would cover its own row, and the tap that opened it on hover
      // would land on the panel's first item.
      const above = row.top - GAP_PX - box.height;
      if (top > maxTop && above >= VIEWPORT_PADDING_PX) top = above;
    }
    panel.style.left = `${left}px`;
    panel.style.top = `${Math.max(VIEWPORT_PADDING_PX, Math.min(top, maxTop))}px`;
    panel.style.visibility = 'visible';
    if (focusFirstOnOpen) panel.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')?.focus();
  }, [open, focusFirstOnOpen]);

  const handleTriggerClick = (event: MouseEvent<HTMLDivElement> & MuiPreventable) => {
    // The row only opens its panel; without this the parent menu would close as for a picked item.
    event.defaultMuiPrevented = true;
    // detail 0: the click came from Enter or Space, so the keyboard user lands on the first item.
    openPanel(event.detail === 0);
  };

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      openPanel(true);
    }
  };

  const handlePanelBlur = (event: FocusEvent<HTMLUListElement> & MuiPreventable) => {
    const to = event.relatedTarget;
    if (isInSubmenuPanel(to)) {
      event.defaultMuiPrevented = true;
      return;
    }
    // Back to its own row (the parent menu refocuses the row it just highlighted): the panel stays.
    // Elsewhere in the parent menu: only the panel closes.
    if (to instanceof Node && triggerRef.current?.closest('[role="menu"]')?.contains(to)) {
      event.defaultMuiPrevented = true;
      if (to !== triggerRef.current) setOpen(false);
    }
  };

  const handlePanelKeyDown = (event: KeyboardEvent<HTMLUListElement> & MuiPreventable) => {
    // The panel is a React child of the parent menu, so its keys would also move (or close) the
    // parent. The panel's own list still handles them.
    event.stopPropagation();
    if (event.key !== 'Escape' && event.key !== 'ArrowLeft') return;
    // Steps back to the row instead of closing the whole menu.
    event.preventDefault();
    event.defaultMuiPrevented = true;
    cancelClose();
    setOpen(false);
    triggerRef.current?.focus();
  };

  // The panel's dropdown asks to close when an item is picked or focus leaves both menus.
  const handlePanelOpenChange = (_event: SyntheticEvent | null, isOpen: boolean) => {
    if (isOpen) return;
    setOpen(false);
    onCloseMenu();
  };

  return (
    <>
      <MenuItem
        ref={triggerRef}
        data-testid={`${testId}-trigger`}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={handleTriggerClick}
        onKeyDown={handleTriggerKeyDown}
        onMouseEnter={() => openPanel(false)}
        onMouseLeave={scheduleClose}
        sx={[
          // The row's own hover ground, so an open row looks hovered on whatever menu it sits.
          open && { backgroundColor: 'var(--variant-plainHoverBg, var(--joy-palette-neutral-plainHoverBg))' },
          ...(Array.isArray(sx) ? sx : [sx]),
        ]}
      >
        {icon}
        {label}
        <KeyboardArrowRightIcon sx={{ ml: 'auto', mr: -0.5, fontSize: 18, opacity: 0.6 }} />
      </MenuItem>
      {open &&
        createPortal(
          <Dropdown open onOpenChange={handlePanelOpenChange}>
            <MenuList
              ref={panelRef}
              {...{ [PANEL_ATTR]: '' }}
              data-testid={`${testId}-panel`}
              variant="outlined"
              onMouseEnter={cancelClose}
              onMouseLeave={scheduleClose}
              // A click must not move focus out of the parent menu: on the panel's padding it would
              // land on the page and close both menus before the click arrives.
              onMouseDown={event => event.preventDefault()}
              onBlur={handlePanelBlur}
              onKeyDown={handlePanelKeyDown}
              sx={[
                { position: 'fixed', visibility: 'hidden', zIndex: 1401, minWidth: 160 },
                ...(Array.isArray(panelSx) ? panelSx : [panelSx]),
              ]}
            >
              {children}
            </MenuList>
          </Dropdown>,
          document.body
        )}
    </>
  );
};

export default MenuSubmenu;
