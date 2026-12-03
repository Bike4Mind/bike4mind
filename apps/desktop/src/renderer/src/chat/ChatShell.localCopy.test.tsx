// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import type { ChatSession, ChatSessionSummary } from '@shared/chat';
import { LINKED_OFFLINE_REASON } from '@shared/webLinkedChat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopTheme } from '../theme';
import { ChatShell } from './ChatShell';
import { chatBackedHostBridge } from '../__fixtures__/chatBackedHostBridge';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock('./CustomizePanel', () => ({ CustomizeScreen: () => null, useCustomizeAttention: () => undefined }));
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
window.matchMedia ??= ((media: string) => ({
  matches: false,
  media,
  onchange: null,
  addListener() {},
  removeListener() {},
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent: () => false,
})) as typeof window.matchMedia;
const realGetComputedStyle = window.getComputedStyle.bind(window);
window.getComputedStyle = ((element: Element, pseudo?: string | null) =>
  element instanceof HTMLTextAreaElement
    ? element.style
    : realGetComputedStyle(element, pseudo)) as typeof getComputedStyle;
window.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const SYNCED = 'bw-scope-nb1';
const COPY = 'copy-1';
const synced: ChatSession = {
  id: SYNCED,
  title: 'Notebook',
  mode: 'chat',
  model: 'claude-sonnet',
  approvalMode: 'ask',
  reasoningEffort: 'default',
  createdAt: '2026-10-01',
  updatedAt: '2026-10-01',
  importOrigin: { kind: 'b4m-web', sourceId: 'nb1', importedAt: '2026-10-01', sourceUpdatedAt: '2026-10-01' },
  messages: [
    { id: 'bw-q0-p', role: 'user', content: 'earlier', createdAt: '2026-10-01' },
    { id: 'bw-q0-r', role: 'assistant', content: 'answer', createdAt: '2026-10-01' },
  ],
};
const summary = ({ messages, ...session }: ChatSession): ChatSessionSummary => ({
  ...session,
  messageCount: messages.length,
});
const copy: ChatSession = { ...synced, id: COPY, title: 'Notebook (local copy)', importOrigin: undefined };
const other: ChatSession = { ...copy, id: 'other-1', title: 'Other chat', messages: [] };

let sessions: ChatSessionSummary[];
const sendMessage = vi.fn();
const continueAsLocalCopy = vi.fn();
const addContextDirectory = vi.fn();
const clearContext = vi.fn();
let root: Root;
let host: HTMLDivElement;
const el = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
const bridge = (values: Record<string, unknown>): object =>
  new Proxy(values, {
    get: (target, name: string) =>
      name in target ? target[name] : name.startsWith('on') ? () => () => undefined : async () => [],
  });
let online = true;

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  window.localStorage.setItem('b4m.chat.lastSession', SYNCED);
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
  online = true;
  vi.spyOn(window.navigator, 'onLine', 'get').mockImplementation(() => online);
  sessions = [summary(synced)];
  continueAsLocalCopy.mockImplementation(async () => {
    sessions = [summary(copy), ...sessions];
    return { ok: true, session: summary(copy) };
  });
  sendMessage.mockImplementation(async (request: { sessionId: string }) =>
    request.sessionId === SYNCED
      ? { ok: false, error: 'Skills run on this computer.', localCopy: 'skill' }
      : { ok: true, messageId: 'm1' }
  );
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

async function mount() {
  Object.assign(window, {
    b4m: new Proxy(
      {
        host: chatBackedHostBridge(),
        chat: bridge({
          listSessions: async () => sessions,
          getSession: async (id: string) => (id === COPY ? copy : id === other.id ? other : synced),
          listModels: async () => ({ models: [] }),
          listWebChatModels: async () => [],
          getSessionStatuses: async () => [],
          getQueuedMessages: async () => [],
          sendMessage,
          continueAsLocalCopy,
          addContextDirectory,
          clearContext,
          listSkills: async () => ({ skills: [] }),
          pickProjectDirectory: async () => '/notes',
        }),
        sidebar: bridge({ getSections: async () => ({ sections: [], assignments: {} }) }),
        getAppInfo: async () => ({ homeDirectory: '/home/test' }),
      },
      { get: (target, name: string) => (name in target ? target[name as keyof typeof target] : bridge({})) }
    ),
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <CssVarsProvider theme={desktopTheme}>
        <ChatShell />
      </CssVarsProvider>
    )
  );
}

async function type(text: string) {
  const input = el<HTMLTextAreaElement>('chat-composer-input');
  if (!input) throw new Error('no composer');
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    setValue?.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function send(text: string) {
  await type(text);
  await act(async () => el('chat-send-btn')?.click());
}

describe('a synced web chat asks before continuing as a local copy', () => {
  it('sends a refused message in a new local copy, leaving the synced chat as it was', async () => {
    await mount();
    await send('/review this');

    expect(el('local-copy-dialog-explanation')?.textContent).toContain('Skills run on this computer');
    expect(sendMessage).toHaveBeenCalledTimes(1);

    await act(async () => el('local-copy-dialog-continue-btn')?.click());

    expect(continueAsLocalCopy.mock.calls[0]?.[0]).toBe(SYNCED);
    expect(sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: COPY, text: '/review this' }));
    expect(el('local-copy-dialog')).toBeNull();
    expect(JSON.parse(window.localStorage.getItem('b4m.chat.lastSession') ?? '{}')).toMatchObject({ id: COPY });
  });

  it('keeps the synced chat on Cancel and puts the typed text back', async () => {
    await mount();
    await send('/review this');
    await act(async () => el('local-copy-dialog-cancel-btn')?.click());

    expect(el('local-copy-dialog')).toBeNull();
    expect(continueAsLocalCopy).not.toHaveBeenCalled();
    expect(el<HTMLTextAreaElement>('chat-composer-input')?.value).toBe('/review this');
  });

  it('shows why a copy could not be made and stays open', async () => {
    continueAsLocalCopy.mockResolvedValueOnce({ ok: false, error: 'Wait for the reply to finish, then try again.' });
    await mount();
    await send('/review this');
    await act(async () => el('local-copy-dialog-continue-btn')?.click());

    expect(el('local-copy-dialog-error')?.textContent).toBe('Wait for the reply to finish, then try again.');
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('shares a folder only in the copy', async () => {
    addContextDirectory.mockResolvedValue({
      status: 'added',
      path: '/notes',
      session: { ...summary(copy), grantedDirectories: ['/notes'] },
    });
    await mount();
    await act(async () => el('composer-plus-btn')?.click());
    await act(async () => el('composer-add-folder-item')?.click());

    expect(addContextDirectory).not.toHaveBeenCalled();
    expect(el('local-copy-dialog-explanation')?.textContent).toContain('Shared folders only work on this computer');

    await act(async () => el('local-copy-dialog-continue-btn')?.click());
    expect(addContextDirectory).toHaveBeenCalledWith(COPY, undefined);
  });
});

describe('a synced web chat and its history', () => {
  it('asks before /clear and clears only the copy', async () => {
    clearContext.mockImplementation(async (id: string) =>
      id === SYNCED
        ? { ok: false, error: 'Clearing or compacting the context rewrites the history.', localCopy: 'context' }
        : { ok: true, session: copy }
    );
    await mount();
    await send('/clear');

    expect(el('local-copy-dialog-explanation')?.textContent).toContain('Clearing or compacting');
    await act(async () => el('local-copy-dialog-continue-btn')?.click());
    expect(clearContext.mock.calls.map(call => call[0])).toEqual([SYNCED, COPY]);
  });

  it('keeps the refused text for the synced chat when the user opens another chat instead', async () => {
    sessions = [summary(synced), summary(other)];
    await mount();
    await send('/review this');
    expect(el('local-copy-dialog')).not.toBeNull();

    const rows = () => [...document.querySelectorAll<HTMLElement>('[data-testid="chat-session-item"]')];
    await act(async () =>
      rows()
        .find(row => row.textContent?.includes('Other chat'))
        ?.click()
    );
    expect(el('local-copy-dialog')).toBeNull();
    await act(async () =>
      rows()
        .find(row => row.textContent?.includes('Notebook'))
        ?.click()
    );

    expect(el<HTMLTextAreaElement>('chat-composer-input')?.value).toBe('/review this');
    expect(continueAsLocalCopy).not.toHaveBeenCalled();
  });
});

describe('a synced web chat offline', () => {
  it('keeps the history, holds Send, and offers a local copy until the connection returns', async () => {
    online = false;
    await mount();
    await type('draft while offline');

    expect(el('composer-blocked-reason')?.textContent).toContain(LINKED_OFFLINE_REASON);
    expect(el<HTMLButtonElement>('chat-send-btn')?.disabled).toBe(true);
    expect(document.body.textContent).toContain('answer');

    await act(async () => el('composer-blocked-action-btn')?.click());
    expect(el('local-copy-dialog-explanation')?.textContent).toContain("You're offline");
    await act(async () => el('local-copy-dialog-cancel-btn')?.click());

    online = true;
    await act(async () => window.dispatchEvent(new Event('online')));
    expect(el('composer-blocked-reason')).toBeNull();
    expect(el<HTMLButtonElement>('chat-send-btn')?.disabled).toBe(false);
  });
});
