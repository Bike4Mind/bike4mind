// @vitest-environment jsdom
import { act } from './lazyPanel.testHelper';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import type { AuthState } from '@shared/auth';
import type {
  ChatMessage,
  ChatModelOption,
  ChatQueuedMessage,
  ChatQueueEvent,
  ChatSession,
  ChatSessionSummary,
  CreationTool,
  SendMessageResult,
} from '@shared/chat';
import type { LoadedModelState } from '@shared/models';
import { EMPTY_SIDEBAR_SECTIONS } from '@shared/sidebarSections';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_STATE_ATTRIBUTE, useAmbientGlowPreference } from '../ambientGlow';
import { desktopTheme } from '../theme';
import './chatShellMocks.testHelper';
import { ChatShell } from './ChatShell';
import { resetCreationToolsCache } from './useCreationTools';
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

const tool = (name: string): CreationTool => ({ name });
const ALL_TOOLS = [
  'generate_image',
  'generate_speech',
  'generate_sound_effect',
  'generate_music',
  'generate_video',
].map(tool);

const HOSTED = 'claude-opus-4-5-20251101';

const summary = (mode: 'chat' | 'code', model: string): ChatSessionSummary =>
  ({
    id: 'blank-1',
    title: 'New conversation',
    mode,
    model,
    messageCount: 0,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
  }) as ChatSessionSummary;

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
const sendMessage = vi.fn(async (): Promise<SendMessageResult> => ({ ok: true, messageId: 'sent' }));
const listCreationTools = vi.fn();
const cancelQueuedMessage = vi.fn(async () => undefined);
const createSession = vi.fn();
const leaveTemporarySession = vi.fn(async (_id: string) => true);
const undoTemporaryLeave = vi.fn(async (_id: string) => true);
const commitTemporaryDeletion = vi.fn(async (_id: string) => undefined);
const sendQueuedMessageNow = vi.fn(async () => undefined);

function stubBridge({
  tools,
  mode = 'chat',
  messages = [],
  queued = [],
  processing = false,
  onQueueChanged,
  model = HOSTED,
  loadedState,
  web,
  locked,
  temporary = false,
}: {
  /** The on-disk session is a temporary chat. */
  temporary?: boolean;
  tools: CreationTool[];
  mode?: 'chat' | 'code';
  messages?: ChatMessage[];
  queued?: ChatQueuedMessage[];
  /** Report the session's turn as running, so the queue offers Send now. */
  processing?: boolean;
  onQueueChanged?: (listener: (event: ChatQueueEvent) => void) => () => void;
  model?: string;
  loadedState?: LoadedModelState;
  /** Web sync for a signed-in account, and the models the server offers a synced chat. */
  web?: { enabled: boolean; offered: string[] };
  /** Models this account can use in web chat only. */
  locked?: ChatModelOption[];
}) {
  const session = { ...summary(mode, model), ...(temporary ? { temporary: true as const } : {}) };
  const last = messages.at(-1);
  const replyInFlight =
    processing && last?.role === 'assistant' ? { messageId: last.id, startedAt: Date.now() } : undefined;
  listCreationTools.mockImplementation(async () => tools);
  (window as unknown as { b4m: unknown }).b4m = new Proxy(
    {
      host: chatBackedHostBridge(),
      chat: quietBridge({
        listSessions: async () => [session],
        getSession: async (id?: string) =>
          ({
            ...session,
            ...(id === 'new-temporary' ? { id, temporary: true } : {}),
            messageCount: messages.length,
            messages,
            replyInFlight,
          }) as ChatSession,
        getQueuedMessages: async () => queued,
        ...(onQueueChanged && { onQueueChanged }),
        getSessionStatuses: async () => (processing ? [{ sessionId: session.id, status: 'processing' }] : []),
        cancelQueuedMessage,
        sendQueuedMessageNow,
        listModels: async () => ({ models: [], ...(locked ? { locked } : {}) }),
        listCreationTools,
        listArtifacts: async () => ({ artifacts: [], total: 0 }),
        sendMessage,
        createSession,
        leaveTemporarySession,
        undoTemporaryLeave,
        commitTemporaryDeletion,
        defaultsForNewSession: async () => ({ model, approvalMode: 'auto', reasoningEffort: 'default' }),
        listWebChatModels: async () => ({
          models: (web?.offered ?? []).map(id => ({ id, name: id, backend: 'anthropic' })),
        }),
      }),
      ...(web
        ? {
            claudeImport: quietBridge({
              getState: async () => ({
                signedIn: true,
                hints: { dismissed: [], codeSessions: null, webNotebooks: null },
                code: { settings: { enabled: false } },
                web: { settings: { enabled: web.enabled } },
              }),
            }),
          }
        : {}),
      ...(loadedState ? { models: quietBridge({ getLoadedState: async () => loadedState }) } : {}),
      sidebar: quietBridge({ getSections: async () => EMPTY_SIDEBAR_SECTIONS }),
      // A Code session's chips shorten paths against the home directory.
      getAppInfo: async () => ({ homeDirectory: '/home/test' }),
    },
    {
      get(target, name: string | symbol) {
        if (typeof name !== 'string') return undefined;
        return name in target ? target[name as keyof typeof target] : quietBridge({});
      },
    }
  );
}

beforeEach(() => {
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
  resetCreationToolsCache();
  sendMessage.mockClear();
  cancelQueuedMessage.mockClear();
  sendQueuedMessageNow.mockClear();
  createSession.mockReset();
  leaveTemporarySession.mockClear();
  undoTemporaryLeave.mockClear();
  commitTemporaryDeletion.mockClear();
  listCreationTools.mockReset();
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function renderShell(auth?: AuthState) {
  await act(async () => {
    root?.render(
      <CssVarsProvider theme={desktopTheme}>
        <ChatShell key={auth?.user?.id} auth={auth} />
      </CssVarsProvider>
    );
  });
}

async function openBlankSession(auth?: AuthState) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await renderShell(auth);
  await act(async () => document.querySelector<HTMLElement>('[data-testid="chat-session-item"]')?.click());
  await act(async () => undefined);
}

/** The CSS emotion inserted for an element's classes: jsdom cannot compute a gradient background itself. */
function emotionCssFor(selector: string): string {
  const classes = [...(document.querySelector(selector)?.classList ?? [])];
  const css = [...document.querySelectorAll('style')].map(style => style.textContent ?? '').join('\n');
  return classes.flatMap(name => css.split('}').filter(rule => rule.includes(`.${name}`))).join('}');
}

const cards = () => [...document.querySelectorAll<HTMLButtonElement>('[data-testid="chat-empty-suggestion-btn"]')];
const composer = () => document.querySelector<HTMLTextAreaElement>('[data-testid="chat-composer-input"]');

describe('queued messages in the chat history', () => {
  it('scrolls to a follow-up queued from the composer while external arrivals leave the reader in place', async () => {
    const queuedAt = '2026-10-01T00:00:01.000Z';
    let emitQueue: ((event: ChatQueueEvent) => void) | undefined;
    stubBridge({
      tools: [],
      processing: true,
      messages: [{ id: 'a1', role: 'assistant', content: 'Working on it', createdAt: queuedAt }],
      onQueueChanged: listener => {
        emitQueue = listener;
        return () => {
          emitQueue = undefined;
        };
      },
    });
    await openBlankSession();

    const thread = document.querySelector<HTMLElement>('[data-testid="chat-thread"]')!;
    Object.defineProperties(thread, {
      scrollHeight: { value: 900 },
      clientHeight: { value: 300 },
    });
    act(() => thread.dispatchEvent(new Event('scroll')));
    const scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView');
    const relay = {
      id: 'relay',
      sessionId: 'blank-1',
      text: 'Message from another session',
      queuedAt,
      relay: { fromSessionId: 'other', fromTitle: 'Other session', hops: 1 },
    };
    const automatic: ChatQueuedMessage = {
      id: 'automatic',
      sessionId: 'blank-1',
      text: 'Background command finished',
      queuedAt,
      automatic: { kind: 'background-exit', processIds: ['p1'], summary: 'Background command finished' },
    };
    await act(async () => emitQueue?.({ sessionId: 'blank-1', queued: [relay, automatic] }));
    expect(thread.querySelector('[data-testid="thread-queued-list"]')?.textContent).toContain(automatic.text);
    expect(scrollIntoView).not.toHaveBeenCalled();

    const typed = { id: 'typed', sessionId: 'blank-1', text: 'Follow-up', queuedAt };
    sendMessage.mockImplementationOnce(async () => {
      emitQueue?.({ sessionId: 'blank-1', queued: [relay, automatic, typed] });
      return { ok: true, queued: true, message: typed };
    });
    const input = composer();
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    act(() => {
      setter?.call(input, typed.text);
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="chat-send-btn"]')?.click());

    expect(thread.querySelector('[data-testid="thread-queued-list"]')?.textContent).toContain(typed.text);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'end' });
  });

  it.each([false, true])('places the queue inside the scroller with sent history: %s', async hasHistory => {
    const createdAt = '2026-10-01T00:00:01.000Z';
    stubBridge({
      tools: [],
      messages: hasHistory ? [{ id: 'm1', role: 'user', content: 'First prompt', createdAt }] : [],
      queued: [{ id: 'q1', sessionId: 'blank-1', text: 'Queued prompt', queuedAt: createdAt }],
    });
    await openBlankSession();

    const thread = document.querySelector('[data-testid="chat-thread"]');
    expect(thread?.querySelector('[data-testid="thread-queued-list"]')?.textContent).toContain('Queued prompt');
    expect(
      document.querySelector('[data-testid="chat-composer-region"] [data-testid="thread-queued-list"]')
    ).toBeNull();
  });

  it('cancels a queued message from the thread, and offers Send now only while a turn runs', async () => {
    const queuedAt = '2026-10-01T00:00:01.000Z';
    stubBridge({ tools: [], queued: [{ id: 'q1', sessionId: 'blank-1', text: 'Queued prompt', queuedAt }] });
    await openBlankSession();

    const row = () => document.querySelector('[data-testid="chat-thread"] [data-testid="thread-queued-message"]');
    expect(row()?.querySelector('[data-testid="thread-queued-send-now-btn"]')).toBeNull();
    expect(row()?.querySelector('[data-testid="thread-queued-hint"]')).not.toBeNull();
    await act(async () => row()?.querySelector<HTMLElement>('[data-testid="thread-queued-cancel-btn"]')?.click());
    expect(cancelQueuedMessage).toHaveBeenCalledWith('blank-1', 'q1');
  });

  it('sends a queued message now from the thread while a turn runs', async () => {
    const queuedAt = '2026-10-01T00:00:01.000Z';
    stubBridge({
      tools: [],
      processing: true,
      queued: [{ id: 'q1', sessionId: 'blank-1', text: 'Queued prompt', queuedAt }],
    });
    await openBlankSession();

    const sendNow = document.querySelector<HTMLElement>(
      '[data-testid="chat-thread"] [data-testid="thread-queued-send-now-btn"]'
    );
    expect(sendNow).not.toBeNull();
    await act(async () => sendNow?.click());
    expect(sendQueuedMessageNow).toHaveBeenCalledWith('blank-1', 'q1');
  });
});

describe('the blank chat', () => {
  it('shows the text cards with a diagnostic when loading creation tools fails', async () => {
    stubBridge({ tools: ALL_TOOLS });
    const error = new Error('IPC unavailable');
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    listCreationTools.mockRejectedValueOnce(error);
    await openBlankSession();

    expect(cards().map(card => card.dataset.category)).toEqual(['write', 'ask']);
    expect(warning).toHaveBeenCalledWith('Could not load creation tools', error);
  });

  it('does not show the previous signed-in account media cards after a remount', async () => {
    const auth = (id: string): AuthState => ({
      status: 'signed-in',
      environment: { preset: 'hosted', url: 'https://example.com', label: 'Production' },
      hostedAvailable: true,
      storage: 'available',
      busy: 'idle',
      user: { id },
    });
    stubBridge({ tools: ALL_TOOLS });
    await openBlankSession(auth('account-1'));
    expect(cards().some(card => card.dataset.category === 'video')).toBe(true);

    let resolve: (tools: CreationTool[]) => void = () => {
      throw new Error('Promise not initialized');
    };
    listCreationTools.mockImplementationOnce(
      () =>
        new Promise<CreationTool[]>(complete => {
          resolve = complete;
        })
    );
    await renderShell(auth('account-2'));
    await act(async () => document.querySelector<HTMLElement>('[data-testid="chat-session-item"]')?.click());
    expect(cards()).toHaveLength(0);
    await act(async () => resolve([]));
    expect(cards().map(card => card.dataset.category)).toEqual(['write', 'ask']);
  });

  // Which categories show for which tools is blankChatSuggestions.test.ts's; this is the wiring.
  it("renders a card for each offered category, asking for the tools of the conversation's own model", async () => {
    stubBridge({ tools: ALL_TOOLS });
    await openBlankSession();

    expect(listCreationTools).toHaveBeenCalledWith(HOSTED);

    expect(document.querySelector('[data-testid="chat-empty-greeting"]')?.textContent).toBe(
      'What do you want to make?'
    );
    expect(cards().map(card => card.dataset.category)).toEqual(['image', 'video', 'voice', 'sound', 'music', 'write']);
    for (const card of cards()) {
      expect(card.getAttribute('aria-label')).toContain(
        card.querySelector('[data-testid="chat-empty-suggestion-prompt"]')?.textContent
      );
    }
  });

  // jsdom does not synthesize a native button's Enter/Space activation, so this pins what makes
  // the browser do it - a focusable, enabled <button type="button"> - and then activates it the
  // way the browser would.
  it('fills the composer with the prompt from a keyboard-reachable card, caret at the end, without sending', async () => {
    stubBridge({ tools: ALL_TOOLS });
    await openBlankSession();

    const music = cards().find(card => card.dataset.category === 'music');
    if (!music) throw new Error('no music card');
    expect(music.tagName).toBe('BUTTON');
    expect(music.type).toBe('button');
    expect(music.disabled).toBe(false);
    expect(music.tabIndex).toBe(0);
    act(() => music.focus());
    expect(document.activeElement).toBe(music);
    const prompt = music.querySelector('[data-testid="chat-empty-suggestion-prompt"]')?.textContent ?? '';
    await act(async () => music.click());

    const input = composer();
    expect(input?.value).toBe(prompt);
    expect(document.activeElement).toBe(input);
    expect(input?.selectionStart).toBe(prompt.length);
    expect(input?.selectionEnd).toBe(prompt.length);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('does not put a used suggestion back when the composer remounts', async () => {
    stubBridge({ tools: ALL_TOOLS });
    await openBlankSession();

    await act(async () => cards()[0].click());
    const input = composer();
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    act(() => {
      setter?.call(input, '');
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // The Artifacts place replaces the conversation, composer included.
    await act(async () => document.querySelector<HTMLElement>('[data-testid="place-rail-artifacts-btn"]')?.click());
    expect(composer()).toBeNull();
    await act(async () => document.querySelector<HTMLElement>('[data-testid="place-rail-chat-btn"]')?.click());
    await act(async () => undefined);

    expect(composer()).not.toBeNull();
    expect(composer()?.value).toBe('');
  });

  it('shows no media cards on a local model, without asking main', async () => {
    stubBridge({ tools: ALL_TOOLS, model: 'local:ollama:qwen3:8b' });
    await openBlankSession();

    expect(cards().map(card => card.dataset.category)).toEqual(['write', 'ask']);
    expect(listCreationTools).not.toHaveBeenCalled();
  });

  it('does not render, or ask for tools, once the conversation has messages', async () => {
    stubBridge({
      tools: ALL_TOOLS,
      messages: [{ id: 'm1', role: 'user', content: 'Hello', createdAt: '2026-10-01T00:00:01.000Z' }],
    });
    await openBlankSession();

    expect(document.querySelector('[data-testid="chat-thread"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="chat-empty-greeting"]')).toBeNull();
    expect(cards()).toHaveLength(0);
    expect(listCreationTools).not.toHaveBeenCalled();
    expect(document.querySelector(`[${EMPTY_STATE_ATTRIBUTE}]`)).toBeNull();
  });

  // The thread region lights the full ambient glow while it holds an empty state (a CSS :has rule
  // jsdom cannot match), so the marker is what has to come and go with the blank chat.
  it('marks the blank chat as an empty state inside the thread region', async () => {
    stubBridge({ tools: ALL_TOOLS });
    await openBlankSession();

    const region = document.querySelector('[data-testid="chat-thread-region"]');
    expect(region?.querySelector(`[${EMPTY_STATE_ATTRIBUTE}]`)).not.toBeNull();
  });

  it('drops the shell wash and the empty-state glow when the ambient glow setting is off', async () => {
    stubBridge({ tools: ALL_TOOLS });
    await openBlankSession();
    expect(emotionCssFor('[data-testid="chat-shell"]')).toContain('radial-gradient');
    expect(emotionCssFor('[data-testid="chat-thread-region"]')).toContain('radial-gradient');

    await act(async () => useAmbientGlowPreference.getState().setEnabled(false));
    try {
      expect(emotionCssFor('[data-testid="chat-shell"]')).not.toContain('radial-gradient');
      expect(emotionCssFor('[data-testid="chat-thread-region"]')).not.toContain('radial-gradient');
    } finally {
      useAmbientGlowPreference.setState({ enabled: true });
    }
  });

  it('leaves the Code blank state as it was', async () => {
    stubBridge({ tools: ALL_TOOLS, mode: 'code' });
    await openBlankSession();

    expect(cards()).toHaveLength(0);
    expect(document.querySelector('[data-testid="chat-empty-greeting"]')).toBeNull();
    expect(document.querySelector('[data-testid="chat-code-workspace-setup"]')?.textContent).toContain(
      'Set up this workspace'
    );
    expect(
      document.querySelector('[data-testid="chat-code-workspace-setup"]')?.hasAttribute(EMPTY_STATE_ATTRIBUTE)
    ).toBe(true);
    expect(listCreationTools).not.toHaveBeenCalled();
  });
});

// The rule matches main's own check (ClaudeImportService.createWebChat); this keeps the note honest.
describe('the web sync note on a new chat', () => {
  const signedIn: AuthState = {
    status: 'signed-in',
    environment: { preset: 'hosted', url: 'https://example.com', label: 'Production' },
    hostedAvailable: true,
    storage: 'available',
    busy: 'idle',
    user: { id: 'account-1' },
  };
  const note = () => document.querySelector('[data-testid="chat-empty-web-sync-note"]');

  async function openDraft(web: { enabled: boolean; offered: string[] }, locked?: ChatModelOption[]) {
    stubBridge({ tools: [], web, locked });
    await openBlankSession(signedIn);
    await act(async () => document.querySelector<HTMLElement>('[data-testid="chat-new-session-btn"]')?.click());
    await act(async () => undefined);
  }

  it('shows when web sync is on and the server offers the draft model', async () => {
    await openDraft({ enabled: true, offered: [HOSTED] });
    expect(note()?.textContent).toContain('Syncs with Bike4Mind web');
  });

  it.each([
    ['not for a draft that can start on the web', true, false],
    ['for a draft that stays on this computer', false, true],
  ])('lists web-chat-only models as locked %s', async (_case, enabled, shown) => {
    await openDraft({ enabled, offered: [HOSTED] }, [
      { id: 'web-only', name: 'Web Only', unavailable: 'Web chat only' },
    ]);
    await act(async () => document.querySelector<HTMLElement>('[data-testid="model-picker-btn"]')?.click());
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="model-picker-locked-note"]') !== null).toBe(shown);
  });

  it('does not show when web sync is off', async () => {
    await openDraft({ enabled: false, offered: [HOSTED] });
    expect(document.querySelector('[data-testid="chat-empty-greeting"]')).not.toBeNull();
    expect(note()).toBeNull();
  });

  it('does not show when the server does not offer the draft model', async () => {
    await openDraft({ enabled: true, offered: ['some-other-model'] });
    expect(document.querySelector('[data-testid="chat-empty-greeting"]')).not.toBeNull();
    expect(note()).toBeNull();
  });
});

describe('the context ring cold dot', () => {
  const LOCAL = 'local:ollama:qwen3:8b';
  const user: ChatMessage = { id: 'u1', role: 'user', content: 'Hi', createdAt: '2026-10-01T00:00:01.000Z' };
  const reply: ChatMessage = { id: 'a1', role: 'assistant', content: 'Hello', createdAt: '2026-10-01T00:00:02.000Z' };
  const dot = () => document.querySelector('[data-testid="composer-context-cold"]');

  // A clear or compact boundary leaving no reply is latestReply's own test (statusLine.test.ts).
  it('shows for an unloaded local model once the conversation has a reply', async () => {
    stubBridge({ tools: [], model: LOCAL, messages: [user, reply], loadedState: { kind: 'unloaded' } });
    await openBlankSession();
    expect(dot()).not.toBeNull();
  });
});

describe('temporary chat', () => {
  const signedIn: AuthState = {
    status: 'signed-in',
    environment: { preset: 'hosted', url: 'https://example.com', label: 'Production' },
    hostedAvailable: true,
    storage: 'available',
    busy: 'idle',
    user: { id: 'account-1' },
  };
  const toggle = () => document.querySelector<HTMLButtonElement>('[data-testid="chat-temporary-toggle-btn"]');
  const intro = () => document.querySelector('[data-testid="chat-temporary-intro"]');
  const chip = () => document.querySelector('[data-testid="chat-temporary-chip"]');
  const toast = () => document.querySelector('[data-testid="temporary-chat-toast"]');
  const click = (element: Element | null | undefined) => act(async () => (element as HTMLElement | null)?.click());

  async function openNewChat(web?: { enabled: boolean; offered: string[] }) {
    stubBridge({ tools: ALL_TOOLS, ...(web ? { web } : {}) });
    await openBlankSession(signedIn);
    await click(document.querySelector('[data-testid="chat-new-session-btn"]'));
    await act(async () => undefined);
  }

  it('offers the toggle on a new Chat, off, before anything is said', async () => {
    await openNewChat();
    expect(toggle()?.getAttribute('aria-pressed')).toBe('false');
    expect(toggle()?.getAttribute('aria-label')).toBe('Temporary chat');
    expect(intro()).toBeNull();
    expect(cards().length).toBeGreaterThan(0);
  });

  it('is not offered in a Code session or in a chat that already has a message', async () => {
    stubBridge({ tools: ALL_TOOLS, mode: 'code' });
    await openBlankSession();
    expect(toggle()).toBeNull();
    act(() => root?.unmount());
    host?.remove();

    stubBridge({
      tools: ALL_TOOLS,
      messages: [{ id: 'u1', role: 'user', content: 'Hi', createdAt: '2026-10-01T00:00:01.000Z' }],
    });
    await openBlankSession();
    expect(toggle()).toBeNull();
  });

  it('swaps the suggestion cards for the intro and the placeholder, and back again', async () => {
    await openNewChat();
    await click(toggle());
    expect(toggle()?.getAttribute('aria-pressed')).toBe('true');
    expect(intro()?.textContent).toContain('Temporary chat');
    expect(intro()?.textContent).toContain('is deleted as soon as you leave it');
    expect(cards()).toHaveLength(0);
    expect(composer()?.placeholder).toBe('Send a temporary message...');

    await click(toggle());
    expect(intro()).toBeNull();
    expect(cards().length).toBeGreaterThan(0);
    expect(composer()?.placeholder).toBe('Send a message...');
  });

  it('never shows the web sync note, even when this chat would otherwise sync', async () => {
    await openNewChat({ enabled: true, offered: [HOSTED] });
    expect(document.querySelector('[data-testid="chat-empty-web-sync-note"]')).not.toBeNull();
    await click(toggle());
    expect(document.querySelector('[data-testid="chat-empty-web-sync-note"]')).toBeNull();
  });

  it('creates the session as temporary and without a web chat on the first send', async () => {
    createSession.mockResolvedValue({ session: { ...summary('chat', HOSTED), id: 'new-1', temporary: true } });
    await openNewChat({ enabled: true, offered: [HOSTED] });
    await click(toggle());
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    act(() => {
      setter?.call(composer(), 'hello');
      composer()?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(document.querySelector('[data-testid="chat-send-btn"]'));

    expect(createSession).toHaveBeenCalledTimes(1);
    expect(createSession.mock.calls[0][0]).toMatchObject({ temporary: true });
    expect(createSession.mock.calls[0][0]).not.toHaveProperty('web');
  });

  it('keeps the new temporary chat open after the first send even though the list never shows it', async () => {
    createSession.mockResolvedValue({
      session: { ...summary('chat', HOSTED), id: 'new-temporary', temporary: true },
    });
    await openNewChat();
    await click(toggle());
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    act(() => {
      setter?.call(composer(), 'hello');
      composer()?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(document.querySelector('[data-testid="chat-send-btn"]'));
    await act(async () => undefined);

    expect(chip()?.textContent).toContain('Temporary');
    expect(leaveTemporarySession).not.toHaveBeenCalled();
  });

  it('marks a started temporary chat with a chip instead of the toggle', async () => {
    stubBridge({
      tools: ALL_TOOLS,
      temporary: true,
      messages: [{ id: 'u1', role: 'user', content: 'Hi', createdAt: '2026-10-01T00:00:01.000Z' }],
    });
    await openBlankSession();
    expect(chip()?.textContent).toContain('Temporary');
    expect(toggle()).toBeNull();
  });

  describe('leaving', () => {
    async function leaveTemporaryChatSetup() {
      stubBridge({
        tools: ALL_TOOLS,
        temporary: true,
        messages: [{ id: 'u1', role: 'user', content: 'Hi', createdAt: '2026-10-01T00:00:01.000Z' }],
      });
      await openBlankSession();
      expect(chip()).not.toBeNull();
    }

    async function leaveTemporaryChat() {
      await leaveTemporaryChatSetup();
      await click(document.querySelector('[data-testid="chat-new-session-btn"]'));
      await act(async () => undefined);
    }

    it('hides the chat and offers Undo, without deleting it yet', async () => {
      await leaveTemporaryChat();
      expect(leaveTemporarySession).toHaveBeenCalledExactlyOnceWith('blank-1');
      expect(toast()?.textContent).toContain('Temporary chat deleted.');
      expect(commitTemporaryDeletion).not.toHaveBeenCalled();
      expect(document.querySelector('[data-testid="temporary-chat-undo-btn"]')?.getAttribute('aria-label')).toBe(
        'Undo: restore temporary chat'
      );
    });

    it('Undo keeps the chat and reopens it with its chip', async () => {
      await leaveTemporaryChat();
      await click(document.querySelector('[data-testid="temporary-chat-undo-btn"]'));
      await act(async () => undefined);

      expect(undoTemporaryLeave).toHaveBeenCalledExactlyOnceWith('blank-1');
      expect(commitTemporaryDeletion).not.toHaveBeenCalled();
      expect(chip()).not.toBeNull();
    });

    it('counts switching to the Code place as leaving, since a temporary chat is always a Chat', async () => {
      await leaveTemporaryChatSetup();
      await act(async () => document.querySelector<HTMLElement>('[data-testid="place-rail-code-btn"]')?.click());
      await act(async () => undefined);
      expect(leaveTemporarySession).toHaveBeenCalledExactlyOnceWith('blank-1');
      expect(toast()?.textContent).toContain('Temporary chat deleted.');
    });

    it('leaves an ordinary chat alone', async () => {
      stubBridge({ tools: ALL_TOOLS });
      await openBlankSession();
      await click(document.querySelector('[data-testid="chat-new-session-btn"]'));
      expect(leaveTemporarySession).not.toHaveBeenCalled();
      expect(toast()).toBeNull();
    });
  });
});
