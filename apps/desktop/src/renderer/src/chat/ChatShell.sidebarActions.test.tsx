// @vitest-environment jsdom
import { act } from './lazyPanel.testHelper';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import type { ChatSession, ChatSessionSummary } from '@shared/chat';
import type { SidebarSectionsState } from '@shared/sidebarSections';
import type { SessionWorktreeRemoval } from '@shared/worktreeRemoval';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopTheme } from '../theme';
import './chatShellMocks.testHelper';
import { ChatShell } from './ChatShell';
import { clearLastSession } from './lastSession';
import { chatBackedHostBridge } from '../__fixtures__/chatBackedHostBridge';
import { isMac } from './platform';
import { useFeedbackStore } from '../feedback/feedbackStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('./CustomizePanel', () => ({ CustomizeScreen: () => null, useCustomizeAttention: () => undefined }));
// Only its send matters here, and its pickers and menus are a good share of every render.
vi.mock('./Composer', () => ({
  Composer: ({ onSend }: { onSend: (text: string) => void }) => (
    <button data-testid="test-send" onClick={() => onSend('First prompt')}>
      Send
    </button>
  ),
}));
// The 3D engine's iframe would make jsdom boot a whole extra window on every mount.
vi.mock('./model3d/modelEngineFrame', async importOriginal => ({
  ...(await importOriginal<typeof import('./model3d/modelEngineFrame')>()),
  ModelEngineFrame: class {
    warm() {
      return this;
    }
    dispose() {}
    async build() {
      return null;
    }
  },
}));

window.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener() {},
  removeListener() {},
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent: () => false,
})) as typeof window.matchMedia;

window.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const OPEN: ChatSessionSummary = {
  id: 'open-1',
  title: 'Open thread',
  model: 'test-model',
  mode: 'chat',
  approvalMode: 'ask',
  reasoningEffort: 'medium',
  messageCount: 0,
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
};
const FRESH: ChatSessionSummary = { ...OPEN, id: 'fresh-1', title: 'Fresh thread' };

const work: SidebarSectionsState = { sections: [{ id: 'work', name: 'Work' }], assignments: {} };
const placed: SidebarSectionsState = { ...work, assignments: { 'fresh-1': 'work' } };

const safe: SessionWorktreeRemoval = {
  path: '/repo/.b4m/worktrees/test',
  branch: 'b4m/test',
  safe: true,
  removable: true,
  reason: null,
};

/**
 * Everything ChatShell reaches over IPC that this test does not care about: subscriptions hand
 * back an unsubscribe, and every call resolves to an empty list.
 */
function quietBridge(overrides: Record<string, unknown>) {
  return new Proxy(overrides, {
    get(target, name: string | symbol) {
      if (typeof name !== 'string') return undefined;
      if (name in target) return target[name];
      if (name.startsWith('on')) return () => () => undefined;
      return async () => [];
    },
  });
}

let root: Root | null = null;
let host: HTMLElement | null = null;
let resolveRename: (value: ChatSessionSummary | null) => void = () => {};
let createSession = vi.fn<(request?: unknown) => Promise<unknown>>();
const deleteSession = vi.fn<(sessionId: string, removeWorktree: boolean) => Promise<void>>();
const deleteSessionTree = vi.fn<(...args: unknown[]) => Promise<{ deleted: string[]; error?: string }>>();
let nestedSessions: ChatSessionSummary[] = [];
const inspectWorktreeRemoval =
  vi.fn<(sessionId: string, alsoDeleting?: string[]) => Promise<SessionWorktreeRemoval | null>>();

beforeEach(() => {
  deleteSession.mockReset();
  deleteSession.mockResolvedValue(undefined);
  deleteSessionTree.mockReset();
  nestedSessions = [];
  inspectWorktreeRemoval.mockReset();
  inspectWorktreeRemoval.mockResolvedValue(safe);
  createSession = vi.fn(() => Promise.resolve({ session: FRESH, sidebarSections: placed }));
  clearLastSession();
  Element.prototype.scrollIntoView = () => undefined;
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    }
  );
  (window as unknown as { b4m: unknown }).b4m = new Proxy(
    {
      host: chatBackedHostBridge(),
      chat: quietBridge({
        defaultsForNewSession: async () => ({ model: 'test-model', approvalMode: 'auto', reasoningEffort: 'default' }),
        listSessions: async () => (createSession.mock.calls.length ? [FRESH, OPEN] : [OPEN, ...nestedSessions]),
        getSession: async (id: string) =>
          ({ ...(id === FRESH.id ? FRESH : OPEN), messages: [] }) as unknown as ChatSession,
        getQueuedMessages: async () => [],
        getSessionStatuses: async () => [],
        listModels: async () => ({ models: [] }),
        createSession,
        sendMessage: async () => ({ ok: true, messageId: 'first' }),
        renameSession: (_id: string, _title: string) =>
          new Promise<ChatSessionSummary | null>(resolve => (resolveRename = resolve)),
        inspectWorktreeRemoval,
        deleteSession,
        deleteSessionTree,
      }),
      sidebar: quietBridge({ getSections: async () => work }),
    },
    {
      get(target, name: string | symbol) {
        if (typeof name !== 'string') return undefined;
        return name in target ? target[name as 'chat' | 'sidebar'] : quietBridge({});
      },
    }
  );
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  clearLastSession();
  vi.unstubAllGlobals();
});

const query = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const el = (testId: string) => {
  const found = query(testId);
  if (!found) throw new Error(`no ${testId}`);
  return found;
};

/** What the sidebar draws inside one user section; throws when the section is not there. */
const inSection = (sectionId: string, testId: string) => {
  const found = document.querySelector<HTMLElement>(
    `[data-testid="sidebar-section"][data-section-id="${sectionId}"] [data-testid="${testId}"]`
  );
  if (!found) throw new Error(`no ${testId} in section ${sectionId}`);
  return found;
};

async function mount() {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <CssVarsProvider theme={desktopTheme}>
        <ChatShell />
      </CssVarsProvider>
    );
  });
  await act(async () => undefined);
}

async function openSession() {
  await mount();
  await act(async () => el('chat-session-item').click());
  await act(async () => undefined);
  expect(el('chat-session-title').textContent).toBe(OPEN.title);
}

describe('renaming the open session from the sidebar', () => {
  it('updates the conversation header as well as the row, and the header rename claims Escape', async () => {
    await openSession();

    act(() => {
      el('chat-session-title-text').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    const input = el('chat-session-rename-input') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    act(() => {
      setter?.call(input, 'Renamed thread');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });

    // Before main answers: the header shows the optimistic title.
    expect(el('chat-session-title').textContent).toBe('Renamed thread');

    // A refusal rolls the header back with the row.
    await act(async () => resolveRename(null));
    expect(el('chat-session-title').textContent).toBe('Open thread');
    expect(el('chat-session-title-text').textContent).toBe('Open thread');

    // Cancelling the header rename claims Escape, so the orchestrator dock does not also hide.
    act(() => el('chat-session-title').click());
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      el('chat-rename-input').dispatchEvent(escape);
    });
    expect(escape.defaultPrevented).toBe(true);
    expect(el('chat-session-title').textContent).toBe('Open thread');
  });
});

// The dialog's own choices (default, unchecked, cancel, unsafe) are DeleteSessionDialog.test.tsx's;
// here only the wiring through the real sessions owner.
describe('deleting the open session from the sidebar', () => {
  function holdDeletion() {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    deleteSession.mockReturnValueOnce(
      new Promise<void>((done, fail) => {
        resolve = done;
        reject = fail;
      })
    );
    return { resolve, reject };
  }

  async function openDeleteDialog() {
    await openSession();
    await act(async () => el('chat-session-menu-btn').click());
    await act(async () => el('chat-delete-session-btn').click());
    expect(inspectWorktreeRemoval).toHaveBeenCalledExactlyOnceWith(OPEN.id);
    expect(el('delete-session-dialog')).toBeTruthy();
    expect(deleteSession).not.toHaveBeenCalled();
  }

  function expectSessionDeleted() {
    expect(query('chat-session-item')).toBeNull();
    expect(query('chat-session-title')).toBeNull();
    expect(query('delete-session-dialog')).toBeNull();
  }

  it('forwards the default safe cleanup choice through the real sessions owner', async () => {
    await openDeleteDialog();
    await act(async () => el('delete-session-confirm-btn').click());
    expect(deleteSession).toHaveBeenCalledExactlyOnceWith(OPEN.id, true);
    expectSessionDeleted();
  });

  it('closes the modal while cleanup runs and preserves navigation to another conversation', async () => {
    const { resolve } = holdDeletion();
    await openDeleteDialog();
    await act(async () => el('delete-session-confirm-btn').click());
    expect(query('delete-session-dialog')).toBeNull();
    expect(el('delete-session-progress').textContent).toContain('Deleting conversation');
    expect(el('chat-session-title').textContent).toBe(OPEN.title);
    await act(async () => el('chat-session-menu-btn').click());
    await act(async () => el('chat-delete-session-btn').click());
    expect(query('delete-session-dialog')).toBeNull();
    expect(deleteSession).toHaveBeenCalledOnce();
    await act(async () => el('sidebar-section-new-btn').click());
    await act(async () => el('test-send').click());
    expect(el('chat-session-title').textContent).toBe(FRESH.title);
    await act(async () => resolve());
    expect(el('chat-session-title').textContent).toBe(FRESH.title);
    expect(query('delete-session-progress')).toBeNull();
  });

  it('reports a background refusal and lets the user review deletion without cleanup', async () => {
    const { reject } = holdDeletion();
    await openDeleteDialog();
    await act(async () => el('delete-session-confirm-btn').click());
    expect(query('delete-session-dialog')).toBeNull();
    await act(async () => reject(new Error('Worktree is locked')));
    expect(el('chat-session-title-text').textContent).toBe(OPEN.title);
    expect(el('chat-session-title').textContent).toBe(OPEN.title);
    expect(el('delete-session-failure').textContent).toContain('Worktree is locked');
    await act(async () => el('report-this-btn').click());
    expect(useFeedbackStore.getState().request?.error).toEqual({
      kind: 'app_error',
      message: 'Worktree is locked',
      source: 'delete chat',
    });
    await act(async () => el('delete-session-retry-btn').click());
    expect(el('delete-session-worktree-checkbox').querySelector('input')?.checked).toBe(false);
    await act(async () => el('delete-session-confirm-btn').click());
    expect(deleteSession).toHaveBeenCalledTimes(2);
    expect(deleteSession).toHaveBeenNthCalledWith(2, OPEN.id, false);
    expectSessionDeleted();
  });

  describe('with a nested conversation', () => {
    const CHILD: ChatSessionSummary = {
      ...OPEN,
      id: 'child-1',
      title: 'Child thread',
      origin: { parentSessionId: OPEN.id, depth: 1, seedPrompt: 'child task' },
    };

    async function openRowMenu(row: number) {
      nestedSessions = [CHILD];
      await mount();
      await act(async () =>
        document.querySelectorAll<HTMLElement>('[data-testid="chat-session-menu-btn"]')[row].click()
      );
      await act(async () => el('chat-delete-session-btn').click());
    }

    it('refuses to delete a parent while one of its children is already being deleted', async () => {
      let resolve!: () => void;
      deleteSession.mockReturnValueOnce(new Promise<void>(done => (resolve = done)));
      await openRowMenu(1);
      await act(async () => el('delete-session-confirm-btn').click());
      expect(deleteSession).toHaveBeenCalledExactlyOnceWith(CHILD.id, true);
      await act(async () => document.querySelectorAll<HTMLElement>('[data-testid="chat-session-menu-btn"]')[0].click());
      await act(async () => el('chat-delete-session-btn').click());
      await act(async () => el('delete-session-with-nested-btn').click());
      expect(el('delete-session-failure').textContent).toContain('already being deleted');
      expect(deleteSessionTree).not.toHaveBeenCalled();
      await act(async () => resolve());
    });

    it('drops only the deleted children when a tree deletion partly fails, and offers a retry', async () => {
      deleteSessionTree.mockResolvedValueOnce({ deleted: [CHILD.id], error: 'Parent worktree is locked' });
      await openRowMenu(0);
      expect(document.querySelectorAll('[data-testid="chat-session-item"]')).toHaveLength(2);
      await act(async () => el('delete-session-with-nested-btn').click());
      expect(deleteSessionTree).toHaveBeenCalledOnce();
      expect(el('delete-session-failure').textContent).toContain('Parent worktree is locked');
      expect(el('delete-session-retry-btn')).toBeTruthy();
      expect(document.querySelectorAll('[data-testid="chat-session-item"]')).toHaveLength(1);
      expect(el('chat-session-item').textContent).toContain(OPEN.title);
    });
  });
});

describe('bulk deleting from the sidebar', () => {
  const OTHER: ChatSessionSummary = { ...OPEN, id: 'other-1', title: 'Other thread' };
  const primary = isMac ? { metaKey: true } : { ctrlKey: true };
  const rowOf = (id: string) =>
    document.querySelector<HTMLElement>(`[data-testid="chat-session-item"][data-session-id="${id}"]`)!;

  it('removes a shared worktree after deleting its other selected owner', async () => {
    nestedSessions = [OTHER];
    inspectWorktreeRemoval.mockImplementation(async (_id, alsoDeleting) =>
      alsoDeleting ? safe : { ...safe, safe: false, removable: false, reason: 'Used by another conversation' }
    );
    let completeOther!: () => void;
    deleteSession.mockImplementation(id => {
      if (id === OTHER.id) return new Promise<void>(resolve => (completeOther = resolve));
      return Promise.resolve();
    });
    await openSession();
    for (const id of [OPEN.id, OTHER.id]) {
      await act(async () => {
        rowOf(id).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...primary }));
      });
    }
    await act(async () =>
      rowOf(OTHER.id).closest('li')?.querySelector<HTMLElement>('[data-testid="chat-session-menu-btn"]')?.click()
    );
    await act(async () => el('chat-bulk-delete-btn').click());
    expect(el('bulk-delete-dialog').textContent).toContain('Delete 2 chats?');
    expect(query(`bulk-delete-worktree-checkbox-${OPEN.id}`)).toBeTruthy();
    expect(query(`bulk-delete-worktree-checkbox-${OTHER.id}`)).toBeNull();
    expect(deleteSession).not.toHaveBeenCalled();

    await act(async () => el('bulk-delete-confirm-btn').click());
    expect(deleteSession).toHaveBeenCalledExactlyOnceWith(OTHER.id, false);
    await act(async () => completeOther());
    expect(deleteSession).toHaveBeenCalledTimes(2);
    expect(deleteSession).toHaveBeenLastCalledWith(OPEN.id, true);
    expect(query('chat-session-item')).toBeNull();
    expect(query('chat-session-title')).toBeNull();
  });

  it('skips a selected chat that is already being deleted instead of counting it as a failure', async () => {
    nestedSessions = [OTHER];
    inspectWorktreeRemoval.mockResolvedValue(null);
    await openSession();
    let resolve!: () => void;
    deleteSession.mockReturnValueOnce(new Promise<void>(done => (resolve = done)));
    await act(async () => {
      rowOf(OPEN.id).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...primary }));
    });
    await act(async () =>
      rowOf(OTHER.id).closest('li')?.querySelector<HTMLElement>('[data-testid="chat-session-menu-btn"]')?.click()
    );
    await act(async () => el('chat-delete-session-btn').click());
    await act(async () => el('delete-session-confirm-btn').click());
    expect(deleteSession).toHaveBeenCalledExactlyOnceWith(OTHER.id, expect.any(Boolean));
    await act(async () => {
      rowOf(OTHER.id).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...primary }));
    });

    await act(async () => el('sidebar-selection-delete-btn').click());
    expect(el('bulk-delete-dialog').textContent).toContain('Delete 2 chats?');
    await act(async () => el('bulk-delete-confirm-btn').click());
    await act(async () => undefined);
    expect(deleteSession).toHaveBeenCalledTimes(2);
    expect(deleteSession).toHaveBeenLastCalledWith(OPEN.id, false);
    expect(query('sidebar-selection-error')).toBeNull();
    await act(async () => resolve());
  });

  it('keeps a chat that failed to delete selected and counts it in one sidebar alert', async () => {
    nestedSessions = [OTHER];
    await openSession();
    deleteSession.mockImplementation(async id => {
      if (id === OTHER.id) throw new Error('host offline');
    });
    for (const id of [OPEN.id, OTHER.id]) {
      await act(async () => {
        rowOf(id).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...primary }));
      });
    }
    await act(async () => el('sidebar-selection-delete-btn').click());
    await act(async () => el('bulk-delete-confirm-btn').click());
    await act(async () => undefined);

    expect(el('sidebar-selection-error').textContent).toBe('Could not delete 1 of 2 chats. Try again.');
    expect(rowOf(OTHER.id).dataset.multiSelected).toBe('true');
  });
});

describe("starting a new session from a section's header", () => {
  it('keeps the section draft out of the sidebar until the first send', async () => {
    await mount();

    await act(async () => el('sidebar-section-new-btn').click());
    await act(async () => undefined);

    expect(createSession).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="chat-session-title-text"]')?.textContent).not.toBe('Fresh thread');
    await act(async () => el('test-send').click());
    expect(createSession).toHaveBeenCalledWith({
      sectionId: 'work',
      web: expect.objectContaining({ prompt: expect.any(String), attachments: 0 }),
    });
    expect(el('chat-session-title').textContent).toBe('Fresh thread');
    expect(inSection('work', 'chat-session-title-text').textContent).toBe('Fresh thread');
  });

  it('says so when main could not save the placement', async () => {
    createSession.mockResolvedValue({ session: FRESH, placementFailed: true });
    await mount();

    await act(async () => el('sidebar-section-new-btn').click());
    await act(async () => undefined);
    expect(createSession).not.toHaveBeenCalled();
    await act(async () => el('test-send').click());

    expect(el('chat-section-error').textContent).toBe('Could not put the new session in its section.');
  });
});
