// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import type { ChatSessionMode, ChatSessionSummary } from '@shared/chat';
import { EMPTY_SIDEBAR_SECTIONS } from '@shared/sidebarSections';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopTheme } from '../theme';
import { chatBackedHostBridge } from '../__fixtures__/chatBackedHostBridge';
import { isMac } from './platform';
import { ROW_WINDOW_STEP, windowRows } from './rowWindow';
import { SessionList } from './SessionList';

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

window.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const LOADED = 300;
const ROW_HEIGHT = 30;

/** Reports the spacer as reached, with the scroller's lower edge `reach` px below the spacer's top. */
class FakeObserver {
  static live = new Map<FakeObserver, Element>();
  constructor(private readonly callback: IntersectionObserverCallback) {}
  observe(target: Element) {
    FakeObserver.live.set(this, target);
  }
  disconnect() {
    FakeObserver.live.delete(this);
  }
  unobserve() {}
  takeRecords() {
    return [];
  }
  static reachSpacer(reach: number) {
    for (const [observer, target] of [...FakeObserver.live]) {
      if (target !== spacer()) continue;
      const entry = {
        isIntersecting: true,
        boundingClientRect: { top: 0, height: hiddenRows() * ROW_HEIGHT },
        rootBounds: { bottom: reach },
      } as IntersectionObserverEntry;
      observer.callback([entry], observer as never);
    }
  }
}

const session = (index: number, extra: Partial<ChatSessionSummary> = {}) =>
  ({
    id: `s${index}`,
    title: `Conversation ${index}`,
    mode: 'chat',
    messageCount: 1,
    createdAt: new Date(Date.UTC(2026, 0, 1) - index * 60_000).toISOString(),
    updatedAt: new Date(Date.UTC(2026, 0, 1) - index * 60_000).toISOString(),
    ...extra,
  }) as ChatSessionSummary;

const chats = Array.from({ length: LOADED }, (_, index) => session(index));
const codeSessions = Array.from({ length: 5 }, (_, index) => session(1000 + index, { mode: 'code' }));

const rows = () => [...document.querySelectorAll<HTMLElement>('[data-testid="chat-session-item"]')];
const spacer = () => document.querySelector<HTMLElement>('[data-testid="sidebar-row-window-spacer"]');
const hiddenRows = () => LOADED - rows().length;

let root: Root;

async function render({ mode = 'chat', activeId = null }: { mode?: ChatSessionMode; activeId?: string | null } = {}) {
  await act(async () => {
    root.render(
      <CssVarsProvider theme={desktopTheme}>
        <SessionList
          sessions={[...chats, ...codeSessions]}
          mode={mode}
          loading={false}
          activeId={activeId}
          statuses={new Map()}
          prSummaries={new Map()}
          collapsed={false}
          onToggleCollapsed={() => {}}
          onSelect={() => {}}
          onCreate={() => {}}
          onCreateInProject={() => {}}
          onCreateInSection={() => {}}
          onDelete={() => {}}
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
        />
      </CssVarsProvider>
    );
  });
}

const click = (row: HTMLElement, init: MouseEventInit = {}) =>
  act(async () => void row.dispatchEvent(new MouseEvent('click', { bubbles: true, ...init })));
const primary = isMac ? { metaKey: true } : { ctrlKey: true };
const selectedCount = () => document.querySelector('[data-testid="sidebar-selection-count"]')?.textContent;

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', FakeObserver);
  (window as unknown as { b4m: unknown }).b4m = {
    host: chatBackedHostBridge(),
    chat: { onSessionSummary: () => () => undefined, onStreamEvent: () => () => undefined },
  };
  const element = document.createElement('div');
  document.body.appendChild(element);
  root = createRoot(element);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  FakeObserver.live.clear();
  vi.unstubAllGlobals();
});

describe('SessionList row window', () => {
  it('mounts about a screenful of a long list and holds the height of the rest', async () => {
    await render();

    expect(rows().length).toBeGreaterThan(0);
    expect(rows().length).toBeLessThanOrEqual(Math.ceil(window.innerHeight / ROW_HEIGHT));
    // jsdom cannot lay out, so the reserved height is read off the emotion rule.
    expect(getComputedStyle(spacer()!).height).toBe(`${(hiddenRows() * ROW_HEIGHT) / 16}rem`);
  });

  it('draws at least a step more when the spacer comes near', async () => {
    await render();
    const before = rows().length;

    await act(async () => FakeObserver.reachSpacer(1));

    expect(rows()).toHaveLength(before + ROW_WINDOW_STEP);
  });

  it('draws straight to where a jump down the list lands', async () => {
    await render();
    const before = rows().length;

    await act(async () => FakeObserver.reachSpacer(200 * ROW_HEIGHT));

    expect(rows()).toHaveLength(before + 200);
  });

  it('draws every row and drops the spacer once the end is reached', async () => {
    await render();

    await act(async () => FakeObserver.reachSpacer(LOADED * ROW_HEIGHT));

    expect(rows()).toHaveLength(LOADED);
    expect(spacer()).toBeNull();
  });

  it('starts from a screenful again after a visit to Code', async () => {
    await render();
    const before = rows().length;
    await act(async () => FakeObserver.reachSpacer(LOADED * ROW_HEIGHT));

    await render({ mode: 'code' });
    expect(rows()).toHaveLength(codeSessions.length);
    await render({ mode: 'chat' });

    expect(rows()).toHaveLength(before);
  });

  it('selects every loaded row on Select all, not only the drawn ones', async () => {
    await render();

    await act(
      async () => void rows()[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, ...primary }))
    );

    expect(selectedCount()).toContain(String(LOADED));
  });

  it('extends a Shift+click range from an open row that was not drawn yet', async () => {
    await render({ activeId: 's200' });
    expect(rows().some(row => row.dataset.sessionId === 's200')).toBe(false);

    await click(rows()[10]!, { shiftKey: true });

    expect(selectedCount()).toContain('191');
  });
});

describe('windowRows', () => {
  it('cuts across groups and never splits a tree', () => {
    const [a, b, c, d] = chats;
    const groups = [
      { label: 'Today', sessions: [a!, b!] },
      { label: 'Yesterday', sessions: [c!, d!] },
    ];
    const rowsOf = (item: ChatSessionSummary) => (item === b ? 3 : 1);

    expect(windowRows(groups, 2, rowsOf)).toEqual({
      groups: [{ label: 'Today', sessions: [a, b] }],
      drawn: 4,
      hidden: 2,
    });
    expect(windowRows(groups, Infinity, rowsOf)).toEqual({ groups, drawn: 6, hidden: 0 });
  });
});
