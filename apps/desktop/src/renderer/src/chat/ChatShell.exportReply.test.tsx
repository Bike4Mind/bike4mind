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

const LOCAL = 'local-1';
const local: ChatSession = {
  id: LOCAL,
  title: 'Notebook',
  mode: 'chat',
  model: 'claude-sonnet',
  approvalMode: 'ask',
  reasoningEffort: 'default',
  createdAt: '2026-10-01',
  updatedAt: '2026-10-01',
  messages: [
    { id: 'q0', role: 'user', content: 'earlier', createdAt: '2026-10-01' },
    { id: 'a1', role: 'assistant', content: 'answer', createdAt: '2026-10-01' },
  ],
};
const summary = ({ messages, ...session }: ChatSession): ChatSessionSummary => ({
  ...session,
  messageCount: messages.length,
});

const exportReply = vi.fn();
let root: Root;
let host: HTMLDivElement;
const el = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
const bridge = (values: Record<string, unknown>): object =>
  new Proxy(values, {
    get: (target, name: string) =>
      name in target ? target[name] : name.startsWith('on') ? () => () => undefined : async () => [],
  });

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  window.localStorage.setItem('b4m.chat.lastSession', LOCAL);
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
  exportReply.mockResolvedValue({ saved: false });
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
          listSessions: async () => [summary(local)],
          getSession: async () => local,
          listModels: async () => ({ models: [] }),
          listWebChatModels: async () => [],
          getSessionStatuses: async () => [],
          getQueuedMessages: async () => [],
          listSkills: async () => ({ skills: [] }),
          exportReply,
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

describe('exporting a reply from the chat screen', () => {
  it('asks the main process to export that reply of the open notebook', async () => {
    await mount();
    await act(async () => el('chat-message-assistant-export-btn')?.click());
    expect(exportReply).toHaveBeenCalledWith(LOCAL, 'a1');
  });
});
