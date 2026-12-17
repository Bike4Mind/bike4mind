// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import type { ChatSessionSummary } from '@shared/chat';
import { EMPTY_SIDEBAR_SECTIONS } from '@shared/sidebarSections';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopTheme } from '../theme';
import { SessionList } from './SessionList';
import { isMac } from './platform';
import { chatBackedHostBridge } from '../__fixtures__/chatBackedHostBridge';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('./SessionBadge', () => ({ SessionBadge: () => null }));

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

window.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const summary = (id: string, title: string, extra: Partial<ChatSessionSummary> = {}): ChatSessionSummary =>
  ({
    id,
    title,
    mode: 'chat',
    messageCount: 1,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: `2026-10-0${9 - Number(id.replace(/\D/g, '') || 0)}T00:00:00.000Z`,
    ...extra,
  }) as ChatSessionSummary;

const SESSIONS = [summary('s1', 'One'), summary('s2', 'Two'), summary('s3', 'Three'), summary('s4', 'Four')];

let host: HTMLDivElement | null = null;
let root: Root | null = null;
let onSelect = vi.fn<(id: string) => void>();
let onTogglePin = vi.fn<(s: ChatSessionSummary) => void>();
let onToggleArchived = vi.fn<(s: ChatSessionSummary) => void>();
let onDelete = vi.fn<(id: string) => void>();
let onDeleteMany = vi.fn<(ids: string[]) => void>();

async function mount(sessions: ChatSessionSummary[] = SESSIONS, activeId: string | null = null) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <CssVarsProvider theme={desktopTheme}>
        <SessionList
          sessions={sessions}
          mode="chat"
          loading={false}
          activeId={activeId}
          statuses={new Map()}
          prSummaries={new Map()}
          collapsed={false}
          onToggleCollapsed={() => {}}
          onSelect={onSelect}
          onCreate={() => {}}
          onCreateInProject={() => {}}
          onCreateInSection={() => {}}
          onDelete={onDelete}
          onDeleteMany={onDeleteMany}
          onTogglePin={onTogglePin}
          onToggleArchived={onToggleArchived}
          onSetOrchestratorLabel={() => {}}
          onRename={() => {}}
          onExport={() => {}}
          userSections={EMPTY_SIDEBAR_SECTIONS}
          sectionActions={{ create: () => {}, rename: () => {}, remove: () => {}, move: () => {} }}
        />
      </CssVarsProvider>
    );
  });
}

const query = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const settle = () => act(async () => undefined);
const row = (id: string) => {
  const found = document.querySelector<HTMLElement>(`[data-testid="chat-session-item"][data-session-id="${id}"]`);
  if (!found) throw new Error(`no row ${id}`);
  return found;
};
const selectedIds = () =>
  Array.from(document.querySelectorAll<HTMLElement>('[data-multi-selected="true"]'), node => node.dataset.sessionId);
const PRIMARY = isMac ? { metaKey: true } : { ctrlKey: true };

async function clickRow(id: string, init: MouseEventInit = {}) {
  act(() => {
    row(id).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
  });
  await settle();
}

async function openBulkMenuByRightClick(id: string) {
  act(() => {
    row(id).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  });
  await settle();
}

async function openRowMenu(id: string) {
  const button = row(id).closest('li')?.querySelector<HTMLElement>('[data-testid="chat-session-menu-btn"]');
  if (!button) throw new Error(`no menu button on ${id}`);
  act(() => button.click());
  await settle();
}

async function search(text: string) {
  const input = query('chat-search-input') as HTMLInputElement;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  act(() => {
    setValue?.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await settle();
}

const checkbox = (id: string) => {
  const input = row(id).querySelector<HTMLInputElement>('[data-testid="chat-session-checkbox"] input');
  if (!input) throw new Error(`no checkbox on ${id}`);
  return input;
};

async function pressSpace(id: string, init: KeyboardEventInit = {}) {
  act(() => {
    row(id).dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true, ...init }));
    row(id).dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true, cancelable: true, ...init }));
  });
  await settle();
}

const menuItems = () =>
  Array.from(document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]'), node => node.dataset.testid);

beforeEach(() => {
  Object.assign(window, { b4m: { host: chatBackedHostBridge() } });
  onSelect = vi.fn();
  onTogglePin = vi.fn();
  onToggleArchived = vi.fn();
  onDelete = vi.fn();
  onDeleteMany = vi.fn();
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

describe('SessionList multi-select', () => {
  it('shift+click selects the range from the active row without opening a session', async () => {
    await mount(SESSIONS, 's1');
    await clickRow('s3', { shiftKey: true });
    expect(selectedIds()).toEqual(['s1', 's2', 's3']);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('shift+click ranges from the last clicked row', async () => {
    await mount();
    await clickRow('s2', PRIMARY);
    await clickRow('s4', { shiftKey: true });
    expect(selectedIds()).toEqual(['s2', 's3', 's4']);
    await clickRow('s1', { shiftKey: true });
    expect(selectedIds()).toEqual(['s1', 's2']);
  });

  it('the primary modifier toggles one row in and out', async () => {
    await mount();
    await clickRow('s1', PRIMARY);
    await clickRow('s3', PRIMARY);
    expect(selectedIds()).toEqual(['s1', 's3']);
    await clickRow('s1', PRIMARY);
    expect(selectedIds()).toEqual(['s3']);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('a plain click opens the session and keeps the selection', async () => {
    await mount();
    await clickRow('s1', PRIMARY);
    await clickRow('s2', PRIMARY);
    await clickRow('s4');
    expect(selectedIds()).toEqual(['s1', 's2']);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('s4');
  });

  it('Escape inside the sidebar clears the selection', async () => {
    await mount();
    await clickRow('s1', PRIMARY);
    await clickRow('s2', PRIMARY);
    act(() => {
      row('s1').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await settle();
    expect(selectedIds()).toEqual([]);
  });

  it('Escape outside the sidebar leaves the selection alone', async () => {
    await mount();
    await clickRow('s1', PRIMARY);
    await clickRow('s2', PRIMARY);
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await settle();
    expect(selectedIds()).toEqual(['s1', 's2']);
  });

  it('keeps a selected row selected while a search hides it', async () => {
    await mount();
    await clickRow('s1', PRIMARY);
    await clickRow('s2', PRIMARY);
    await search('Two');
    expect(selectedIds()).toEqual(['s2']);
    await search('');
    expect(selectedIds()).toEqual(['s1', 's2']);
  });

  it('shows a checkbox on every row once one is selected, and none once cleared', async () => {
    await mount();
    expect(document.querySelectorAll('[data-testid="chat-session-checkbox"]')).toHaveLength(0);
    await clickRow('s2', PRIMARY);
    expect(document.querySelectorAll('[data-testid="chat-session-checkbox"]')).toHaveLength(4);
    expect(checkbox('s2').checked).toBe(true);
    expect(checkbox('s3').checked).toBe(false);
    expect(checkbox('s3').getAttribute('aria-label')).toBe('Select Three');
    await clickRow('s2', PRIMARY);
    expect(document.querySelectorAll('[data-testid="chat-session-checkbox"]')).toHaveLength(0);
  });

  it('a checkbox click toggles its row without opening it', async () => {
    await mount();
    await clickRow('s1', PRIMARY);
    act(() => checkbox('s3').click());
    await settle();
    expect(selectedIds()).toEqual(['s1', 's3']);
    act(() => checkbox('s1').click());
    await settle();
    expect(selectedIds()).toEqual(['s3']);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('Select in the row menu starts a selection', async () => {
    await mount();
    await openRowMenu('s2');
    act(() => query('chat-session-select-btn')?.click());
    await settle();
    expect(selectedIds()).toEqual(['s2']);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('Shift+Space toggles a row; plain Space toggles only while a selection exists', async () => {
    await mount();
    await pressSpace('s1', { shiftKey: true });
    expect(selectedIds()).toEqual(['s1']);
    await pressSpace('s3');
    expect(selectedIds()).toEqual(['s1', 's3']);
    await pressSpace('s1');
    await pressSpace('s3');
    expect(selectedIds()).toEqual([]);
    expect(onSelect).not.toHaveBeenCalled();
    await pressSpace('s2');
    expect(selectedIds()).toEqual([]);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('s2');
  });

  it('the primary modifier with A selects every drawn row, but not from the search box', async () => {
    await mount();
    act(() => {
      row('s2').dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, ...PRIMARY }));
    });
    await settle();
    expect(selectedIds()).toEqual(['s1', 's2', 's3', 's4']);
    await pressSpace('s1');
    await pressSpace('s2');
    act(() => {
      query('chat-search-input')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, ...PRIMARY }));
    });
    await settle();
    expect(selectedIds()).toEqual(['s3', 's4']);
  });

  it('keeps Left and Right folding a parent row', async () => {
    await mount([
      summary('s1', 'Parent'),
      summary('s2', 'Child', {
        origin: { parentSessionId: 's1', depth: 1, seedPrompt: 'task' },
      } as Partial<ChatSessionSummary>),
    ]);
    expect(row('s1').getAttribute('aria-expanded')).toBe('true');
    act(() => {
      row('s1').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    await settle();
    expect(row('s1').getAttribute('aria-expanded')).toBe('false');
    act(() => {
      row('s1').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    await settle();
    expect(row('s1').getAttribute('aria-expanded')).toBe('true');
  });

  it('opens a bulk menu of only Pin, Archive and Delete from a right-click or the menu button', async () => {
    await mount();
    await clickRow('s1', PRIMARY);
    await clickRow('s2', PRIMARY);

    await openBulkMenuByRightClick('s2');
    expect(menuItems()).toEqual(['chat-bulk-pin-btn', 'chat-bulk-archive-btn', 'chat-bulk-delete-btn']);
    expect(query('chat-bulk-delete-btn')?.className).toContain('colorDanger');
    act(() => {
      document
        .querySelector('[role="menu"]')
        ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    await settle();

    await openRowMenu('s1');
    expect(menuItems()).toEqual(['chat-bulk-pin-btn', 'chat-bulk-archive-btn', 'chat-bulk-delete-btn']);
  });

  it('keeps the single-row menu on a row outside the selection', async () => {
    await mount();
    await clickRow('s1', PRIMARY);
    await clickRow('s2', PRIMARY);
    await openRowMenu('s4');
    expect(query('chat-bulk-pin-btn')).toBeNull();
    expect(query('chat-delete-session-btn')).not.toBeNull();
  });

  it('bulk Pin pins every selected session, then clears the selection', async () => {
    await mount();
    await clickRow('s1', PRIMARY);
    await clickRow('s3', PRIMARY);
    await openRowMenu('s1');
    expect(query('chat-bulk-pin-btn')?.textContent).toContain('Pin');
    act(() => query('chat-bulk-pin-btn')?.click());
    await settle();
    expect(onTogglePin.mock.calls.map(([session]) => session.id)).toEqual(['s1', 's3']);
    expect(selectedIds()).toEqual([]);
  });

  it('offers Unpin when every selected session is pinned', async () => {
    const pinned = [summary('s1', 'One', { pinned: true }), summary('s2', 'Two', { pinned: true }), SESSIONS[2]];
    await mount(pinned);
    await clickRow('s1', PRIMARY);
    await clickRow('s2', PRIMARY);
    await openRowMenu('s1');
    expect(query('chat-bulk-pin-btn')?.textContent).toContain('Unpin');
    act(() => query('chat-bulk-pin-btn')?.click());
    await settle();
    expect(onTogglePin.mock.calls.map(([session]) => session.id).sort()).toEqual(['s1', 's2']);
  });

  it('bulk Archive archives every selected session', async () => {
    await mount();
    await clickRow('s2', PRIMARY);
    await clickRow('s4', { shiftKey: true });
    await openRowMenu('s3');
    act(() => query('chat-bulk-archive-btn')?.click());
    await settle();
    expect(onToggleArchived.mock.calls.map(([session]) => session.id)).toEqual(['s2', 's3', 's4']);
    expect(selectedIds()).toEqual([]);
  });

  it('offers Unarchive when every selected session is archived, and unarchives them', async () => {
    const archived = [summary('s1', 'One', { archived: true }), summary('s2', 'Two', { archived: true }), SESSIONS[2]];
    await mount(archived);
    act(() => query('sidebar-archived-btn')?.click());
    await settle();
    await clickRow('s1', PRIMARY);
    await clickRow('s2', PRIMARY);
    await openRowMenu('s1');
    expect(query('chat-bulk-archive-btn')?.textContent).toContain('Unarchive');
    act(() => query('chat-bulk-archive-btn')?.click());
    await settle();
    expect(onToggleArchived.mock.calls.map(([session]) => session.id).sort()).toEqual(['s1', 's2']);
    expect(selectedIds()).toEqual([]);
  });

  it('bulk Delete asks first, stating the count, then deletes every selected session', async () => {
    await mount();
    await clickRow('s1', PRIMARY);
    await clickRow('s2', PRIMARY);
    await clickRow('s4', PRIMARY);
    await openRowMenu('s4');
    act(() => query('chat-bulk-delete-btn')?.click());
    await settle();

    expect(onDeleteMany).not.toHaveBeenCalled();
    expect(query('bulk-delete-dialog')?.textContent).toContain('3 conversations');

    act(() => query('bulk-delete-cancel-btn')?.click());
    await settle();
    expect(query('bulk-delete-dialog')).toBeNull();
    expect(onDeleteMany).not.toHaveBeenCalled();
    expect(selectedIds()).toEqual(['s1', 's2', 's4']);

    await openRowMenu('s4');
    act(() => query('chat-bulk-delete-btn')?.click());
    await settle();
    act(() => query('bulk-delete-confirm-btn')?.click());
    await settle();
    expect(onDeleteMany).toHaveBeenCalledExactlyOnceWith(['s1', 's2', 's4']);
    expect(onDelete).not.toHaveBeenCalled();
    expect(selectedIds()).toEqual([]);
  });
});
