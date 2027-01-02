// @vitest-environment jsdom
import type { ComponentProps } from 'react';
import { act } from './lazyPanel.testHelper';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import type { ChatSession, ChatSessionMode, ChatSessionStatusEvent, ChatSessionSummary } from '@shared/chat';
import { SESSION_PAGE_SIZE } from '@shared/sessionPage';
import { EMPTY_SIDEBAR_SECTIONS } from '@shared/sidebarSections';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { desktopTheme } from '../theme';
import './chatShellMocks.testHelper';
import { ChatShell } from './ChatShell';
import type { CustomizeScreen } from './CustomizePanel';
import { setLaunchPlace } from './rail/launchPlace';
import { TOWN_ARTIFACTS_REFRESH_MS } from './town/useTownArtifacts';
import { chatBackedHostBridge } from '../__fixtures__/chatBackedHostBridge';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Screens and panels this test never opens, each with its own IPC to stub otherwise.
vi.mock('./CustomizePanel', () => ({
  CustomizeScreen: ({ initialTab, onClose, onConnected }: ComponentProps<typeof CustomizeScreen>) => (
    <>
      <button data-testid="test-customize" data-tab={initialTab} onClick={onClose} />
      {onConnected && <button data-testid="test-connected" onClick={onConnected} />}
    </>
  ),
  useCustomizeAttention: () => undefined,
}));
vi.mock('../models/ModelsScreen', () => ({ ModelsScreen: () => <div data-testid="models-screen-stub" /> }));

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

const summary = (id: string, title: string, mode: ChatSessionMode, minute: number): ChatSessionSummary =>
  ({
    id,
    title,
    mode,
    messageCount: 1,
    createdAt: `2026-10-01T00:${String(minute).padStart(2, '0')}:00.000Z`,
    updatedAt: `2026-10-01T00:${String(minute).padStart(2, '0')}:00.000Z`,
  }) as ChatSessionSummary;

// Newest first, the order main lists them in. The Studio session is the newest of all, so a list
// that failed to filter it out would show it first.
const SESSIONS = [
  summary('s1', 'Poster studio', 'studio', 55),
  summary('c1', 'Alpha chat', 'chat', 50),
  summary('k1', 'Kappa code', 'code', 40),
  summary('c2', 'Beta chat', 'chat', 30),
  summary('k2', 'Lambda code', 'code', 20),
];

/** What listSessions returns; a test without a Studio session drops it. */
let listed: ChatSessionSummary[] = SESSIONS;
let openNotice: ((event: { sessionId: string; rootId: string }) => void) | null = null;
let statusSnapshot: ChatSessionStatusEvent[] = [];
let pushStatus: ((event: ChatSessionStatusEvent) => void) | null = null;
let viewedSessions: string[] = [];
let createSession: Mock<(request?: { mode?: string }) => Promise<{ session: ChatSessionSummary }>>;

/**
 * Everything ChatShell reaches over IPC that this test does not care about: subscriptions hand
 * back an unsubscribe, and every call resolves to an empty list, which the snapshot readers
 * fold in as "nothing yet" and the rest ignore.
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

beforeEach(() => {
  window.localStorage.clear();
  setLaunchPlace('last');
  listed = SESSIONS;
  openNotice = null;
  statusSnapshot = [];
  pushStatus = null;
  viewedSessions = [];
  createSession = vi.fn(async (request?: { mode?: string }) => ({
    session: summary('s-new', 'New chat', request?.mode === 'studio' ? 'studio' : 'chat', 59),
  }));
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
        listSessions: async () => listed,
        createSession: (request?: { mode?: string }) => createSession(request),
        getSession: async (id: string, viewed?: boolean) => {
          if (viewed) {
            viewedSessions.push(id);
            if (statusSnapshot.some(event => event.sessionId === id && event.unreadReply)) {
              pushStatus?.({ sessionId: id, status: 'done' });
            }
          }
          return { ...listed.find(entry => entry.id === id), messages: [] } as ChatSession;
        },
        getQueuedMessages: async () => [],
        getSessionStatuses: async () => statusSnapshot,
        onSessionStatus: (listener: typeof pushStatus) => {
          pushStatus = listener;
          return () => undefined;
        },
        listModels: async () => ({ models: [] }),
      }),
      attention: quietBridge({
        onOpen: (listener: typeof openNotice) => {
          openNotice = listener;
          return () => undefined;
        },
      }),
      sidebar: quietBridge({ getSections: async () => EMPTY_SIDEBAR_SECTIONS }),
      auth: quietBridge({ getState: async () => null }),
      productions: quietBridge({ list: async () => ({ ok: true, value: { items: [], nextSkip: null } }) }),
      // No Studio bridge: the place frame must still draw, with the pane saying it is not connected.
      studio: undefined,
      getAppInfo: () => new Promise(() => {}),
    },
    {
      get(target, name: string | symbol) {
        if (typeof name !== 'string') return undefined;
        return name in target ? target[name as keyof typeof target] : quietBridge({});
      },
    }
  );
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllGlobals();
});

const find = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const el = (testId: string) => {
  const found = find(testId);
  if (!found) throw new Error(`no ${testId}`);
  return found;
};
const rowTitles = () =>
  [...document.querySelectorAll<HTMLElement>('[data-testid="chat-session-item"]')].map(
    row => SESSIONS.find(session => row.textContent?.includes(session.title))?.title
  );
const openTitle = () => find('chat-session-title')?.textContent;
const press = (init: KeyboardEventInit) =>
  act(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
  });

async function mount(
  launch?: ComponentProps<typeof ChatShell>['launch'],
  auth?: ComponentProps<typeof ChatShell>['auth']
) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await render(launch, auth);
}

async function render(
  launch?: ComponentProps<typeof ChatShell>['launch'],
  auth?: ComponentProps<typeof ChatShell>['auth']
) {
  await act(async () => {
    root?.render(
      <CssVarsProvider theme={desktopTheme}>
        <ChatShell
          launch={launch}
          auth={auth}
          account={({ onOpenCustomize }) => <button data-testid="test-open-customize" onClick={onOpenCustomize} />}
        />
      </CssVarsProvider>
    );
  });
}

async function unmount() {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
}

describe('places on the rail', () => {
  it('opens the place another route asked for, over the launch-place preference', async () => {
    setLaunchPlace('chat');
    await mount({ place: 'artifacts' });
    expect(el('place-rail-artifacts-btn').getAttribute('aria-current')).toBe('page');
    expect(el('place-rail-chat-btn').getAttribute('aria-current')).toBeNull();
  });

  it('opens the screen another route asked for instead of the conversation', async () => {
    await mount({ screen: 'models' });
    expect(find('models-screen-stub')).not.toBeNull();
    await unmount();
    await mount();
    expect(find('models-screen-stub')).toBeNull();
  });

  it("lists only the place's sessions, and names the place in the sidebar header", async () => {
    await mount();
    expect(el('place-rail-chat-btn').getAttribute('aria-current')).toBe('page');
    expect(el('sidebar-place-title').textContent).toBe('Chat');
    expect(rowTitles()).toEqual(['Alpha chat', 'Beta chat']);
    expect(find('mode-switcher')).toBeNull();

    await act(async () => el('place-rail-code-btn').click());
    expect(el('sidebar-place-title').textContent).toBe('Code');
    expect(rowTitles()).toEqual(['Kappa code', 'Lambda code']);
    expect(openTitle()).toBe('Kappa code');
  });

  it('switches places with the primary modifier and digits (Ctrl off macOS)', async () => {
    await mount();
    await press({ key: '2', code: 'Digit2', ctrlKey: true });
    expect(el('place-rail-code-btn').getAttribute('aria-current')).toBe('page');
    await press({ key: '3', code: 'Digit3', ctrlKey: true });
    expect(find('studio-place')).not.toBeNull();
    await press({ key: '1', code: 'Digit1', ctrlKey: true });
    expect(el('place-rail-chat-btn').getAttribute('aria-current')).toBe('page');
  });

  it('opens the nth session on the session chord (Alt off macOS) without changing place', async () => {
    await mount();
    await press({ key: '2', code: 'Digit2', altKey: true });
    expect(openTitle()).toBe('Beta chat');
    expect(el('place-rail-chat-btn').getAttribute('aria-current')).toBe('page');
  });

  it('returns to the session last open in each place', async () => {
    await mount();
    await act(async () => el('place-rail-code-btn').click());
    const lambda = [...document.querySelectorAll<HTMLElement>('[data-testid="chat-session-item"]')].find(row =>
      row.textContent?.includes('Lambda code')
    );
    await act(async () => lambda?.click());
    expect(openTitle()).toBe('Lambda code');

    await act(async () => el('place-rail-chat-btn').click());
    expect(openTitle()).toBe('Alpha chat');
    await act(async () => el('place-rail-code-btn').click());
    expect(openTitle()).toBe('Lambda code');
  });

  it('restores the last place after a restart', async () => {
    await mount();
    await act(async () => el('place-rail-studio-btn').click());
    await act(async () => el('studio-area-productions').click());
    expect(JSON.parse(window.localStorage.getItem('b4m.chat.places') ?? '{}')).toMatchObject({
      place: 'studio',
      studio: 'productions',
    });
    await unmount();

    await mount();
    expect(el('place-rail-studio-btn').getAttribute('aria-current')).toBe('page');
    expect(find('studio-productions-empty')).not.toBeNull();
  });

  it('draws Studio as a place like web Studio: no sidebar, the medium rail in the pane, Create in its own Studio session', async () => {
    await mount();
    await act(async () => el('place-rail-studio-btn').click());
    expect(find('sidebar')).toBeNull();
    expect(find('sidebar-place-title')).toBeNull();
    expect(find('studio-medium-rail')).not.toBeNull();
    expect(el('studio-area-create').getAttribute('aria-selected')).toBe('true');
    expect(find('studio-create')).not.toBeNull();
    // Create no longer borrows the Chat conversation, so it no longer names one.
    expect(find('studio-create-session')).toBeNull();
    expect(find('chat-composer-region')).toBeNull();
    expect(createSession).not.toHaveBeenCalled();
    expect(JSON.parse(window.localStorage.getItem('b4m.chat.places') ?? '{}')).toMatchObject({ studioSession: 's1' });

    // The conversation was left open underneath, so Chat comes back to it.
    await act(async () => el('place-rail-chat-btn').click());
    expect(openTitle()).toBe('Alpha chat');
  });

  it('opens a Studio session from a notification as Studio Create, not as a conversation', async () => {
    listed = [...SESSIONS, summary('s2', 'Older poster', 'studio', 10)];
    await mount();
    expect(openTitle()).toBe('Alpha chat');
    await act(async () => openNotice?.({ sessionId: 's2', rootId: 's2' }));
    expect(el('place-rail-studio-btn').getAttribute('aria-current')).toBe('page');
    expect(find('studio-create')).not.toBeNull();
    // Create is bound to the opened session, not the newest one.
    expect(JSON.parse(window.localStorage.getItem('b4m.chat.places') ?? '{}')).toMatchObject({ studioSession: 's2' });

    await act(async () => el('place-rail-chat-btn').click());
    expect(openTitle()).toBe('Alpha chat');
  });

  it('starts a Studio session the first time Studio opens, once, and keeps it out of the lists', async () => {
    listed = SESSIONS.filter(session => session.mode !== 'studio');
    await mount();
    expect(createSession).not.toHaveBeenCalled();

    await act(async () => el('place-rail-studio-btn').click());
    expect(createSession).toHaveBeenCalledExactlyOnceWith({ mode: 'studio' });
    expect(find('studio-create')).not.toBeNull();

    // Leaving and coming back reuses it rather than starting another.
    await act(async () => el('place-rail-chat-btn').click());
    expect(rowTitles()).toEqual(['Alpha chat', 'Beta chat']);
    expect(openTitle()).toBe('Alpha chat');
    await act(async () => el('place-rail-studio-btn').click());
    expect(createSession).toHaveBeenCalledTimes(1);
  });

  it('says so when a Studio session cannot start, and tries once per visit', async () => {
    listed = SESSIONS.filter(session => session.mode !== 'studio');
    createSession.mockRejectedValue(new Error('cannot start a conversation while no account is signed in'));
    await mount();
    await act(async () => el('place-rail-studio-btn').click());
    expect(el('studio-create-empty').textContent).toContain('Check that you are signed in');
    expect(createSession).toHaveBeenCalledTimes(1);

    await act(async () => el('place-rail-chat-btn').click());
    await act(async () => el('place-rail-studio-btn').click());
    expect(createSession).toHaveBeenCalledTimes(2);
  });

  it('collapses the sidebar on Mod+B and keeps the rail', async () => {
    await mount();
    await press({ key: 'b', code: 'KeyB', ctrlKey: true });
    expect(find('sidebar')).toBeNull();
    expect(find('place-rail')).not.toBeNull();
    // The digit chord only switches place; the sidebar stays as it was.
    await press({ key: '2', code: 'Digit2', ctrlKey: true });
    expect(find('sidebar')).toBeNull();
    await press({ key: 'b', code: 'KeyB', metaKey: true });
    expect(find('sidebar')).not.toBeNull();
  });

  it('reopens a collapsed sidebar from any rail icon, and hides it from the active one', async () => {
    await mount();
    await act(async () => el('place-rail-chat-btn').click());
    expect(find('sidebar')).toBeNull();
    expect(el('place-rail-chat-btn').getAttribute('aria-current')).toBe('page');

    await act(async () => el('place-rail-chat-btn').click());
    expect(find('sidebar')).not.toBeNull();

    await press({ key: 'b', code: 'KeyB', ctrlKey: true });
    await act(async () => el('place-rail-code-btn').click());
    expect(el('sidebar-place-title').textContent).toBe('Code');
    expect(el('place-rail-code-btn').getAttribute('aria-current')).toBe('page');
  });

  it('badges Agents with what needs the user, and opens a board entry in its own place', async () => {
    statusSnapshot = [{ sessionId: 'k2', status: 'needs-action' }];
    await mount();
    expect(el('place-rail-agents-badge').textContent).toBe('1');
    expect(el('place-rail-agents-btn').getAttribute('aria-label')).toBe('Agents, 1 needs you');

    await press({ key: '5', code: 'Digit5', ctrlKey: true });
    expect(el('place-rail-agents-btn').getAttribute('aria-current')).toBe('page');
    // The board is the place: no session list beside it.
    expect(find('chat-session-item')).toBeNull();
    expect(el('agents-place-group-waiting').textContent).toContain('Lambda code');

    await act(async () => el('agents-place-entry-k2').click());
    expect(el('place-rail-code-btn').getAttribute('aria-current')).toBe('page');
    expect(openTitle()).toBe('Lambda code');
  });

  it('moves the badge and the board with pushed status events, down to the empty state', async () => {
    await mount();
    await act(async () => el('place-rail-agents-btn').click());
    expect(find('agents-place-empty')).not.toBeNull();
    expect(find('place-rail-agents-badge')).toBeNull();

    await act(async () => pushStatus?.({ sessionId: 'c2', status: 'needs-action', unreadReply: true }));
    expect(el('place-rail-agents-badge').textContent).toBe('1');
    expect(el('agents-place-group-finished').textContent).toContain('Beta chat');

    await act(async () => pushStatus?.({ sessionId: 'c2', status: 'done' }));
    expect(find('place-rail-agents-badge')).toBeNull();
    expect(find('agents-place-empty')).not.toBeNull();
  });

  it.each(['chat', 'code'] as const)('keeps a web chat under its project when Agents opens from %s', async from => {
    const importOrigin = { kind: 'b4m-web' as const, sourceId: 'nb1', importedAt: 'x', sourceUpdatedAt: 'x' };
    listed = SESSIONS.map(session => (session.id === 'c2' ? { ...session, importOrigin } : session));
    statusSnapshot = [{ sessionId: 'c2', status: 'processing' }];
    Object.assign(window.b4m, {
      claudeImport: quietBridge({
        getState: async () => ({
          signedIn: true,
          hints: { dismissed: [], codeSessions: null, webNotebooks: null },
          code: { settings: { enabled: false } },
          web: { settings: { enabled: true } },
        }),
      }),
      webProjects: quietBridge({
        getState: async () => ({
          status: 'ready',
          projects: [{ id: 'p1', name: 'Launch plan', sessionIds: ['nb1'] }],
        }),
      }),
    });
    await mount({ place: from });
    expect(el(`place-rail-${from}-btn`).getAttribute('aria-current')).toBe('page');

    await act(async () => el('place-rail-agents-btn').click());
    expect(el('agents-place-group-running').textContent).toContain('Beta chat');
    expect(el('agents-place-project').textContent).toContain('Launch plan');
  });

  it('marks only Finished sessions as read and stays on the Agents board', async () => {
    listed = SESSIONS.map(session => (session.id === 'k1' ? { ...session, lastOutcome: 'failed' } : session));
    statusSnapshot = [
      { sessionId: 's1', status: 'needs-action', unreadReply: true },
      { sessionId: 'c2', status: 'needs-action', unreadReply: true },
      { sessionId: 'k1', status: 'needs-action', unreadReply: true },
      { sessionId: 'k2', status: 'needs-action' },
    ];
    await mount();
    await act(async () => el('place-rail-agents-btn').click());
    viewedSessions = [];
    const focused = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    try {
      const button = el('agents-place-mark-finished-read-btn');
      expect(el('agents-place-group-finished').contains(button)).toBe(true);
      await act(async () => button.click());
    } finally {
      focused.mockRestore();
      visible.mockRestore();
    }

    expect(viewedSessions).toEqual(['s1', 'c2']);
    expect(find('agents-place-group-finished')).toBeNull();
    expect(el('agents-place-group-failed').textContent).toContain('Kappa code');
    expect(el('agents-place-group-waiting').textContent).toContain('Lambda code');
    expect(el('place-rail-agents-badge').textContent).toBe('2');
  });

  it('stays on Agents after a restart rather than jumping to the restored session', async () => {
    await mount();
    await act(async () => el('place-rail-agents-btn').click());
    await unmount();

    await mount();
    expect(el('place-rail-agents-btn').getAttribute('aria-current')).toBe('page');
    expect(find('agents-place')).not.toBeNull();
  });

  it('never hides the sidebar from the Agents icon, which has none', async () => {
    await mount();
    await act(async () => el('place-rail-agents-btn').click());
    await act(async () => el('place-rail-agents-btn').click());
    await act(async () => el('place-rail-chat-btn').click());
    expect(find('chat-session-item')).not.toBeNull();
  });
});

describe('the Files place', () => {
  function dropFile(target: HTMLElement, types = ['dragenter', 'drop']) {
    const dataTransfer = { types: ['Files'], files: [new File(['hi'], 'notes.txt', { type: 'text/plain' })] };
    for (const type of types) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
      target.dispatchEvent(event);
    }
  }

  it('labels the slot Files, opens All files, and uploads a drop instead of attaching it', async () => {
    const upload = vi.fn(async () => ({ ok: true, uploads: [] }));
    Object.assign(window.b4m, {
      accountFiles: quietBridge({ list: async () => ({ ok: true, files: [], nextCursor: null }), upload }),
      files: quietBridge({ pathFor: () => '/tmp/notes.txt' }),
    });
    await mount({ place: 'library' });
    expect(el('place-rail-library-btn').getAttribute('aria-label')).toBe('Files');
    expect(el('library-filter-files-btn').parentElement?.getAttribute('aria-current')).toBe('true');
    await act(async () => dropFile(el('files-place')));
    expect(upload).toHaveBeenCalledExactlyOnceWith([{ source: 'path', path: '/tmp/notes.txt' }]);
  });

  it('does nothing with a drop in Generated media', async () => {
    const upload = vi.fn(async () => ({ ok: true, uploads: [] }));
    Object.assign(window.b4m, {
      accountFiles: quietBridge({ upload }),
      files: quietBridge({ pathFor: () => '/tmp/a' }),
      library: quietBridge({ page: async () => ({ items: [], nextCursor: null }) }),
    });
    await mount({ place: 'library' });
    act(() => el('library-filter-image-btn').click());
    // A drop always clears the overlay, so only a drag that has not dropped yet shows whether drops are on.
    await act(async () => dropFile(el('chat-shell-navigation'), ['dragenter']));
    expect(find('chat-drop-overlay')).toBeNull();
    await act(async () => dropFile(el('chat-shell-navigation'), ['drop']));
    expect(upload).not.toHaveBeenCalled();
  });
});

describe('the Town place', () => {
  const auth = {
    status: 'signed-in',
    busy: 'idle',
    environment: { preset: 'custom', url: 'https://app.example.test', label: 'Fixture' },
    user: { id: 'u1', username: 'sam' },
    storage: 'available',
    hostedAvailable: false,
  } satisfies NonNullable<ComponentProps<typeof ChatShell>['auth']>;

  function offer(availability: () => Promise<'available' | 'unavailable' | 'unreachable'>) {
    Object.assign(window.b4m, {
      town: quietBridge({
        availability,
        prepare: async () => ({ ok: true, page: { origin: 'b4m-town://account.app', viewId: 'view' } }),
      }),
    });
    Object.assign(window.b4m.chat, { listArtifacts: async () => ({ artifacts: [], total: 0, hasMore: false }) });
  }

  it('is on the rail only where it is offered', async () => {
    offer(async () => 'unavailable');
    await mount({ place: 'town' }, auth);
    expect(find('place-rail-town-btn')).toBeNull();
    expect(el('place-rail-chat-btn').getAttribute('aria-current')).toBe('page');
    await unmount();
    offer(async () => 'available');
    await mount(undefined, auth);
    expect(find('place-rail-town-btn')).not.toBeNull();
  });

  it('rechecks Town when the connection returns', async () => {
    const availability = vi
      .fn<() => Promise<'available' | 'unreachable'>>()
      .mockResolvedValueOnce('unreachable')
      .mockResolvedValue('available');
    offer(availability);
    await mount(undefined, auth);
    expect(find('place-rail-town-btn')).toBeNull();
    await act(async () => {
      window.dispatchEvent(new Event('online'));
    });
    expect(availability).toHaveBeenCalledTimes(2);
    expect(find('place-rail-town-btn')).not.toBeNull();
  });

  it('skips Town before a user is signed in', async () => {
    const availability = vi.fn(async () => 'available' as const);
    offer(availability);
    await mount();
    expect(availability).not.toHaveBeenCalled();
    expect(find('place-rail-town-btn')).toBeNull();
  });

  it('opens without a sidebar, and stays loaded out of sight while another place is shown', async () => {
    offer(async () => 'available');
    await mount(undefined, auth);
    await press({ key: '8', code: 'Digit8', ctrlKey: true });
    const frame = el('town-frame');
    expect(find('sidebar-place-title')).toBeNull();
    await act(async () => el('place-rail-code-btn').click());
    expect(find('town-frame')).toBe(frame);
    expect(getComputedStyle(el('town-place').parentElement!).display).toBe('none');
    expect(openTitle()).toBe('Kappa code');
  });

  describe('opening what the page shows', () => {
    const say = (message: object) =>
      act(async () => {
        const { contentWindow } = el('town-frame') as HTMLIFrameElement;
        window.dispatchEvent(
          new MessageEvent('message', {
            data: { town: 1, ...message },
            origin: 'b4m-town://account.app',
            source: contentWindow,
          })
        );
      });
    const start = async (place: 'town' | 'chat', town: 'available' | 'unavailable' = 'available') => {
      offer(async () => town);
      Object.assign(window.b4m.chat, {
        listArtifacts: async () => ({
          artifacts: [
            { id: 'a1', title: 'Launch page', type: 'html', origin: 'web', createdAt: '2026-10-01T00:00:00.000Z' },
          ],
          total: 1,
          hasMore: false,
        }),
        listArtifactVersions: async () => ({ versions: [] }),
      });
      await mount({ place }, auth);
    };
    beforeEach(() =>
      Object.defineProperty(navigator, 'userActivation', { configurable: true, value: { isActive: true } })
    );
    afterEach(() => void Reflect.deleteProperty(navigator, 'userActivation'));
    const openPage = async () => {
      await start('town');
      await say({ kind: 'ready' });
      // The lists go out on a timer, and only what the page was sent may be opened.
      await act(async () => new Promise(resolve => setTimeout(resolve, 0)));
    };

    it('lands on a chat in Chat and on a coding session in Code', async () => {
      await openPage();
      await say({ kind: 'open-session', sessionId: 'c2' });
      expect(el('place-rail-chat-btn').getAttribute('aria-current')).toBe('page');
      expect(openTitle()).toBe('Beta chat');
      await act(async () => el('place-rail-town-btn').click());
      await say({ kind: 'open-session', sessionId: 'k2' });
      expect(el('place-rail-code-btn').getAttribute('aria-current')).toBe('page');
      expect(openTitle()).toBe('Lambda code');
    });

    it('lands on an artifact in Artifacts, open in its pane, and only that once', async () => {
      await openPage();
      await say({ kind: 'open-artifact', artifactId: 'a1' });
      expect(el('place-rail-artifacts-btn').getAttribute('aria-current')).toBe('page');
      expect(el('artifacts-place-detail-title').textContent).toBe('Launch page');
      await act(async () => el('place-rail-chat-btn').click());
      await act(async () => el('place-rail-artifacts-btn').click());
      expect(find('artifacts-place-detail')).toBeNull();
    });

    it('opens Customize on Connectors, and closing it goes back to the page', async () => {
      const shown = () => getComputedStyle(el('town-place').parentElement!).display !== 'none';
      await openPage();
      await say({ kind: 'open-connectors' });
      expect(el('test-customize').dataset.tab).toBe('connectors');
      expect(shown()).toBe(false);
      await act(async () => el('test-customize').click());
      expect(shown()).toBe(true);
    });

    describe('and connecting there', () => {
      const click = (testId: string) => act(async () => el(testId).click());
      const customize = () => click('test-open-customize');

      it('comes back to the page with the keyboard, for that visit only', async () => {
        await openPage();
        await say({ kind: 'open-connectors' });
        await click('test-connected');
        expect(find('test-customize')).toBeNull();
        expect(el('place-rail-town-btn').getAttribute('aria-current')).toBe('page');
        expect(document.activeElement).toBe(el('town-frame'));
        await customize();
        expect(find('test-customize')).not.toBeNull();
        expect(find('test-connected')).toBeNull();
      });

      it('stays in a Customize the user opened, also over the one the page opened', async () => {
        await openPage();
        await customize();
        expect(find('test-connected')).toBeNull();
        await click('test-customize');
        await say({ kind: 'open-connectors' });
        expect(find('test-connected')).not.toBeNull();
        await customize();
        expect(find('test-connected')).toBeNull();
      });

      it('stays when the Town is no longer there', async () => {
        await openPage();
        await say({ kind: 'open-connectors' });
        await render({ place: 'town' }, { ...auth, busy: 'signing-out' });
        expect(find('test-customize')).not.toBeNull();
        expect(find('test-connected')).toBeNull();
      });
    });

    describe('and showing in it what is open here', () => {
      const click = (testId: string) => act(async () => el(testId).click());
      const place = () => el('place-rail-town-btn').getAttribute('aria-current');
      /** What the page is asked to show, once it says it is ready. */
      const asked = async () => {
        const post = vi.fn();
        (el('town-frame') as HTMLIFrameElement).contentWindow!.postMessage = post as typeof window.postMessage;
        await say({ kind: 'ready' });
        await act(async () => new Promise(resolve => setTimeout(resolve, 0)));
        const messages = post.mock.calls.map(([message]) => message as { kind: string; id: string; target: object });
        return messages.filter(message => message.kind === 'focus');
      };

      it('goes from the open chat, and says so quietly when it has no place there', async () => {
        await start('chat');
        await click('chat-header-menu-btn');
        await click('chat-header-show-in-town-btn');
        expect(place()).toBe('page');
        const [focus, ...more] = await asked();
        expect(more).toEqual([]);
        expect(focus.target).toEqual({ type: 'chat', id: 'c1' });
        expect(find('town-missing-notice')).toBeNull();
        await say({ kind: 'focused', id: focus.id, found: false });
        expect(el('town-missing-notice').textContent).toBe('Not in the Town yet');
        await click('place-rail-chat-btn');
        expect(find('town-missing-notice')).toBeNull();
        await click('place-rail-town-btn');
        expect(await asked()).toEqual([]);
      });

      it('goes from a row of the session list', async () => {
        await start('chat');
        await click('place-rail-code-btn');
        await act(async () =>
          document.querySelectorAll<HTMLElement>('[data-testid="chat-session-menu-btn"]')[1].click()
        );
        await click('chat-session-show-in-town-btn');
        expect(place()).toBe('page');
        const [focus] = await asked();
        expect(focus.target).toEqual({ type: 'session', id: 'k2' });
        await say({ kind: 'focused', id: focus.id, found: true });
        expect(find('town-missing-notice')).toBeNull();
      });

      it('goes from a search result no loaded page holds, and opens it from there', async () => {
        const newer = Array.from({ length: SESSION_PAGE_SIZE }, (_, index) =>
          summary(`n${index}`, `Newer ${index}`, 'chat', 10)
        );
        listed = [...SESSIONS, ...newer, summary('far', 'Distant chat', 'chat', 1)];
        await start('chat');
        const input = document.querySelector<HTMLInputElement>('[data-testid="chat-search-input"]')!;
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Distant');
          input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await vi.waitFor(async () => {
          await act(async () => new Promise(resolve => setTimeout(resolve, 20)));
          expect(find('chat-session-item')?.textContent).toContain('Distant chat');
        });
        await click('chat-session-menu-btn');
        await click('chat-session-show-in-town-btn');
        expect((await asked()).map(focus => focus.target)).toEqual([{ type: 'chat', id: 'far' }]);
        await say({ kind: 'open-session', sessionId: 'far' });
        expect(el('place-rail-chat-btn').getAttribute('aria-current')).toBe('page');
        expect(openTitle()).toBe('Distant chat');
      });

      it('goes from the open chat when the page has room for newer ones only', async () => {
        const newer = Array.from({ length: SESSION_PAGE_SIZE - 1 }, (_, index) =>
          summary(`n${index}`, `Newer ${index}`, 'chat', 10)
        );
        listed = [...newer, summary('old', 'Oldest chat', 'chat', 1)];
        // Tall enough for the sidebar to draw the whole page, since nothing scrolls it here.
        vi.stubGlobal('innerHeight', 30 * SESSION_PAGE_SIZE);
        await start('chat');
        const rows = [...document.querySelectorAll<HTMLElement>('[data-testid="chat-session-item"]')];
        await act(async () => rows.find(row => row.textContent?.includes('Oldest chat'))!.click());
        await click('chat-header-menu-btn');
        await click('chat-header-show-in-town-btn');
        expect((await asked()).map(focus => focus.target)).toEqual([{ type: 'chat', id: 'old' }]);
      });

      it('goes from an artifact card', async () => {
        await start('chat');
        await click('place-rail-artifacts-btn');
        await click('artifacts-place-card-menu-btn');
        await click('artifacts-place-menu-show-in-town');
        expect((await asked()).map(focus => focus.target)).toEqual([{ type: 'artifact', id: 'a1' }]);
      });

      it('is not offered for an import the user has not continued', async () => {
        const importOrigin = { kind: 'claude-chat' as const, sourceId: 'x', importedAt: '', sourceUpdatedAt: '' };
        listed = [{ ...summary('c1', 'Alpha chat', 'chat', 50), importOrigin }];
        await start('chat');
        await click('chat-session-menu-btn');
        expect(find('chat-rename-session-btn')).not.toBeNull();
        expect(find('chat-session-show-in-town-btn')).toBeNull();
      });

      it('goes from an open artifact', async () => {
        await openPage();
        await say({ kind: 'open-artifact', artifactId: 'a1' });
        await click('artifacts-place-detail-more-btn');
        await click('artifacts-place-show-in-town-btn');
        expect(place()).toBe('page');
        expect((await asked()).map(focus => focus.target)).toEqual([{ type: 'artifact', id: 'a1' }]);
        // Left before the page answered: coming back later is not asking again.
        await click('place-rail-chat-btn');
        await click('place-rail-town-btn');
        expect(await asked()).toEqual([]);
      });

      it('forgets what it was to show when the user signs out', async () => {
        await start('chat');
        await click('chat-header-menu-btn');
        await click('chat-header-show-in-town-btn');
        expect(find('town-frame')).not.toBeNull();
        const show = (next: ComponentProps<typeof ChatShell>['auth']) =>
          act(async () =>
            root?.render(
              <CssVarsProvider theme={desktopTheme}>
                <ChatShell launch={{ place: 'chat' }} auth={next} />
              </CssVarsProvider>
            )
          );
        await show({ ...auth, status: 'signed-out', user: undefined });
        expect(find('town-frame')).toBeNull();
        await show(auth);
        if (!find('town-frame')) await click('place-rail-town-btn');
        expect(await asked()).toEqual([]);
      });

      it('is not offered where the Town is not', async () => {
        await start('chat', 'unavailable');
        await click('chat-header-menu-btn');
        expect(find('chat-header-copy-session-id-btn')).not.toBeNull();
        expect(find('chat-header-show-in-town-btn')).toBeNull();
        await act(async () =>
          document.querySelectorAll<HTMLElement>('[data-testid="chat-session-menu-btn"]')[0].click()
        );
        expect(find('chat-rename-session-btn')).not.toBeNull();
        expect(find('chat-session-show-in-town-btn')).toBeNull();
        await click('place-rail-artifacts-btn');
        await click('artifacts-place-card-menu-btn');
        expect(find('artifacts-place-menu-rename')).not.toBeNull();
        expect(find('artifacts-place-menu-show-in-town')).toBeNull();
        await act(async () => el('artifacts-place-menu-open').click());
        await click('artifacts-place-detail-more-btn');
        expect(find('artifacts-place-copy-btn')).not.toBeNull();
        expect(find('artifacts-place-show-in-town-btn')).toBeNull();
      });
    });

    it('reads the artifact list only while the Town is on screen', async () => {
      await start('chat');
      const listArtifacts = vi.fn(async () => ({ artifacts: [], total: 0, hasMore: false }));
      Object.assign(window.b4m.chat, { listArtifacts });
      await act(async () => el('place-rail-code-btn').click());
      vi.useFakeTimers();
      try {
        await act(async () => void document.dispatchEvent(new Event('visibilitychange')));
        await act(async () => void vi.advanceTimersByTime(3 * TOWN_ARTIFACTS_REFRESH_MS));
        expect(listArtifacts).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
      await act(async () => el('place-rail-town-btn').click());
      expect(listArtifacts).toHaveBeenCalled();
    });
  });
});
