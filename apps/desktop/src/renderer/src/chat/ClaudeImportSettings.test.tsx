// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import type { ClaudeImportKind, ClaudeImportState } from '@shared/claudeImport';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClaudeImportSettings, useClaudeImport } from './ClaudeImportSettings';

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
const ready: ClaudeImportState = {
  signedIn: true,
  hints: { dismissed: [], codeSessions: null, webNotebooks: null },
  code: {
    settings: { enabled: false, sourceFolder: null, projects: 'all', includeSubagents: false },
    sourceFolder: '/home/.claude/projects',
    running: false,
    lastSyncAt: null,
    lastSyncMs: null,
    counts: { found: 0, imported: 0, skipped: 0, failed: 0 },
    forked: 0,
    projects: [],
  },
  chat: { watchFolder: null, running: false, lastImport: null },
  web: {
    settings: { choice: 'off', enabled: false },
    running: false,
    lastSyncAt: null,
    lastSyncMs: null,
    counts: { found: 0, imported: 0, skipped: 0, failed: 0 },
    forked: 0,
  },
};
const getState = vi.fn<() => Promise<ClaudeImportState>>();
const listeners = new Set<(state: ClaudeImportState) => void>();
let root: Root;
let host: HTMLElement;
function Harness({ focus }: { focus?: ClaudeImportKind }) {
  const [state, setState, error, retry] = useClaudeImport();
  return (
    <CssVarsProvider>
      <ClaudeImportSettings state={state} onState={setState} loadError={error} onRetry={retry} focus={focus} />
    </CssVarsProvider>
  );
}
async function mount(focus?: ClaudeImportKind) {
  await act(async () => root.render(<Harness focus={focus} />));
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => {
    resolve = done;
  });
  return { promise, resolve };
}
beforeEach(() => {
  getState.mockReset();
  listeners.clear();
  Object.assign(window, {
    b4m: {
      claudeImport: {
        getState,
        onStateChanged: (listener: (state: ClaudeImportState) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    },
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});
describe('reading import settings', () => {
  it('shows a failed read and lets the user retry successfully', async () => {
    getState.mockRejectedValueOnce(new Error('disk unavailable')).mockResolvedValueOnce(ready);
    await mount();
    expect(host.querySelector('[data-testid="claude-import-load-error"]')?.textContent).toContain('disk unavailable');
    expect(host.querySelector('[data-testid="claude-import-loading"]')).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="claude-import-retry-btn"]')?.click());
    expect(getState).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[data-testid="claude-import-load-error"]')).toBeNull();
    expect(host.querySelector('[data-testid="claude-import-settings"]')).not.toBeNull();
  });
  it('keeps a pushed state when the older initial read finishes later', async () => {
    const pending = deferred<ClaudeImportState>();
    getState.mockReturnValue(pending.promise);
    await mount();
    await act(async () => {
      for (const listener of listeners) listener(ready);
    });
    await act(async () => pending.resolve({ ...ready, signedIn: false }));
    expect(host.querySelector('[data-testid="claude-import-signed-out-alert"]')).toBeNull();
    expect(host.querySelector('[data-testid="claude-import-settings"]')).not.toBeNull();
  });
  it('a state push clears an earlier load error', async () => {
    getState.mockRejectedValue(new Error('disconnected'));
    await mount();
    await act(async () => {
      for (const listener of listeners) listener(ready);
    });
    expect(host.querySelector('[data-testid="claude-import-load-error"]')).toBeNull();
    expect(host.querySelector('[data-testid="claude-import-settings"]')).not.toBeNull();
  });
});

describe('opened from a sidebar sync hint', () => {
  it('explains each source in one line and scrolls to the one asked for', async () => {
    const scrolled: string[] = [];
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolled.push(this.dataset.testid ?? '');
    };
    try {
      getState.mockResolvedValue(ready);
      await mount('b4m-web');
      for (const id of ['code', 'chat']) {
        expect(host.querySelector(`[data-testid="claude-import-${id}-explainer"]`)?.textContent).toContain('read-only');
      }
      // Messages sent in a synced web chat go to the web session, so that one is two-way.
      expect(host.querySelector('[data-testid="claude-import-web-explainer"]')?.textContent?.trim()).toBe(
        'On by default when you sign in. Mirrors your Bike4Mind web chats here. Messages you send here are added to ' +
          'the same Bike4Mind web chat and sync both ways.'
      );
      expect(scrolled).toEqual(['claude-import-web-section']);
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
  });

  it('highlights the web "Keep in sync" switch for a moment when opened at the web section', async () => {
    getState.mockResolvedValue(ready);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await mount('b4m-web');
      const toggle = () => host.querySelector<HTMLElement>('[data-testid="claude-import-web-switch"]');
      expect(toggle()?.dataset.highlighted).toBe('true');
      await act(async () => vi.advanceTimersByTime(2500));
      expect(toggle()?.dataset.highlighted).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the switch plain when opened at another source', async () => {
    getState.mockResolvedValue(ready);
    await mount('claude-code');
    expect(
      host.querySelector<HTMLElement>('[data-testid="claude-import-web-switch"]')?.dataset.highlighted
    ).toBeUndefined();
  });
});
