// @vitest-environment jsdom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { desktopTheme } from '../theme';
import { SelectionBar } from './SelectionBar';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

window.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false,
})) as typeof window.matchMedia;

let host: HTMLDivElement | null = null;
let root: Root | null = null;

function render(overrides: Partial<ComponentProps<typeof SelectionBar>> = {}) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root?.render(
      <CssVarsProvider theme={desktopTheme}>
        <SelectionBar
          count={3}
          allSelected={false}
          allArchived={false}
          movable={3}
          busy={null}
          userSections={[]}
          onSelectAll={vi.fn()}
          onClear={vi.fn()}
          onArchive={vi.fn()}
          onMove={vi.fn()}
          onNewSection={vi.fn()}
          onDelete={vi.fn()}
          {...overrides}
        />
      </CssVarsProvider>
    )
  );
}

const el = (testId: string) => document.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

describe('SelectionBar', () => {
  it('announces the count and labels itself as a toolbar', () => {
    render();
    expect(el('sidebar-selection-bar')?.getAttribute('aria-label')).toBe('Selected chats');
    expect(el('sidebar-selection-count')?.textContent).toBe('3 selected');
    expect(el('sidebar-selection-count')?.getAttribute('aria-live')).toBe('polite');
    expect(el('sidebar-selection-clear-btn')?.getAttribute('aria-label')).toBe('Clear selection');
  });

  it('hides Select all when every row is selected and offers Unarchive when all are archived', () => {
    render({ allSelected: true, allArchived: true });
    expect(el('sidebar-selection-select-all-btn')).toBeNull();
    expect(el('sidebar-selection-archive-btn')?.textContent).toBe('Unarchive');
  });

  it('disables every action while one runs', () => {
    render({ busy: 'archive' });
    for (const id of ['archive', 'move', 'delete', 'clear', 'select-all']) {
      expect(el(`sidebar-selection-${id}-btn`)?.disabled).toBe(true);
    }
  });

  it('disables Move when no selected chat can go into a section, and leaves Delete out without a handler', () => {
    render({ movable: 0, onDelete: undefined });
    expect(el('sidebar-selection-move-btn')?.disabled).toBe(true);
    expect(el('sidebar-selection-archive-btn')?.disabled).toBe(false);
    expect(el('sidebar-selection-delete-btn')).toBeNull();
  });
  it('sizes the actions to fit one line at the default sidebar width and wraps when narrower', () => {
    render();
    for (const id of ['sidebar-selection-archive-btn', 'sidebar-selection-move-btn', 'sidebar-selection-delete-btn']) {
      const style = getComputedStyle(el(id) as HTMLElement);
      expect(style.fontSize).toBe('13px');
      expect(style.minHeight).toBe('28px');
      expect(style.paddingLeft).toBe('8px');
      expect(style.paddingRight).toBe('8px');
      expect(style.whiteSpace).toBe('nowrap');
    }
    expect(getComputedStyle(el('sidebar-selection-archive-btn')?.parentElement as HTMLElement).flexWrap).toBe('wrap');
  });
});
