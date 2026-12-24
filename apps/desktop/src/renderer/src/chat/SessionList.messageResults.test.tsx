// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import type { LocalMessageSearchResult } from '@shared/history';
import type { ChatSessionMode, ChatSessionStatus, ChatSessionSummary } from '@shared/chat';
import { EMPTY_SIDEBAR_SECTIONS, type SidebarSectionsState } from '@shared/sidebarSections';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopTheme } from '../theme';
import { SessionList } from './SessionList';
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

interface Props {
  sessions: ChatSessionSummary[];
  activeId?: string | null;
  statuses?: ReadonlyMap<string, ChatSessionStatus>;
  collapsed?: boolean;
  mode?: ChatSessionMode;
  userSections?: SidebarSectionsState;
  onSelect?: (sessionId: string) => void;
  onOpenMessageResult?: (sessionId: string, query: string) => void;
  onTurnOnWebSync?: () => void;
}

let root: Root | null = null;
let host: HTMLElement | null = null;

function render({
  sessions,
  activeId = null,
  statuses = new Map(),
  collapsed = false,
  mode = 'chat',
  userSections = EMPTY_SIDEBAR_SECTIONS,
  onSelect = () => {},
  onOpenMessageResult,
  onTurnOnWebSync,
}: Props) {
  act(() => {
    root?.render(
      <CssVarsProvider theme={desktopTheme}>
        <SessionList
          sessions={sessions}
          mode={mode}
          loading={false}
          activeId={activeId}
          statuses={statuses}
          prSummaries={new Map()}
          collapsed={collapsed}
          onToggleCollapsed={() => {}}
          onSelect={onSelect}
          onOpenMessageResult={onOpenMessageResult}
          onCreate={() => {}}
          onCreateInProject={() => {}}
          onCreateInSection={() => {}}
          onDelete={() => {}}
          onTogglePin={() => {}}
          onToggleArchived={() => {}}
          onSetOrchestratorLabel={() => {}}
          onRename={() => {}}
          onExport={() => {}}
          userSections={userSections}
          sectionActions={{
            create: () => {},
            rename: () => {},
            remove: () => {},
            move: () => {},
            moveMany: async () => [],
            createWith: async () => [],
          }}
          onTurnOnWebSync={onTurnOnWebSync}
        />
      </CssVarsProvider>
    );
  });
}

const all = (testId: string, scope: ParentNode = document) =>
  Array.from(scope.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`));
const query = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const click = (node: HTMLElement | null) => {
  if (!node) throw new Error('nothing to click');
  act(() => node.click());
};

function typeSearch(text: string) {
  const input = query('chat-search-input') as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  Object.assign(window, { b4m: { host: chatBackedHostBridge() } });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

type Results = { messages: LocalMessageSearchResult[]; pages: LocalMessageSearchResult[] };
type SearchState = { enabled: boolean; explicit: boolean; nudgeDismissed: boolean };

const chats = (titles: string[]) =>
  titles.map(
    (title, index) =>
      ({
        id: `c${index}`,
        title,
        mode: 'chat',
        messageCount: 1,
        createdAt: '2026-10-01T00:00:00.000Z',
        updatedAt: '2026-10-01T00:00:00.000Z',
      }) as ChatSessionSummary
  );

const hit = (sessionId: string, extra: Partial<LocalMessageSearchResult> = {}): LocalMessageSearchResult => ({
  id: `session:${sessionId}`,
  kind: 'session',
  sessionId,
  title: `Title of ${sessionId}`,
  snippet: 'the <mark>budget</mark> line',
  capturedAt: '2026-10-01T00:00:00.000Z',
  mode: 'chat',
  archived: false,
  ...extra,
});

const searchMessages = vi.fn<(query: string, mode: string) => Promise<Results>>();
const messageSearchState = vi.fn<() => Promise<SearchState>>();
const setMessageSearch = vi.fn<(change: Partial<SearchState>) => Promise<SearchState>>();
let emit: (method: string, params: unknown) => void = () => {};
let historyChanged: () => void = () => {};

const ON: SearchState = { enabled: true, explicit: true, nudgeDismissed: false };

function stubHost(remote = false) {
  const chat = {
    searchMessages,
    messageSearchState,
    setMessageSearch,
    onLocalNotification: (listener: typeof emit) => {
      emit = listener;
      return () => {};
    },
    onHistoryChanged: (listener: () => void) => {
      historyChanged = listener;
      return () => {};
    },
  };
  const bridge = chatBackedHostBridge(remote ? { remote: { hostId: 'devbox' } } : {});
  Object.assign(window, { b4m: { host: bridge, chat } });
  return bridge;
}

const rows = () => all('message-results-row');
const search = async (text: string) => {
  typeSearch(text);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(150);
  });
};

describe('SessionList message results', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    searchMessages.mockReset().mockResolvedValue({ messages: [], pages: [] });
    messageSearchState.mockReset().mockResolvedValue(ON);
    setMessageSearch.mockReset().mockResolvedValue(ON);
    stubHost();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('searches the current mode and lists message hits after a divider, minus title matches', async () => {
    searchMessages.mockResolvedValue({ messages: [hit('c0'), hit('c1'), hit('c1', { id: 'dup' })], pages: [] });
    render({ sessions: chats(['Budget plan', 'Groceries']) });
    await search('budget');
    expect(searchMessages).toHaveBeenLastCalledWith('budget', 'chat');
    expect(rows().map(row => row.dataset.sessionId)).toEqual(['c1']);
    expect(query('message-results-divider')?.getAttribute('role')).toBe('separator');
    expect(rows()[0].querySelector('mark')?.textContent).toBe('budget');
    expect(query('message-results')?.textContent).toContain('In messages');
  });

  it('asks the host for Code hits in Code, and opens a hit when clicked', async () => {
    const onSelect = vi.fn();
    searchMessages.mockResolvedValue({ messages: [hit('elsewhere', { mode: 'code' })], pages: [] });
    render({ sessions: chats(['Groceries']), mode: 'code', onSelect });
    await search('budget');
    expect(searchMessages).toHaveBeenLastCalledWith('budget', 'code');
    expect(query('message-results-divider')).toBeNull();
    click(rows()[0]);
    expect(onSelect).toHaveBeenCalledWith('elsewhere');
  });

  it('shows 5, then 15, then 30 hits under Show more', async () => {
    const many = Array.from({ length: 40 }, (_, index) => hit(`m${index}`));
    searchMessages.mockResolvedValue({ messages: many, pages: [] });
    render({ sessions: chats(['Groceries']) });
    await search('budget');
    expect(rows()).toHaveLength(5);
    click(query('message-results-show-more'));
    expect(rows()).toHaveLength(15);
    click(query('message-results-show-more'));
    expect(rows()).toHaveLength(30);
    expect(query('message-results-show-more')).toBeNull();
  });

  it('lists visited pages in their own section', async () => {
    searchMessages.mockResolvedValue({
      messages: [],
      pages: [hit('c0', { id: 'page:1', kind: 'page', url: 'https://example.com' })],
    });
    render({ sessions: chats(['Groceries']) });
    await search('budget');
    expect(query('page-results')?.textContent).toContain('Pages visited');
    expect(all('page-results-row')).toHaveLength(1);
  });

  it('says nothing matched in place of the empty-list line', async () => {
    render({ sessions: chats(['Groceries']) });
    await search('zzz');
    expect(query('message-results-no-match')?.textContent).toBe('No chats or messages match "zzz".');
    expect(query('message-results-no-match')?.getAttribute('role')).toBe('status');
    expect(query('chat-sessions-empty')).toBeNull();
    expect(query('message-results-divider')).toBeNull();
  });

  it('says nothing matched only once the search is back, naming titles alone while message search is off', async () => {
    messageSearchState.mockResolvedValue({ enabled: false, explicit: true, nudgeDismissed: false });
    render({ sessions: chats(['Groceries']) });
    typeSearch('zzz');
    expect(query('message-results-no-match')).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(query('message-results-no-match')?.textContent).toBe('No chats match "zzz".');
  });

  it('reports a failed search with its reason and searches again on Try again', async () => {
    searchMessages
      .mockRejectedValueOnce(new Error('Index unavailable'))
      .mockResolvedValueOnce({ messages: [hit('m1')], pages: [] });
    render({ sessions: chats(['Groceries']) });
    await search('budget');
    const alert = query('local-history-error');
    expect(alert?.textContent).toContain("Couldn't search messages.");
    expect(alert?.querySelector('[aria-description]')?.getAttribute('aria-description')).toBe('Index unavailable');
    expect(query('message-results-no-match')).toBeNull();
    click(query('local-history-retry-btn'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(query('local-history-error')).toBeNull();
    expect(rows()).toHaveLength(1);
  });

  it('shows backfill progress until the final count arrives', async () => {
    render({ sessions: chats(['Groceries']) });
    await search('budget');
    act(() => emit('history/indexing', { done: 3, total: 1200 }));
    expect(query('message-results-indexing')?.textContent).toBe(
      `Indexing messages: 3 of ${(1200).toLocaleString()} chats`
    );
    act(() => emit('history/indexing', { done: 1200, total: 1200 }));
    expect(query('message-results-indexing')).toBeNull();
  });

  it('offers message search only to someone who never chose', async () => {
    messageSearchState.mockResolvedValue({ enabled: false, explicit: false, nudgeDismissed: false });
    render({ sessions: chats(['Groceries']) });
    await search('budget');
    click(query('message-search-nudge-btn'));
    expect(setMessageSearch).toHaveBeenCalledWith({ enabled: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(query('message-search-nudge')).toBeNull();
  });

  it('shows a nudge failure inline with role alert, and clears it on a later success', async () => {
    messageSearchState.mockResolvedValue({ enabled: false, explicit: false, nudgeDismissed: false });
    setMessageSearch.mockRejectedValueOnce(new Error('Host unreachable'));
    render({ sessions: chats(['Groceries']) });
    await search('budget');
    expect(query('message-search-nudge-error')).toBeNull();

    click(query('message-search-nudge-btn'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const alert = query('message-search-nudge-error');
    expect(alert?.getAttribute('role')).toBe('alert');
    expect(alert?.textContent).toBe('Could not change message search. Host unreachable');

    setMessageSearch.mockResolvedValueOnce(ON);
    click(query('message-search-nudge-btn'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(query('message-search-nudge-error')).toBeNull();
  });

  it('keeps the offer away after an explicit choice or a dismissal', async () => {
    messageSearchState.mockResolvedValue({ enabled: false, explicit: true, nudgeDismissed: false });
    render({ sessions: chats(['Groceries']) });
    await search('budget');
    expect(query('message-search-nudge')).toBeNull();
    act(() =>
      emit('history/messageSearchChanged', { state: { enabled: false, explicit: false, nudgeDismissed: true } })
    );
    expect(query('message-search-nudge')).toBeNull();
  });

  it('opens the first message hit on Enter when no title matches, and ArrowDown focuses a row', async () => {
    const onSelect = vi.fn();
    searchMessages.mockResolvedValue({ messages: [hit('m1'), hit('m2')], pages: [] });
    render({ sessions: chats(['Groceries']), onSelect });
    await search('budget');
    const input = query('chat-search-input') as HTMLInputElement;
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(document.activeElement).toBe(rows()[0]);
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onSelect).toHaveBeenCalledWith('m1');
  });

  it('opens a message hit with its query for the find bar, by click and by Enter', async () => {
    const onSelect = vi.fn();
    const onOpenMessageResult = vi.fn();
    searchMessages.mockResolvedValue({ messages: [hit('m1'), hit('m2')], pages: [] });
    render({ sessions: chats(['Groceries']), onSelect, onOpenMessageResult });
    await search('budget');
    click(rows()[1]);
    expect(onOpenMessageResult).toHaveBeenLastCalledWith('m2', 'budget');
    act(() => {
      (query('chat-search-input') as HTMLInputElement).dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })
      );
    });
    expect(onOpenMessageResult).toHaveBeenLastCalledWith('m1', 'budget');
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('points at web sync in Chat only', async () => {
    const onTurnOnWebSync = vi.fn();
    render({ sessions: chats(['Groceries']), onTurnOnWebSync });
    await search('budget');
    click(query('message-search-sync-hint-btn'));
    expect(onTurnOnWebSync).toHaveBeenCalledOnce();
    render({ sessions: chats(['Groceries']), onTurnOnWebSync, mode: 'code' });
    expect(query('message-search-sync-hint')).toBeNull();
  });

  it("searches again for this computer's index change, not another host's", async () => {
    const bridge = stubHost(true);
    render({ sessions: chats(['Groceries']) });
    await search('budget');
    const calls = searchMessages.mock.calls.length;
    act(() => bridge.remote?.notify('history/changed', { state: { entries: 3 } }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(searchMessages).toHaveBeenCalledTimes(calls);
    act(() => historyChanged());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(searchMessages).toHaveBeenCalledTimes(calls + 1);
  });
});
