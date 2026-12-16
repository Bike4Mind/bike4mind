// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { webSyncSettings, type ClaudeImportState, type SyncHintId, type WebSyncChoice } from '@shared/claudeImport';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SidebarSyncHints, showWebOnNotice } from './SyncHints';
import { LIVE_COUNT_INTERVAL_MS, webSyncLine } from './WebSyncStatus';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia ??= ((media: string) => ({
  matches: false,
  media,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false,
})) as typeof window.matchMedia;

const counts = { found: 0, imported: 0, skipped: 0, failed: 0 };

function stateWith({
  signedIn = true,
  code = false,
  web = false,
  choice = (web ? 'on' : 'off') as WebSyncChoice,
  codeSessions = 12 as number | null,
  webNotebooks = 30 as number | null,
  dismissed = [] as SyncHintId[],
} = {}): ClaudeImportState {
  return {
    signedIn,
    hints: { dismissed, codeSessions, webNotebooks },
    code: {
      settings: { enabled: code, sourceFolder: null, projects: 'all', includeSubagents: false },
      sourceFolder: '/home/.claude/projects',
      running: false,
      lastSyncAt: null,
      lastSyncMs: null,
      counts,
      forked: 0,
      projects: [],
    },
    chat: { watchFolder: null, running: false, lastImport: null },
    web: { settings: webSyncSettings(choice), running: false, lastSyncAt: null, lastSyncMs: null, counts, forked: 0 },
  };
}

let current: ClaudeImportState;
let pushState: (state: ClaudeImportState) => void = () => undefined;
const dismissHint = vi.fn(async (id: SyncHintId) => {
  current = { ...current, hints: { ...current.hints, dismissed: [...current.hints.dismissed, id] } };
  return current;
});
const setCodeSettings = vi.fn(async (patch: { enabled?: boolean }) => {
  current = { ...current, code: { ...current.code, settings: { ...current.code.settings, ...patch } } };
  return current;
});
const setWebSettings = vi.fn(async (patch: { enabled?: boolean }) => {
  current = { ...current, web: { ...current.web, settings: webSyncSettings(patch.enabled ? 'on' : 'off') } };
  return current;
});
const syncWeb = vi.fn(async () => {
  current = { ...current, web: { ...current.web, lastSyncAt: new Date().toISOString() } };
  return current;
});
const openExternal = vi.fn(async () => undefined);
const onOpenSettings = vi.fn();
let root: Root;
let host: HTMLElement;

const theme = extendTheme({});

async function mount(state: ClaudeImportState, empty: boolean, showWebSync = false) {
  current = state;
  Object.assign(window, {
    b4m: {
      shell: { openExternal },
      claudeImport: {
        getState: async () => current,
        onStateChanged: (listener: (state: ClaudeImportState) => void) => {
          pushState = listener;
          return () => undefined;
        },
        dismissHint,
        setCodeSettings,
        setWebSettings,
        syncWeb,
      },
    },
  });
  await act(async () =>
    root.render(
      <CssVarsProvider theme={theme}>
        <SidebarSyncHints
          empty={empty}
          fallback={<span data-testid="chat-sessions-empty">No conversations yet.</span>}
          showWebSync={showWebSync}
          onOpenSettings={onOpenSettings}
        />
      </CssVarsProvider>
    )
  );
}

const query = (testId: string) => host.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const click = (testId: string) => act(async () => query(testId)?.click());

beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe('empty sidebar card', () => {
  it('replaces the empty line and opens Settings at each source', async () => {
    await mount(stateWith(), true);
    expect(query('sidebar-empty-sync-card')).not.toBeNull();
    expect(query('chat-sessions-empty')).toBeNull();
    expect(query('sync-hint-claude-code')).toBeNull();
    expect(query('sync-hint-web')).toBeNull();

    await click('sidebar-empty-sync-code-btn');
    await click('sidebar-empty-sync-chat-btn');
    await click('sidebar-empty-sync-web-settings-link');
    expect(onOpenSettings.mock.calls).toEqual([['claude-code'], ['claude-chat'], ['b4m-web']]);
    expect(setWebSettings).not.toHaveBeenCalled();

    await click('sidebar-empty-sync-export-help-link');
    expect(openExternal).toHaveBeenCalledWith(expect.stringContaining('export'));
  });

  it('turns web sync on from the card, which then hands the sidebar to the status line', async () => {
    await mount(stateWith(), true, true);
    await click('sidebar-empty-sync-web-btn');
    expect(setWebSettings).toHaveBeenCalledExactlyOnceWith({ enabled: true });
    expect(onOpenSettings).not.toHaveBeenCalled();
    expect(query('sidebar-empty-sync-web-btn')).toBeNull();
    expect(query('sidebar-web-sync-status')?.dataset.kind).not.toBe('off');
  });

  it('offers only what there is to bring in', async () => {
    await mount(stateWith({ codeSessions: 0, webNotebooks: 0 }), true);
    expect(query('sidebar-empty-sync-chat-btn')).not.toBeNull();
    expect(query('sidebar-empty-sync-code-btn')).toBeNull();
    expect(query('sidebar-empty-sync-web-btn')).toBeNull();
  });

  it('leaves out a source whose sync is already on', async () => {
    await mount(stateWith({ code: true, web: true }), true);
    expect(query('sidebar-empty-sync-code-btn')).toBeNull();
    expect(query('sidebar-empty-sync-web-btn')).toBeNull();
  });

  it('is gone for good once closed without revealing another prompt', async () => {
    await mount(stateWith(), true);
    await click('sidebar-empty-sync-card-close-btn');
    expect(dismissHint).toHaveBeenCalledWith('sidebar-empty');
    expect(query('sidebar-empty-sync-card')).toBeNull();
    expect(query('chat-sessions-empty')).not.toBeNull();
    expect(query('sync-hint-claude-code')).toBeNull();
    expect(query('sync-hint-web')).toBeNull();
  });

  it('is not shown while signed out', async () => {
    await mount(stateWith({ signedIn: false }), true);
    expect(query('sidebar-empty-sync-card')).toBeNull();
    expect(query('chat-sessions-empty')).not.toBeNull();
  });
});

describe('single sidebar prompt', () => {
  it.each([
    ['both sources', {}],
    ['Claude Code only', { webNotebooks: 0 }],
    ['web only', { codeSessions: 0 }],
  ])('does not prompt in a populated sidebar with %s', async (_label, options) => {
    await mount(stateWith(options), false);
    expect(query('sidebar-empty-sync-card')).toBeNull();
    expect(query('sync-hint-claude-code')).toBeNull();
    expect(query('sync-hint-web')).toBeNull();
    expect(setCodeSettings).not.toHaveBeenCalled();
    expect(setWebSettings).not.toHaveBeenCalled();
  });

  it('does not replace a previously dismissed card with source prompts', async () => {
    await mount(stateWith({ dismissed: ['sidebar-empty'] }), true);
    expect(query('sidebar-empty-sync-card')).toBeNull();
    expect(query('sync-hint-claude-code')).toBeNull();
    expect(query('sync-hint-web')).toBeNull();
    expect(query('chat-sessions-empty')).not.toBeNull();
  });
});

describe('hint card accessibility', () => {
  it('labels the card as a region by its heading', async () => {
    await mount(stateWith(), true);
    const card = query('sidebar-empty-sync-card');
    expect(card?.getAttribute('role')).toBe('region');
    const heading = document.getElementById(card?.getAttribute('aria-labelledby') ?? '');
    expect(heading?.textContent).toContain('Bring your chats along');
  });
});

describe('web sync status line', () => {
  const synced = (lastSyncAt: string | null, extra: Partial<ClaudeImportState['web']> = {}) => {
    const state = stateWith({ web: true });
    return { ...state, web: { ...state.web, lastSyncAt, ...extra } };
  };
  const text = () => query('sidebar-web-sync-text')?.textContent;

  it('stays out of lists that are not chat lists', async () => {
    await mount(synced(new Date().toISOString()), false, false);
    expect(query('sidebar-web-sync-status')).toBeNull();
  });

  it('says when the web last synced, above the list, and syncs again on demand', async () => {
    await mount(synced(new Date(Date.now() - 5 * 60_000).toISOString()), false, true);
    expect(text()).toBe('Synced from web - 5m ago');
    await click('sidebar-web-sync-now-btn');
    expect(syncWeb).toHaveBeenCalledOnce();
    expect(text()).toBe('Synced from web - just now');
  });

  it('explains a sync that has never run and offers Sync now', async () => {
    await mount(synced(null), false, true);
    expect(text()).toBe('Not synced from web yet');
    await click('sidebar-web-sync-now-btn');
    expect(syncWeb).toHaveBeenCalledOnce();
  });

  it('shows a running sync without a second trigger', async () => {
    await mount(synced(null, { running: true }), false, true);
    expect(text()).toBe('Syncing from web...');
    expect(query('sidebar-web-sync-now-btn')).toBeNull();
  });

  it('counts a long first sync through the notebooks it has to read', async () => {
    await mount(synced(null, { running: true, progress: { done: 125, total: 1274 } }), false, true);
    expect(text()).toBe(`Syncing from web - 125 of ${(1274).toLocaleString()}`);
  });

  it('says only "Syncing" while the run is still listing notebooks', async () => {
    await mount(synced(null, { running: true, progress: { done: 0, total: 0 } }), false, true);
    expect(text()).toBe('Syncing from web...');
  });

  it('shows a failed sync, with Try again', async () => {
    await mount(
      synced(new Date().toISOString(), { error: 'Could not read your notebooks from Bike4Mind web.' }),
      false,
      true
    );
    expect(text()).toBe('Could not sync from web');
    expect(query('sidebar-web-sync-now-btn')?.textContent).toBe('Try again');
    await click('sidebar-web-sync-now-btn');
    expect(syncWeb).toHaveBeenCalledOnce();
  });

  it('offers Turn on to a user with web notebooks but sync off', async () => {
    await mount(stateWith({ webNotebooks: 30 }), false, true);
    expect(text()).toBe('Web conversations not synced');
    await click('sidebar-web-sync-turn-on-btn');
    expect(setWebSettings).toHaveBeenCalledExactlyOnceWith({ enabled: true });
    expect(onOpenSettings).not.toHaveBeenCalled();
    expect(query('sidebar-web-sync-status')?.dataset.kind).not.toBe('off');
  });

  it('keeps offering Turn on after the empty-sidebar card was dismissed', async () => {
    await mount(stateWith({ dismissed: ['sidebar-empty'] }), true, true);
    expect(query('sidebar-empty-sync-card')).toBeNull();
    expect(query('sidebar-web-sync-turn-on-btn')).not.toBeNull();
  });

  it.each([
    ['the web has no notebooks', stateWith({ webNotebooks: 0 })],
    ['the user is signed out', stateWith({ signedIn: false })],
  ])('says nothing when %s', async (_, state) => {
    await mount(state, false, true);
    expect(query('sidebar-web-sync-status')).toBeNull();
  });

  it('leaves the "not synced" pointer to the empty-sidebar card when the card offers web', async () => {
    await mount(stateWith(), true, true);
    expect(query('sidebar-empty-sync-web-btn')).not.toBeNull();
    expect(query('sidebar-web-sync-status')).toBeNull();
  });

  it('keeps the status above the empty-sidebar card once sync is on', async () => {
    await mount(synced(new Date().toISOString()), true, true);
    expect(text()).toBe('Synced from web - just now');
    const status = query('sidebar-web-sync-status');
    const card = query('sidebar-empty-sync-card');
    expect(card).not.toBeNull();
    expect(status!.compareDocumentPosition(card!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('webSyncLine precedence', () => {
  const now = Date.parse('2026-06-01T12:00:00.000Z');
  const fiveMinutesAgo = new Date(now - 5 * 60_000).toISOString();
  const on = (extra: Partial<ClaudeImportState['web']> = {}) => {
    const state = stateWith({ choice: null });
    return { ...state, web: { ...state.web, ...extra } };
  };
  const online = { online: true, offNow: false };
  const offline = { online: false, offNow: false };

  it('says nothing signed out, even offline or just turned off', () => {
    expect(webSyncLine(stateWith({ signedIn: false }), now, { online: false, offNow: true })).toBeNull();
  });

  it('puts off-now ahead of off, and only while sync is off', () => {
    expect(webSyncLine(stateWith(), now, { online: true, offNow: true })).toEqual({ kind: 'off-now' });
    expect(webSyncLine(stateWith(), now, { online: false, offNow: true })).toEqual({ kind: 'off-now' });
    expect(webSyncLine(stateWith(), now, online)).toEqual({ kind: 'off' });
    expect(webSyncLine(on({ lastSyncAt: fiveMinutesAgo }), now, { online: true, offNow: true })?.kind).toBe('synced');
  });

  it('puts off ahead of offline', () => {
    expect(webSyncLine(stateWith(), now, offline)).toEqual({ kind: 'off' });
  });

  it('puts offline ahead of syncing and failed, with when it last synced', () => {
    expect(webSyncLine(on({ running: true, lastSyncAt: fiveMinutesAgo }), now, offline)).toEqual({
      kind: 'offline',
      ago: '5m ago',
    });
    expect(webSyncLine(on({ error: 'boom' }), now, offline)).toEqual({ kind: 'offline', ago: null });
  });

  it('then syncing, failed with its reason, never and synced', () => {
    expect(webSyncLine(on({ running: true, error: 'boom' }), now, online)).toEqual({ kind: 'syncing' });
    expect(webSyncLine(on({ error: 'boom', lastSyncAt: fiveMinutesAgo }), now, online)).toEqual({
      kind: 'failed',
      error: 'boom',
    });
    expect(webSyncLine(on(), now, online)).toEqual({ kind: 'never' });
    expect(webSyncLine(on({ lastSyncAt: fiveMinutesAgo }), now, online)).toEqual({ kind: 'synced', ago: '5m ago' });
  });

  it('treats a never-chosen setting as on', () => {
    expect(webSyncLine(on({ running: true }), now, online)).toEqual({ kind: 'syncing' });
  });
});

describe('web sync offline', () => {
  afterEach(() => vi.restoreAllMocks());
  const text = () => query('sidebar-web-sync-text')?.textContent;
  const goOffline = () => vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);

  it('says when it last synced, with no action', async () => {
    goOffline();
    const state = stateWith({ choice: null });
    await mount(
      { ...state, web: { ...state.web, lastSyncAt: new Date(Date.now() - 5 * 60_000).toISOString() } },
      false,
      true
    );
    expect(text()).toBe('Offline - last synced 5m ago');
    expect(query('sidebar-web-sync-now-btn')).toBeNull();
  });

  it('says it has not synced yet', async () => {
    goOffline();
    await mount(stateWith({ choice: null }), false, true);
    expect(text()).toBe('Offline - not synced yet');
    expect(query('sidebar-web-sync-status')?.dataset.kind).toBe('offline');
  });

  it('announces changes politely', async () => {
    await mount(stateWith({ choice: null }), false, true);
    expect(query('sidebar-web-sync-text')?.getAttribute('aria-live')).toBe('polite');
  });
});

describe('web sync live count', () => {
  afterEach(() => vi.useRealTimers());

  it('changes the counting text at most once per interval', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const state = stateWith({ choice: null });
    const running = (done: number) => ({
      ...state,
      web: { ...state.web, running: true, progress: { done, total: 340 } },
    });
    await mount(running(1), false, true);
    await act(async () => vi.runOnlyPendingTimers());
    const text = () => query('sidebar-web-sync-text')?.textContent;
    expect(text()).toBe('Syncing from web - 1 of 340');
    await act(async () => pushState(running(12)));
    expect(text()).toBe('Syncing from web - 1 of 340');
    await act(async () => vi.advanceTimersByTime(LIVE_COUNT_INTERVAL_MS));
    expect(text()).toBe('Syncing from web - 12 of 340');
  });
});

describe('web sync on by default', () => {
  const syncedFound = (found: number, extra: Partial<Parameters<typeof stateWith>[0]> = {}) => {
    const state = stateWith({ choice: null, ...extra });
    return {
      ...state,
      web: {
        ...state.web,
        lastSyncAt: new Date().toISOString(),
        counts: { ...state.web.counts, found, imported: found },
      },
    };
  };

  describe('first-run notice', () => {
    it('shows once the first sync found web chats, for a user who never chose', () => {
      expect(showWebOnNotice(syncedFound(3))).toBe(true);
    });

    it.each([
      ['the user turned sync on themselves', syncedFound(3, { choice: 'on' })],
      ['the user turned sync off', syncedFound(3, { choice: 'off' })],
      ['the account has no web chats', syncedFound(0)],
      ['it was closed before', syncedFound(3, { dismissed: ['web-on'] })],
      ['the user is signed out', syncedFound(3, { signedIn: false })],
      ['no sync has finished yet', stateWith({ choice: null })],
    ])('stays hidden when %s', (_, state) => {
      expect(showWebOnNotice(state)).toBe(false);
    });

    it('sits below the status line and above the list, with the verbatim copy', async () => {
      await mount(syncedFound(3), false, true);
      const notice = query('sidebar-web-on-notice');
      expect(notice).not.toBeNull();
      expect(notice?.getAttribute('role')).toBe('region');
      expect(notice?.textContent).toContain('Your Bike4Mind web chats are here');
      expect(notice?.textContent).toContain(
        'Chats from Bike4Mind web now show in this list, marked Web. Messages you send in them sync both ways.'
      );
      expect(query('sidebar-web-on-notice-close-btn')?.getAttribute('aria-label')).toBe('Hide this notice');
      const status = query('sidebar-web-sync-status');
      expect(status!.compareDocumentPosition(notice!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('stays out of lists that are not chat lists', async () => {
      await mount(syncedFound(3), false, false);
      expect(query('sidebar-web-on-notice')).toBeNull();
    });

    it.each(['sidebar-web-on-notice-got-it-btn', 'sidebar-web-on-notice-close-btn'])(
      'is gone for good after %s, and focus moves to the first row',
      async testId => {
        const list = document.createElement('div');
        list.dataset.testid = 'sidebar-session-scroll';
        list.innerHTML = '<button data-testid="chat-session-item">Q3 pricing</button>';
        document.body.append(list);
        await mount(syncedFound(3), false, true);
        await click(testId);
        expect(dismissHint).toHaveBeenCalledExactlyOnceWith('web-on');
        expect(setWebSettings).not.toHaveBeenCalled();
        expect(query('sidebar-web-on-notice')).toBeNull();
        expect(document.activeElement).toBe(list.querySelector('button'));
        list.remove();
      }
    );

    it('turns sync off, says what that leaves, and puts focus on the way back', async () => {
      await mount(syncedFound(3), false, true);
      await click('sidebar-web-on-notice-turn-off-btn');
      expect(setWebSettings).toHaveBeenCalledExactlyOnceWith({ enabled: false });
      expect(dismissHint).toHaveBeenCalledExactlyOnceWith('web-on');
      expect(query('sidebar-web-on-notice')).toBeNull();
      expect(query('sidebar-web-sync-status')?.dataset.kind).toBe('off-now');
      expect(query('sidebar-web-sync-text')?.textContent).toBe('Web chats stay here but stop updating.');
      expect(document.activeElement).toBe(query('sidebar-web-sync-turn-on-btn'));

      await click('sidebar-web-sync-turn-on-btn');
      expect(setWebSettings).toHaveBeenLastCalledWith({ enabled: true });
      expect(query('sidebar-web-sync-status')?.dataset.kind).not.toBe('off-now');
    });

    it('falls back to the plain off line when the sidebar mounts again', async () => {
      await mount(syncedFound(3), false, true);
      await click('sidebar-web-on-notice-turn-off-btn');
      await act(async () => root.unmount());
      root = createRoot(host);
      await mount(current, false, true);
      expect(query('sidebar-web-sync-text')?.textContent).toBe('Web conversations not synced');
    });
  });

  describe('first sync with an empty list', () => {
    const firstSync = () => {
      const state = stateWith({ choice: null });
      return { ...state, web: { ...state.web, running: true, progress: { done: 12, total: 340 } } };
    };

    it('shows skeleton rows instead of the empty line or the empty-sidebar card', async () => {
      await mount(firstSync(), true, true);
      expect(query('sidebar-web-sync-text')?.textContent).toBe('Syncing from web - 12 of 340');
      expect(query('sidebar-web-sync-skeleton')?.children).toHaveLength(3);
      expect(query('chat-sessions-empty')).toBeNull();
      expect(query('sidebar-empty-sync-card')).toBeNull();
    });

    it('leaves rows alone once the list has some', async () => {
      await mount(firstSync(), false, true);
      expect(query('sidebar-web-sync-skeleton')).toBeNull();
    });

    it('shows the empty line once the account turns out to have no web chats', async () => {
      await mount(syncedFound(0, { dismissed: ['sidebar-empty'] }), true, true);
      expect(query('sidebar-web-sync-text')?.textContent).toBe('Synced from web - just now');
      expect(query('chat-sessions-empty')).not.toBeNull();
      expect(query('sidebar-web-on-notice')).toBeNull();
    });
  });
});

describe('empty sidebar card footer', () => {
  it('scopes the on-device line to Claude imports', async () => {
    await mount(stateWith(), true);
    expect(query('sidebar-empty-sync-card')?.textContent).toContain('Claude imports stay on this device.');
  });
});
