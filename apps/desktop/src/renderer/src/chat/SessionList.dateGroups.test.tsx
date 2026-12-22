// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import type { ChatSessionSummary } from '@shared/chat';
import { EMPTY_SIDEBAR_SECTIONS } from '@shared/sidebarSections';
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

let host: HTMLDivElement | null = null;
let root: Root | null = null;
let onSelect = vi.fn<(id: string) => void>();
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
          onDelete={() => {}}
          onDeleteMany={async () => []}
          onTogglePin={() => {}}
          onToggleArchived={() => {}}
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

async function clickRow(id: string, init: MouseEventInit = {}) {
  act(() => {
    row(id).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
  });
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

beforeEach(() => {
  Object.assign(window, {
    b4m: { host: chatBackedHostBridge(), chat: { inspectWorktreeRemoval: vi.fn(async () => null) } },
  });
  onSelect = vi.fn();
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

// 09:00 local on Tue 15 Dec 2026.
const NOW = new Date(2026, 11, 15, 9);
const at = (month: number, day: number, hour = 12) => new Date(2026, month, day, hour).toISOString();
const dated = (id: string, updatedAt: string, extra: Partial<ChatSessionSummary> = {}) =>
  summary(id, id, { updatedAt, createdAt: updatedAt, ...extra });
const SESSIONS = [
  dated('today-a', at(11, 15, 8)),
  dated('today-b', at(11, 15, 7)),
  dated('yesterday', at(11, 14)),
  dated('week', at(11, 10)),
  dated('november', at(10, 2)),
];

const headers = () =>
  Array.from(document.querySelectorAll<HTMLElement>('[data-testid="sidebar-date-group"]'), group => [
    group.dataset.group,
    Array.from(
      group.querySelectorAll<HTMLElement>('[data-testid="chat-session-item"]'),
      node => node.dataset.sessionId
    ),
  ]);

describe('SessionList date groups', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('draws unfiled chats under date headers, newest first, with no divider when they come first', async () => {
    await mount();
    expect(headers()).toEqual([
      ['Today', ['today-a', 'today-b']],
      ['Yesterday', ['yesterday']],
      ['Previous 7 Days', ['week']],
      ['November', ['november']],
    ]);
    expect(document.body.textContent).not.toContain('Conversations');
    expect(query('sidebar-date-groups-divider')).toBeNull();
  });

  it('labels each group list by its header for screen readers', async () => {
    await mount();
    const group = document.querySelector<HTMLElement>('[data-testid="sidebar-date-group"]');
    const list = group?.querySelector('[aria-labelledby]');
    const labelId = list?.getAttribute('aria-labelledby');
    expect(labelId && document.getElementById(labelId)?.textContent).toBe('Today');
  });

  it('shows a lone Today header for a new user', async () => {
    await mount([dated('only', at(11, 15, 8))]);
    expect(headers()).toEqual([['Today', ['only']]]);
  });

  it('draws a divider between Pinned and the first date header', async () => {
    await mount([dated('pin', at(11, 15, 8), { pinned: true }), ...SESSIONS.slice(1)]);
    const divider = query('sidebar-date-groups-divider');
    expect(divider).not.toBeNull();
    expect(divider?.nextElementSibling?.getAttribute('data-group')).toBe('Today');
    expect(document.querySelectorAll('[data-testid="sidebar-date-groups-divider"]')).toHaveLength(1);
  });

  it('keeps date headers on search matches and drops the empty groups', async () => {
    await mount();
    await search('today-a');
    expect(headers()).toEqual([['Today', ['today-a']]]);
    await search('november');
    expect(headers()).toEqual([['November', ['november']]]);
  });

  it('shift+click selects a range across date groups in drawn order', async () => {
    await mount(SESSIONS, 'today-b');
    await clickRow('week', { shiftKey: true });
    expect(selectedIds()).toEqual(['today-b', 'yesterday', 'week']);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('moves rows down a group once the local day turns over and the window regains focus', async () => {
    await mount();
    vi.setSystemTime(new Date(2026, 11, 16, 0, 5));
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await settle();
    expect(headers().map(([label]) => label)).toEqual(['Yesterday', 'Previous 7 Days', 'November']);
    expect(headers()[0]).toEqual(['Yesterday', ['today-a', 'today-b']]);
  });

  it('moves rows down a group at each local midnight with no focus event', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date(2026, 11, 15, 23, 59));
    await mount();
    expect(headers()[0]).toEqual(['Today', ['today-a', 'today-b']]);
    act(() => {
      vi.advanceTimersByTime(2 * 60 * 1000);
    });
    expect(headers()[0]).toEqual(['Yesterday', ['today-a', 'today-b']]);
    act(() => {
      vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    });
    expect(headers()[0]).toEqual(['Previous 7 Days', ['today-a', 'today-b', 'yesterday', 'week']]);
  });
});
