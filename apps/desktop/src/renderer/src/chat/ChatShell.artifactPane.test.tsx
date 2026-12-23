// @vitest-environment jsdom
import { act } from './lazyPanel.testHelper';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import type { ChatArtifact, ChatFileView, ChatSession, ChatSessionSummary } from '@shared/chat';
import { EMPTY_SIDEBAR_SECTIONS } from '@shared/sidebarSections';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopTheme } from '../theme';
import './chatShellMocks.testHelper';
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

// Joy's autosizing textarea measures itself on every render, and jsdom resolves that against every
// emotion sheet in the document and every ancestor, with no layout to measure in the end.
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

const ACTIVE: ChatSessionSummary = {
  id: 'open-1',
  title: 'Open thread',
  mode: 'chat',
  messageCount: 2,
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
} as ChatSessionSummary;

const version = (id: string): ChatArtifact => ({
  id,
  identifier: 'snippet',
  type: 'code',
  title: 'Snippet',
  content: `const ${id} = 1;`,
  mimeType: 'text/plain',
});

const SESSION: ChatSession = {
  ...ACTIVE,
  messages: [
    { id: 'm1', role: 'assistant', content: '', createdAt: '2026-10-01T00:00:01.000Z', artifacts: [version('v1')] },
    {
      id: 'm2',
      role: 'assistant',
      content: 'Edited src/app.ts',
      createdAt: '2026-10-01T00:00:02.000Z',
      artifacts: [version('v2')],
    },
  ],
} as ChatSession;

const OTHER: ChatSession = { ...SESSION, id: 'open-2', title: 'Other thread', messages: [] };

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
        listSessions: async () => [ACTIVE, { ...ACTIVE, id: OTHER.id, title: OTHER.title }],
        getSession: async (sessionId: string) => (sessionId === OTHER.id ? OTHER : SESSION),
        getQueuedMessages: async () => [],
        getSessionStatuses: async () => [],
        listModels: async () => ({ models: [] }),
        checkFilePaths: async (_sessionId: string, paths: string[]) =>
          paths.map(path => (path === 'src/app.ts' ? '/work/src/app.ts' : null)),
        readFilePath: async (): Promise<ChatFileView> => ({
          kind: 'text',
          path: '/work/src/app.ts',
          name: 'app.ts',
          size: 13,
          text: 'const a = 1;\n',
          truncated: false,
        }),
      }),
      sidebar: quietBridge({ getSections: async () => EMPTY_SIDEBAR_SECTIONS }),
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
  vi.unstubAllGlobals();
});

const el = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const all = (testId: string) => Array.from(document.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`));
const settle = async () => {
  await act(async () => undefined);
  await act(async () => undefined);
};

async function openSession() {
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
  await act(async () => el('chat-session-item')?.click());
  await settle();
}

async function switchTo(title: string) {
  const row = all('chat-session-item').find(item => item.textContent?.includes(title));
  if (!row) throw new Error(`no conversation ${title}`);
  await act(async () => row.click());
  await settle();
}

describe('the artifact pane in a conversation', () => {
  it('opens from a card pinned to that version, and Esc closes it with focus back on the card button', async () => {
    await openSession();
    const [olderButton] = all('artifact-open-beside-btn');
    if (!olderButton) throw new Error('the card has no open-beside button');
    await act(async () => olderButton.click());

    expect(el('artifact-pane')?.dataset.artifactId).toBe('v1');
    expect(el('artifact-pane-subline')?.textContent).toContain('v1 of 2');
    expect(el('artifact-pane-title')?.closest('[tabindex="-1"]')).toBe(document.activeElement);

    await act(async () => {
      el('artifact-pane')?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      );
    });
    expect(el('artifact-pane')).toBeNull();
    expect(document.activeElement).toBe(olderButton);
  });

  it('shows the pane again on returning to its conversation without taking focus', async () => {
    await openSession();
    await act(async () => all('artifact-open-beside-btn')[1]?.click());
    expect(el('artifact-pane')?.dataset.artifactId).toBe('v2');

    await switchTo(OTHER.title);
    expect(el('artifact-pane')).toBeNull();
    const composer = el('chat-composer-input');
    act(() => composer?.focus());

    await switchTo(ACTIVE.title);
    expect(el('artifact-pane')?.dataset.artifactId).toBe('v2');
    expect(el('artifact-pane')?.contains(document.activeElement)).toBe(false);
  });

  it('opens from the overflow menu at the latest version', async () => {
    await openSession();
    await act(async () => el('chat-header-menu-btn')?.click());
    const row = el('chat-session-artifacts-item');
    if (!row) throw new Error('the overflow menu lists no artifact');
    await act(async () => row.click());

    expect(el('artifact-pane')?.dataset.artifactId).toBe('v2');
    expect(el('artifact-pane-subline')?.textContent).toContain('v2 of 2');
  });

  it('never shows beside the file pane: opening either one closes the other', async () => {
    await openSession();
    await act(async () => all('artifact-open-beside-btn')[1]?.click());
    expect(el('artifact-pane')).not.toBeNull();

    // File links resolve in a batch flushed on a timer.
    await act(async () => new Promise(resolve => setTimeout(resolve, 0)));
    await settle();
    const link = el('chat-markdown-file-link');
    if (!link) throw new Error('the reply has no file link');
    await act(async () => link.click());
    await settle();
    expect(el('file-pane')).not.toBeNull();
    expect(el('artifact-pane')).toBeNull();

    await act(async () => all('artifact-open-beside-btn')[0]?.click());
    expect(el('artifact-pane')?.dataset.artifactId).toBe('v1');
    expect(el('file-pane')).toBeNull();
  });

  it('keeps the composer, the close fallback, inside the conversation column', async () => {
    await openSession();
    expect(el('chat-conversation-column')?.contains(el('chat-composer-input'))).toBe(true);
  });
});
