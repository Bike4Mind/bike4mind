import React, { ReactNode, useState } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { Dropdown, Menu, MenuButton, MenuItem } from '@mui/joy';
import { getThemeConfig } from '@client/app/utils/themes';
import MenuSubmenu, { keepMenuOpenForSubmenu } from './MenuSubmenu';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

function Harness({ onPick }: { onPick: (format: string) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <Dropdown open={open} onOpenChange={(_event, isOpen) => setOpen(isOpen)}>
      <MenuButton data-testid="menu-btn">Options</MenuButton>
      <Menu data-testid="menu" onBlur={keepMenuOpenForSubmenu}>
        <MenuItem data-testid="rename">Rename</MenuItem>
        <MenuSubmenu label="Move to" testId="move" onCloseMenu={() => setOpen(false)}>
          <MenuItem data-testid="move-opti">Opti</MenuItem>
        </MenuSubmenu>
        <MenuSubmenu label="Export" testId="export" onCloseMenu={() => setOpen(false)}>
          <MenuItem data-testid="export-word" onClick={() => onPick('word')}>
            Word
          </MenuItem>
          <MenuItem data-testid="export-excel" onClick={() => onPick('excel')}>
            Excel
          </MenuItem>
        </MenuSubmenu>
      </Menu>
    </Dropdown>
  );
}

function renderOpenMenu() {
  const onPick = vi.fn();
  render(
    <TestWrapper>
      <Harness onPick={onPick} />
    </TestWrapper>
  );
  fireEvent.click(screen.getByTestId('menu-btn'));
  return onPick;
}

describe('MenuSubmenu', () => {
  it('keeps its items out of the menu until the row is opened', () => {
    renderOpenMenu();

    const trigger = screen.getByTestId('export-trigger');
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('export-word')).not.toBeInTheDocument();
  });

  it('opens on hover and closes shortly after the pointer leaves', async () => {
    renderOpenMenu();

    fireEvent.mouseEnter(screen.getByTestId('export-trigger'));
    expect(screen.getByTestId('export-panel')).toBeInTheDocument();

    fireEvent.mouseLeave(screen.getByTestId('export-trigger'));
    await waitFor(() => expect(screen.queryByTestId('export-panel')).not.toBeInTheDocument());
    expect(screen.getByTestId('menu')).toBeInTheDocument();
  });

  it('keeps one panel open while the pointer slides from row to row', () => {
    renderOpenMenu();

    fireEvent.mouseEnter(screen.getByTestId('move-trigger'));
    fireEvent.mouseLeave(screen.getByTestId('move-trigger'));
    fireEvent.mouseEnter(screen.getByTestId('export-trigger'));

    expect(screen.queryByTestId('move-panel')).not.toBeInTheDocument();
    expect(screen.getByTestId('export-panel')).toBeInTheDocument();
  });

  it('opens on click without closing the parent menu', () => {
    renderOpenMenu();

    fireEvent.click(screen.getByTestId('export-trigger'));

    expect(screen.getByTestId('export-trigger')).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('export-word')).toBeInTheDocument();
    expect(screen.getByTestId('rename')).toBeInTheDocument();
  });

  it('runs the picked item and closes both menus', async () => {
    const onPick = renderOpenMenu();
    fireEvent.click(screen.getByTestId('export-trigger'));

    fireEvent.click(screen.getByTestId('export-excel'));

    expect(onPick).toHaveBeenCalledWith('excel');
    await waitFor(() => expect(screen.queryByTestId('export-panel')).not.toBeInTheDocument());
    await waitFor(() => expect(screen.queryByTestId('rename')).not.toBeInTheDocument());
  });

  it('opens with ArrowRight on the first item, and Escape steps back to the row', () => {
    renderOpenMenu();
    const trigger = screen.getByTestId('export-trigger');

    fireEvent.keyDown(trigger, { key: 'ArrowRight' });
    expect(screen.getByTestId('export-word')).toHaveFocus();

    fireEvent.keyDown(screen.getByTestId('export-word'), { key: 'Escape' });

    expect(screen.queryByTestId('export-panel')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(screen.getByTestId('rename')).toBeInTheDocument();
  });

  it('opens over its row on a narrow screen with no room below, never on top of it', () => {
    const rect = (left: number, top: number, width: number, height: number) =>
      ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top }) as DOMRect;
    const { innerWidth, innerHeight } = window;
    Object.assign(window, { innerWidth: 375, innerHeight: 760 });
    const spy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.getAttribute('data-testid') === 'export-panel') return rect(0, 0, 200, 150);
      if (this.parentElement?.getAttribute('data-testid') === 'export-panel') return rect(0, 8, 200, 32);
      if (this.getAttribute('data-testid') === 'export-trigger') return rect(48, 700, 282, 32);
      if (this.getAttribute('role') === 'menu') return rect(40, 300, 290, 450);
      return rect(0, 0, 0, 0);
    });
    try {
      renderOpenMenu();
      fireEvent.mouseEnter(screen.getByTestId('export-trigger'));

      const panel = screen.getByTestId('export-panel');
      // The row spans 700-732: the 150px panel ends 4px above it, right-aligned with the menu.
      expect(panel.style.top).toBe('546px');
      expect(panel.style.left).toBe('130px');
    } finally {
      spy.mockRestore();
      Object.assign(window, { innerWidth, innerHeight });
    }
  });

  it('steps back with ArrowLeft too', () => {
    renderOpenMenu();
    fireEvent.keyDown(screen.getByTestId('export-trigger'), { key: 'ArrowRight' });

    fireEvent.keyDown(screen.getByTestId('export-word'), { key: 'ArrowLeft' });

    expect(screen.queryByTestId('export-panel')).not.toBeInTheDocument();
    expect(screen.getByTestId('menu')).toBeInTheDocument();
  });
});
