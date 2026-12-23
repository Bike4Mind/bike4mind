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
type DeleteRequest = { id: string; removeWorktree: boolean };
let onDeleteMany = vi.fn<(requests: DeleteRequest[]) => Promise<string[]>>();
type ListProps = Parameters<typeof SessionList>[0];

async function mount(
  sessions: ChatSessionSummary[] = SESSIONS,
  activeId: string | null = null,
  extra: Partial<ListProps> = {}
) {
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
          sectionActions={{
            create: () => {},
            rename: () => {},
            remove: () => {},
            move: () => {},
            moveMany: async () => [],
            createWith: async () => [],
          }}
          {...extra}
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
  Object.assign(window, {
    b4m: { host: chatBackedHostBridge(), chat: { inspectWorktreeRemoval: vi.fn(async () => null) } },
  });
  onSelect = vi.fn();
  onTogglePin = vi.fn();
  onToggleArchived = vi.fn();
  onDelete = vi.fn();
  onDeleteMany = vi.fn(async () => []);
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

  // An older chat found only by the host's title search: no loaded page holds it.
  const OLD = summary('s9', 'Old report');
  const waitForHostSearch = () => act(() => new Promise(resolve => setTimeout(resolve, 200)));
  const hostSearch = (hasOld: () => boolean) => async (text: string) => {
    const hit = hasOld() && OLD.title.toLowerCase().includes(text.toLowerCase());
    return hit ? { sessions: [OLD], total: 1 } : { sessions: [], total: 0 };
  };

  it('keeps a selected search-only chat selected when the query changes and comes back', async () => {
    await mount(SESSIONS, null, { searchSessions: hostSearch(() => true) });
    await search('old');
    await waitForHostSearch();
    await clickRow('s9', PRIMARY);
    expect(selectedIds()).toEqual(['s9']);
    await search('two');
    await waitForHostSearch();
    expect(query('sidebar-selection-bar')?.textContent).toContain('1 selected');
    await search('old');
    await waitForHostSearch();
    expect(selectedIds()).toEqual(['s9']);
  });

  it('drops a selected search-only chat once a host reply for a query it matches leaves it out', async () => {
    let hasOld = true;
    await mount(SESSIONS, null, { searchSessions: hostSearch(() => hasOld) });
    await search('old');
    await waitForHostSearch();
    await clickRow('s9', PRIMARY);
    hasOld = false;
    await search('report');
    await waitForHostSearch();
    expect(query('sidebar-selection-bar')).toBeNull();
  });

  it('keeps a selected search-only chat when a host did not answer the reply that leaves it out', async () => {
    let partial = false;
    const searchSessions = async (text: string) =>
      partial ? { sessions: [], total: 0, partial: true } : hostSearch(() => true)(text);
    await mount(SESSIONS, null, { searchSessions });
    await search('old');
    await waitForHostSearch();
    await clickRow('s9', PRIMARY);
    partial = true;
    await search('report');
    await waitForHostSearch();
    expect(query('sidebar-selection-bar')?.textContent).toContain('1 selected');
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

  it('opens a batch menu of Archive, Move, Clear selection and Delete, without Pin, from a right-click or the menu button', async () => {
    await mount();
    await clickRow('s1', PRIMARY);
    await clickRow('s2', PRIMARY);

    await openBulkMenuByRightClick('s2');
    expect(menuItems()).toEqual([
      'chat-bulk-archive-btn',
      'chat-bulk-move-btn',
      'chat-bulk-clear-btn',
      'chat-bulk-delete-btn',
    ]);
    expect(query('chat-bulk-delete-btn')?.className).toContain('colorDanger');
    act(() => {
      document
        .querySelector('[role="menu"]')
        ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    await settle();

    await openRowMenu('s1');
    expect(menuItems()).toEqual([
      'chat-bulk-archive-btn',
      'chat-bulk-move-btn',
      'chat-bulk-clear-btn',
      'chat-bulk-delete-btn',
    ]);
  });

  it('keeps the single-row menu on a row outside the selection', async () => {
    await mount();
    await clickRow('s1', PRIMARY);
    await clickRow('s2', PRIMARY);
    await openRowMenu('s4');
    expect(query('chat-bulk-pin-btn')).toBeNull();
    expect(query('chat-delete-session-btn')).not.toBeNull();
  });

  it('labels the batch items with the counts and moves only chats a section can take', async () => {
    const moveMany = vi.fn<(ids: readonly string[], sectionId: string | null) => Promise<string[]>>(async () => []);
    await mount([summary('s1', 'One', { pinned: true }), ...SESSIONS.slice(1)], null, {
      userSections: { sections: [{ id: 'w', name: 'Work' }], assignments: {} },
      sectionActions: {
        create: () => {},
        rename: () => {},
        remove: () => {},
        move: () => {},
        moveMany,
        createWith: async () => [],
      },
    });
    await clickRow('s1', PRIMARY);
    await clickRow('s2', PRIMARY);
    await clickRow('s3', PRIMARY);
    await openRowMenu('s2');
    expect(query('chat-bulk-archive-btn')?.textContent).toContain('Archive 3 chats');
    expect(query('chat-bulk-move-btn')?.textContent).toContain('Move 2 to section');
    expect(query('chat-bulk-delete-btn')?.textContent).toContain('Delete 3 chats');
    expect(query('chat-bulk-clear-btn')?.getAttribute('data-shortcut')).toBeNull();
    // The letters still run the batch items, but the menu draws no hint beside them.
    expect(query('chat-bulk-archive-btn')?.getAttribute('data-shortcut')).toBe('A');
    expect(query('chat-bulk-archive-btn')?.querySelector('p, [aria-hidden="true"]')).toBeNull();
    expect(query('chat-bulk-move-btn')?.querySelector('p')).toBeNull();
    expect(query('chat-bulk-delete-btn')?.querySelector('p')).toBeNull();

    act(() => query('chat-bulk-move-btn')?.click());
    await settle();
    act(() => query('chat-move-to-section-btn')?.click());
    await settle();
    expect(moveMany).toHaveBeenCalledExactlyOnceWith(['s2', 's3'], 'w');
  });

  it('dropping a selected row on a section moves the whole selection', async () => {
    const moveMany = vi.fn<(ids: readonly string[], sectionId: string | null) => Promise<string[]>>(async () => []);
    await mount(SESSIONS, null, {
      userSections: { sections: [{ id: 'w', name: 'Work' }], assignments: { s4: 'w' } },
      sectionActions: {
        create: () => {},
        rename: () => {},
        remove: () => {},
        move: () => {},
        moveMany,
        createWith: async () => [],
      },
    });
    await clickRow('s1', PRIMARY);
    await clickRow('s2', PRIMARY);
    const drop = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', { value: { getData: () => 's1', types: [] } });
    act(() => {
      row('s4').dispatchEvent(drop);
    });
    await settle();
    expect(moveMany).toHaveBeenCalledExactlyOnceWith(['s1', 's2'], 'w');
  });

  it('dropping a selected row outside any section takes the whole selection out of its section', async () => {
    const moveMany = vi.fn<(ids: readonly string[], sectionId: string | null) => Promise<string[]>>(async () => []);
    await mount(SESSIONS, null, {
      userSections: { sections: [{ id: 'w', name: 'Work' }], assignments: { s1: 'w', s2: 'w' } },
      sectionActions: {
        create: () => {},
        rename: () => {},
        remove: () => {},
        move: () => {},
        moveMany,
        createWith: async () => [],
      },
    });
    await clickRow('s1', PRIMARY);
    await clickRow('s2', PRIMARY);
    const drop = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', { value: { getData: () => 's1', types: [] } });
    act(() => {
      row('s3').dispatchEvent(drop);
    });
    await settle();
    expect(moveMany).toHaveBeenCalledExactlyOnceWith(['s1', 's2'], null);
  });

  it('offers the list as a drop target for a selected row in no section when other selected rows are in one', async () => {
    const moveMany = vi.fn<(ids: readonly string[], sectionId: string | null) => Promise<string[]>>(async () => []);
    await mount(SESSIONS, null, {
      userSections: { sections: [{ id: 'w', name: 'Work' }], assignments: { s2: 'w' } },
      sectionActions: {
        create: () => {},
        rename: () => {},
        remove: () => {},
        move: () => {},
        moveMany,
        createWith: async () => [],
      },
    });
    await clickRow('s1', PRIMARY);
    await clickRow('s2', PRIMARY);
    const data = new Map<string, string>();
    const transfer = {
      dropEffect: 'none',
      effectAllowed: 'all',
      get types() {
        return [...data.keys()];
      },
      setData: (type: string, value: string) => void data.set(type, value),
      getData: (type: string) => data.get(type) ?? '',
      setDragImage: () => {},
    };
    const fire = (node: HTMLElement, type: string) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: transfer });
      act(() => {
        node.dispatchEvent(event);
      });
      return event.defaultPrevented;
    };
    fire(row('s1'), 'dragstart');
    await act(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    expect(fire(row('s3'), 'dragover')).toBe(true);
    fire(row('s3'), 'drop');
    await settle();
    expect(moveMany).toHaveBeenCalledExactlyOnceWith(['s2'], null);
  });

  it('ignores New section from the row menu while a batch is still running', async () => {
    let finish: (failed: string[]) => void = () => {};
    const onArchiveMany = vi.fn(() => new Promise<string[]>(resolve => (finish = resolve)));
    await mount(SESSIONS, null, { onArchiveMany, userSections: { sections: [], assignments: {} } });
    await clickRow('s1', PRIMARY);
    await clickRow('s2', PRIMARY);
    act(() => query('sidebar-selection-archive-btn')?.click());
    await settle();
    await openRowMenu('s2');
    act(() => query('chat-bulk-move-btn')?.click());
    await settle();
    act(() => query('chat-move-new-section-btn')?.click());
    await settle();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => finish([]));
  });

  it('keeps worktrees by default when retrying a bulk delete that failed', async () => {
    const inspectWorktreeRemoval = vi.fn(async () => ({
      path: '/repo/wt',
      branch: 'b4m/x',
      safe: true,
      removable: true,
      reason: null,
    }));
    Object.assign(window.b4m, { chat: { inspectWorktreeRemoval } });
    onDeleteMany = vi.fn(async () => ['s1']);
    const code = SESSIONS.map(session => ({ ...session, mode: 'code', directory: '/repo' }) as ChatSessionSummary);
    await mount(code, null, { mode: 'code' });
    await clickRow('s1', PRIMARY);
    await clickRow('s2', PRIMARY);
    act(() => query('sidebar-selection-delete-btn')?.click());
    await settle();
    expect(query('bulk-delete-worktree-checkbox-s1')?.querySelector('input')?.checked).toBe(true);
    act(() => query('bulk-delete-confirm-btn')?.click());
    await settle();
    expect(selectedIds()).toEqual(['s1']);
    act(() => query('sidebar-selection-delete-btn')?.click());
    await settle();
    expect(query('bulk-delete-worktree-checkbox-s1')?.querySelector('input')?.checked).toBe(false);
  });

  it('ignores the row menu and a drop while a batch is still running', async () => {
    let finish: (failed: string[]) => void = () => {};
    const onArchiveMany = vi.fn(() => new Promise<string[]>(resolve => (finish = resolve)));
    const moveMany = vi.fn<(ids: readonly string[], sectionId: string | null) => Promise<string[]>>(async () => []);
    await mount(SESSIONS, null, {
      onArchiveMany,
      userSections: { sections: [{ id: 'w', name: 'Work' }], assignments: { s4: 'w' } },
      sectionActions: {
        create: () => {},
        rename: () => {},
        remove: () => {},
        move: () => {},
        moveMany,
        createWith: async () => [],
      },
    });
    await clickRow('s1', PRIMARY);
    await clickRow('s2', PRIMARY);
    act(() => query('sidebar-selection-archive-btn')?.click());
    await settle();

    await openRowMenu('s2');
    act(() => query('chat-bulk-archive-btn')?.click());
    await settle();
    const drop = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', { value: { getData: () => 's1', types: [] } });
    act(() => {
      row('s4').dispatchEvent(drop);
    });
    await settle();
    expect(onArchiveMany).toHaveBeenCalledTimes(1);
    expect(moveMany).not.toHaveBeenCalled();

    await act(async () => finish([]));
    expect(selectedIds()).toEqual([]);
  });

  it('counts only the chats Archive would change in a mixed selection', async () => {
    await mount([summary('s1', 'One', { archived: true }), ...SESSIONS.slice(1)]);
    act(() => query('sidebar-archived-btn')?.click());
    await settle();
    await clickRow('s1', PRIMARY);
    await clickRow('s2', PRIMARY);
    await clickRow('s3', PRIMARY);
    await openRowMenu('s2');
    expect(query('chat-bulk-archive-btn')?.textContent).toContain('Archive 2 chats');
    expect(query('chat-bulk-delete-btn')?.textContent).toContain('Delete 3 chats');
  });

  it('names a single changing chat in the singular', async () => {
    await mount([
      summary('s1', 'One', { archived: true }),
      summary('s2', 'Two', { archived: true }),
      ...SESSIONS.slice(2),
    ]);
    act(() => query('sidebar-archived-btn')?.click());
    await settle();
    await clickRow('s1', PRIMARY);
    await clickRow('s2', PRIMARY);
    await clickRow('s3', PRIMARY);
    await openRowMenu('s3');
    expect(query('chat-bulk-archive-btn')?.textContent).toContain('Archive 1 chat');
    expect(query('chat-bulk-archive-btn')?.textContent).not.toContain('chats');
  });

  it('bulk Delete says how many selected chats a search is hiding', async () => {
    await mount();
    await clickRow('s1', PRIMARY);
    await clickRow('s2', PRIMARY);
    act(() => query('sidebar-selection-delete-btn')?.click());
    await settle();
    expect(query('bulk-delete-hidden-note')).toBeNull();
    act(() => query('bulk-delete-cancel-btn')?.click());
    await settle();

    await search('Two');
    act(() => query('sidebar-selection-delete-btn')?.click());
    await settle();
    expect(query('bulk-delete-dialog')?.textContent).toContain('Delete 2 chats?');
    expect(query('bulk-delete-hidden-note')?.textContent).toBe('1 of these chats is not shown in the list right now.');
  });

  it('New section from the bar creates it with the movable selected chats', async () => {
    const createWith = vi.fn<(name: string, ids: readonly string[]) => Promise<string[]>>(async () => ['s3']);
    await mount([summary('s1', 'One', { pinned: true }), ...SESSIONS.slice(1)], null, {
      sectionActions: {
        create: () => {},
        rename: () => {},
        remove: () => {},
        move: () => {},
        moveMany: async () => [],
        createWith,
      },
    });
    await clickRow('s1', PRIMARY);
    await clickRow('s2', PRIMARY);
    await clickRow('s3', PRIMARY);
    act(() => query('sidebar-selection-move-btn')?.click());
    await settle();
    act(() => query('sidebar-selection-new-section-btn')?.click());
    await settle();
    const input = query('section-name-input') as HTMLInputElement;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    act(() => {
      setValue?.call(input, 'Later');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await settle();
    act(() => query('section-name-submit-btn')?.click());
    await settle();
    expect(createWith).toHaveBeenCalledExactlyOnceWith('Later', ['s2', 's3']);
    expect(query('sidebar-selection-error')?.textContent).toBe('Could not move 1 of 2 chats. Try again.');
    expect(selectedIds()).toEqual(['s3']);
  });

  it('bulk Archive archives every selected session', async () => {
    await mount();
    await clickRow('s2', PRIMARY);
    await clickRow('s4', { shiftKey: true });
    await openRowMenu('s3');
    act(() => query('chat-bulk-archive-btn')?.click());
    await settle();
    expect(onToggleArchived.mock.calls.map(([session]) => session.id).sort()).toEqual(['s2', 's3', 's4']);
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
    expect(query('bulk-delete-dialog')?.textContent).toContain('Delete 3 chats?');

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
    expect(onDeleteMany).toHaveBeenCalledExactlyOnceWith(['s1', 's2', 's4'].map(id => ({ id, removeWorktree: false })));
    expect(onDelete).not.toHaveBeenCalled();
    expect(selectedIds()).toEqual([]);
  });

  it("in Code mode, passes each chat's worktree choice from the bar Delete to onDeleteMany", async () => {
    const inspectWorktreeRemoval = vi.fn(async (id: string) =>
      id === 's1' ? { path: '/repo/wt', branch: 'b4m/one', safe: true, removable: true, reason: null } : null
    );
    Object.assign(window.b4m, { chat: { inspectWorktreeRemoval } });
    const code = SESSIONS.map(session => ({ ...session, mode: 'code', directory: '/repo' }) as ChatSessionSummary);
    await mount(code, null, { mode: 'code' });
    await clickRow('s1', PRIMARY);
    await clickRow('s2', PRIMARY);
    act(() => query('sidebar-selection-delete-btn')?.click());
    await settle();

    expect(inspectWorktreeRemoval.mock.calls.map(([id]) => id)).toEqual(['s1', 's2']);
    expect(query('bulk-delete-worktree-checkbox-s1')?.querySelector('input')?.checked).toBe(true);
    expect(query('bulk-delete-worktree-checkbox-s2')).toBeNull();
    act(() => query('bulk-delete-confirm-btn')?.click());
    await settle();
    expect(onDeleteMany).toHaveBeenCalledExactlyOnceWith([
      { id: 's1', removeWorktree: true },
      { id: 's2', removeWorktree: false },
    ]);
  });

  describe('selection bar', () => {
    const bar = () => query('sidebar-selection-bar');

    it('shows the count while a selection exists, hides Select all once every row is in, and Clear empties it', async () => {
      await mount();
      expect(bar()).toBeNull();
      await clickRow('s1', PRIMARY);
      await clickRow('s2', PRIMARY);
      expect(bar()?.getAttribute('role')).toBe('toolbar');
      expect(query('sidebar-selection-count')?.textContent).toBe('2 selected');
      expect(query('sidebar-selection-count')?.getAttribute('aria-live')).toBe('polite');

      act(() => query('sidebar-selection-select-all-btn')?.click());
      await settle();
      expect(selectedIds()).toEqual(['s1', 's2', 's3', 's4']);
      expect(query('sidebar-selection-select-all-btn')).toBeNull();

      act(() => query('sidebar-selection-clear-btn')?.click());
      await settle();
      expect(selectedIds()).toEqual([]);
      expect(bar()).toBeNull();
    });

    it('keeps only the chats that failed to archive selected, and says how many', async () => {
      const onArchiveMany = vi.fn<(s: ChatSessionSummary[], archive: boolean) => Promise<string[]>>(async () => ['s2']);
      await mount(SESSIONS, null, { onArchiveMany });
      await clickRow('s1', PRIMARY);
      await clickRow('s2', PRIMARY);
      act(() => query('sidebar-selection-archive-btn')?.click());
      await settle();
      expect(onArchiveMany.mock.calls[0]?.[1]).toBe(true);
      expect(query('sidebar-selection-error')?.textContent).toBe('Could not archive 1 of 2 chats. Try again.');
      expect(selectedIds()).toEqual(['s2']);
    });

    it('says remove rather than delete when only web chats were selected', async () => {
      const web = (id: string, title: string) =>
        summary(id, title, { importOrigin: { kind: 'b4m-web' } } as Partial<ChatSessionSummary>);
      onDeleteMany = vi.fn(async () => ['s1']);
      await mount([web('s1', 'One'), web('s2', 'Two'), ...SESSIONS.slice(2)]);
      await clickRow('s1', PRIMARY);
      await clickRow('s2', PRIMARY);
      act(() => query('sidebar-selection-delete-btn')?.click());
      await settle();
      act(() => query('bulk-delete-confirm-btn')?.click());
      await settle();
      expect(query('sidebar-selection-error')?.textContent).toBe('Could not remove 1 of 2 chats. Try again.');
      expect(selectedIds()).toEqual(['s1']);
    });

    it('says delete when a mixed selection of web and local chats failed to go', async () => {
      const web = summary('s1', 'One', { importOrigin: { kind: 'b4m-web' } } as Partial<ChatSessionSummary>);
      onDeleteMany = vi.fn(async () => ['s1']);
      await mount([web, ...SESSIONS.slice(1)]);
      await clickRow('s1', PRIMARY);
      await clickRow('s2', PRIMARY);
      act(() => query('sidebar-selection-delete-btn')?.click());
      await settle();
      act(() => query('bulk-delete-confirm-btn')?.click());
      await settle();
      expect(query('sidebar-selection-error')?.textContent).toBe('Could not delete 1 of 2 chats. Try again.');
    });

    it('moves only the selected chats a section can take', async () => {
      const moveMany = vi.fn<(ids: readonly string[], sectionId: string | null) => Promise<string[]>>(async () => []);
      const sections = { sections: [{ id: 'w', name: 'Work' }], assignments: {} };
      await mount([summary('s1', 'One', { pinned: true }), ...SESSIONS.slice(1)], null, {
        userSections: sections,
        sectionActions: {
          create: () => {},
          rename: () => {},
          remove: () => {},
          move: () => {},
          moveMany,
          createWith: async () => [],
        },
      });
      await clickRow('s1', PRIMARY);
      await clickRow('s2', PRIMARY);
      await clickRow('s3', PRIMARY);
      act(() => query('sidebar-selection-move-btn')?.click());
      await settle();
      act(() => query('sidebar-selection-move-to-btn')?.click());
      await settle();
      expect(moveMany).toHaveBeenCalledExactlyOnceWith(['s2', 's3'], 'w');
      expect(selectedIds()).toEqual([]);
    });
  });
});
