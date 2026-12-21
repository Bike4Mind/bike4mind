// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountFile } from '@shared/accountFiles';
import { B4mFileList } from './B4mFileList';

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

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
const file = (id: string, extra: Partial<AccountFile> = {}): AccountFile => ({
  id,
  name: `${id}.pdf`,
  mimeType: 'application/pdf',
  size: 2048,
  moderation: 'clean',
  createdAt: daysAgo(0),
  ...extra,
});

function mount(props: Partial<React.ComponentProps<typeof B4mFileList>> = {}) {
  const handlers = {
    onActivate: vi.fn(),
    onToggle: vi.fn(),
    onExtend: vi.fn(),
    onSelectAll: vi.fn(),
    onRequestDelete: vi.fn(),
    onRequestRename: vi.fn(),
    onRequestMenu: vi.fn(),
    onEscape: vi.fn(),
  };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root?.render(
      <CssVarsProvider>
        <B4mFileList
          files={[file('a'), file('b'), file('c', { createdAt: daysAgo(40), moderation: 'scanning' })]}
          mode="place"
          api={undefined}
          selected={new Set()}
          {...handlers}
          {...props}
        />
      </CssVarsProvider>
    )
  );
  return handlers;
}

const keyOn = (id: string, init: KeyboardEventInit) =>
  act(() => {
    byTestId(`file-row-${id}`)?.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
    );
  });

describe('B4mFileList', () => {
  it('is a multi-select listbox grouped by date, with kind, size and date in the meta line', () => {
    mount();
    expect(byTestId('files-list-place')?.getAttribute('aria-multiselectable')).toBe('true');
    const groups = [...document.querySelectorAll('[role="group"]')].map(group => group.getAttribute('aria-label'));
    expect(groups[0]).toBe('Today');
    expect(groups).toHaveLength(2);
    expect(byTestId('file-row-meta-a')?.textContent).toMatch(/^PDF \u00b7 2(\.0)? KB \u00b7 /);
  });

  it('captions a file still being checked and marks it disabled', () => {
    mount();
    const row = byTestId('file-row-c');
    expect(row?.getAttribute('aria-disabled')).toBe('true');
    const caption = document.getElementById(row?.getAttribute('aria-describedby') ?? '');
    expect(caption?.textContent).toBe('Still being checked');
  });

  it('moves with the arrows and maps the keys to their actions', () => {
    const handlers = mount();
    keyOn('a', { key: 'ArrowDown' });
    expect(document.activeElement).toBe(byTestId('file-row-b'));
    keyOn('b', { key: 'ArrowUp', shiftKey: true });
    expect(handlers.onExtend).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }));
    keyOn('a', { key: ' ' });
    expect(handlers.onToggle).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }));
    keyOn('a', { key: 'Enter' });
    expect(handlers.onActivate).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }));
    keyOn('a', { key: 'Delete' });
    expect(handlers.onRequestDelete).toHaveBeenCalledTimes(1);
    keyOn('a', { key: 'F2' });
    expect(handlers.onRequestRename).toHaveBeenCalledTimes(1);
    keyOn('a', { key: 'F10', shiftKey: true });
    expect(handlers.onRequestMenu).toHaveBeenCalledTimes(1);
    keyOn('a', { key: 'a', ctrlKey: true });
    expect(handlers.onSelectAll).toHaveBeenCalledTimes(1);
    keyOn('a', { key: 'Escape' });
    expect(handlers.onEscape).toHaveBeenCalledTimes(1);
  });

  it('opens on a click, ticks on Ctrl-click and extends on Shift-click', () => {
    const handlers = mount();
    act(() => byTestId('file-row-a')?.click());
    expect(handlers.onActivate).toHaveBeenCalledTimes(1);
    act(() => byTestId('file-row-b')?.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true })));
    expect(handlers.onToggle).toHaveBeenCalledWith(expect.objectContaining({ id: 'b' }));
    act(() => byTestId('file-row-c')?.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true })));
    expect(handlers.onExtend).toHaveBeenCalledWith(expect.objectContaining({ id: 'c' }));
    expect(handlers.onActivate).toHaveBeenCalledTimes(1);
  });

  it('ignores ticking keys while disabled', () => {
    const handlers = mount({ disabled: true });
    keyOn('a', { key: ' ' });
    keyOn('a', { key: 'Delete' });
    expect(handlers.onToggle).not.toHaveBeenCalled();
    expect(handlers.onRequestDelete).not.toHaveBeenCalled();
  });
});
