// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import type { ChatSessionExportFormat, ChatSessionSummary, OrchestratorLabel } from '@shared/chat';
import type { SessionCopyKind } from './useSessionCopy';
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
    updatedAt: '2026-10-01T00:00:00.000Z',
    ...extra,
  }) as ChatSessionSummary;

interface Handlers {
  onTogglePin: (s: ChatSessionSummary) => void;
  onToggleArchived: (s: ChatSessionSummary) => void;
  onSetOrchestratorLabel: (s: ChatSessionSummary, label: OrchestratorLabel) => void;
  onDelete: (id: string) => void;
  onExport: (s: ChatSessionSummary, format: ChatSessionExportFormat) => void;
  onCopySession: (s: ChatSessionSummary, kind: SessionCopyKind) => void;
}

let host: HTMLDivElement | null = null;
let root: Root | null = null;

async function mount(sessions: ChatSessionSummary[], handlers: Partial<Handlers> = {}) {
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
          activeId={null}
          statuses={new Map()}
          prSummaries={new Map()}
          collapsed={false}
          onToggleCollapsed={() => {}}
          onSelect={() => {}}
          onCreate={() => {}}
          onCreateInProject={() => {}}
          onCreateInSection={() => {}}
          onDelete={handlers.onDelete ?? (() => {})}
          onTogglePin={handlers.onTogglePin ?? (() => {})}
          onToggleArchived={handlers.onToggleArchived ?? (() => {})}
          onSetOrchestratorLabel={handlers.onSetOrchestratorLabel ?? (() => {})}
          onRename={() => {}}
          onExport={handlers.onExport ?? (() => {})}
          onCopySession={handlers.onCopySession}
          userSections={EMPTY_SIDEBAR_SECTIONS}
          sectionActions={{ create: () => {}, rename: () => {}, remove: () => {}, move: () => {} }}
        />
      </CssVarsProvider>
    );
  });
}

const query = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const settle = () => act(async () => undefined);
const click = async (node: HTMLElement) => {
  act(() => node.click());
  await settle();
};
const openMenu = async () => {
  const button = query('chat-session-menu-btn');
  if (!button) throw new Error('no menu button');
  await click(button);
};
const press = async (key: string, init: KeyboardEventInit = {}) => {
  const menu = document.querySelector<HTMLElement>('[role="menu"]');
  if (!menu) throw new Error('no open menu');
  act(() => {
    menu.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
  });
  await settle();
};

beforeEach(() => {
  Object.assign(window, { b4m: { host: chatBackedHostBridge() } });
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

describe('SessionList row menu shortcuts', () => {
  it('shows the letter hint beside each shortcut item', async () => {
    await mount([summary('a', 'Alpha')]);
    await openMenu();

    expect(query('chat-pin-session-btn')?.getAttribute('aria-keyshortcuts')).toBe('P');
    expect(query('chat-pin-session-btn')?.textContent).toBe('PinP');
    expect(query('chat-rename-session-btn')?.getAttribute('aria-keyshortcuts')).toBe('R');
    expect(query('session-row-message-action')?.getAttribute('aria-keyshortcuts')).toBe('M');
    expect(query('chat-export-session-btn')?.getAttribute('aria-keyshortcuts')).toBe('L');
    expect(query('chat-session-orchestrator-label-btn')?.getAttribute('aria-keyshortcuts')).toBe('O');
    expect(query('chat-archive-session-btn')?.getAttribute('aria-keyshortcuts')).toBe('A');
    expect(query('chat-delete-session-btn')?.getAttribute('aria-keyshortcuts')).toBe('D');
    expect(query('chat-move-session-btn')?.textContent).toBe('Move to section');
  });

  it('runs Pin on P, but not with a modifier held', async () => {
    const onTogglePin = vi.fn();
    const session = summary('a', 'Alpha');
    await mount([session], { onTogglePin });
    await openMenu();

    await press('p', { metaKey: true });
    await press('p', { ctrlKey: true });
    expect(onTogglePin).not.toHaveBeenCalled();

    await press('p');
    expect(onTogglePin).toHaveBeenCalledWith(session);
  });

  it('runs the orchestrator label toggle on O', async () => {
    const onSetOrchestratorLabel = vi.fn();
    const session = summary('a', 'Alpha');
    await mount([session], { onSetOrchestratorLabel });
    await openMenu();

    await press('o');
    expect(onSetOrchestratorLabel).toHaveBeenCalledWith(session, 'on');
  });

  it('runs Archive on A and Delete on D', async () => {
    const onToggleArchived = vi.fn();
    const onDelete = vi.fn();
    const session = summary('a', 'Alpha');
    await mount([session], { onToggleArchived, onDelete });

    await openMenu();
    await press('A');
    expect(onToggleArchived).toHaveBeenCalledWith(session);

    await openMenu();
    await press('d');
    expect(onDelete).toHaveBeenCalledWith('a');
  });

  it('leaves no focus ring on the row once a rename from the menu is cancelled, and R reopens it', async () => {
    await mount([summary('a', 'Alpha')]);
    await openMenu();
    await click(query('chat-rename-session-btn') as HTMLElement);
    const input = query('chat-session-rename-input') as HTMLElement;
    expect(document.activeElement).toBe(input);

    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    await settle();

    expect(query('chat-session-rename-input')).toBeNull();
    expect(query('chat-session-item')?.className).not.toContain('Mui-focusVisible');
    expect(query('chat-session-menu-btn')).not.toBeNull();

    await openMenu();
    await press('r');
    expect(query('chat-session-rename-input')).not.toBeNull();
  });

  it('opens the Export view on L and Message session on M', async () => {
    await mount([summary('a', 'Alpha')]);

    await openMenu();
    await press('l');
    expect(query('chat-export-docx-btn')).not.toBeNull();
    expect(query('chat-pin-session-btn')).toBeNull();

    // Closing resets to the main items, so M is Message session again, not Markdown.
    await press('Escape');
    expect(query('chat-export-docx-btn')).toBeNull();
    await openMenu();
    expect(query('chat-pin-session-btn')).not.toBeNull();
    await press('m');
    expect(query('message-session-dialog')).not.toBeNull();
  });

  it('offers Export on an archived session, and does not run a disabled item', async () => {
    await mount([summary('a', 'Alpha', { archived: true })]);
    await click(query('sidebar-archived-btn') as HTMLElement);
    await openMenu();
    expect(query('chat-export-session-btn')).not.toBeNull();

    await press('m');

    expect(query('message-session-dialog')).toBeNull();
  });
});

describe('SessionList Export', () => {
  it('opens an Export view in place of the main items, with Word first and focused', async () => {
    await mount([summary('a', 'Alpha')]);
    await openMenu();
    expect(query('chat-export-session-btn')?.getAttribute('aria-haspopup')).toBe('menu');
    await click(query('chat-export-session-btn') as HTMLElement);

    expect(query('chat-pin-session-btn')).toBeNull();
    expect(
      [...document.querySelectorAll('[role="menu"] [data-testid^="chat-export-"]')].map(node =>
        node.getAttribute('data-testid')
      )
    ).toEqual([
      'chat-export-back-btn',
      'chat-export-docx-btn',
      'chat-export-html-btn',
      'chat-export-md-btn',
      'chat-export-txt-btn',
      'chat-export-json-btn',
    ]);
    expect(query('chat-export-docx-btn')?.textContent).toBe('Word (.docx)W');
    await act(async () => {
      await new Promise(resolve => requestAnimationFrame(resolve));
    });
    expect(document.activeElement).toBe(query('chat-export-docx-btn'));
  });

  it('takes focus back to Word when the list moves it to the first row after the swap', async () => {
    await mount([summary('a', 'Alpha')]);
    await openMenu();
    await click(query('chat-export-session-btn') as HTMLElement);
    await act(async () => {
      await new Promise(resolve => requestAnimationFrame(resolve));
    });
    // What Joy does in the real app a few ms after the first frame.
    act(() => query('chat-export-back-btn')?.focus());
    expect(document.activeElement).toBe(query('chat-export-back-btn'));
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 120));
    });
    expect(document.activeElement).toBe(query('chat-export-docx-btn'));
  });

  it('leaves focus alone when the user already moved to another format', async () => {
    await mount([summary('a', 'Alpha')]);
    await openMenu();
    await click(query('chat-export-session-btn') as HTMLElement);
    await act(async () => {
      await new Promise(resolve => requestAnimationFrame(resolve));
    });
    act(() => query('chat-export-html-btn')?.focus());
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 120));
    });
    expect(document.activeElement).toBe(query('chat-export-html-btn'));
  });

  it('hands the session and the picked format to the action, by click or by letter', async () => {
    const onExport = vi.fn();
    const session = summary('a', 'Alpha');
    await mount([session], { onExport });

    await openMenu();
    await click(query('chat-export-session-btn') as HTMLElement);
    await click(query('chat-export-html-btn') as HTMLElement);
    expect(onExport).toHaveBeenLastCalledWith(session, 'html');

    await openMenu();
    await press('l');
    await press('j');
    expect(onExport).toHaveBeenLastCalledWith(session, 'json');
    expect(query('chat-export-json-btn')).toBeNull();
  });

  it('goes back on the back row, on Left arrow and on Escape, without closing the menu', async () => {
    await mount([summary('a', 'Alpha')]);
    await openMenu();
    await click(query('chat-export-session-btn') as HTMLElement);
    await click(query('chat-export-back-btn') as HTMLElement);
    expect(query('chat-pin-session-btn')).not.toBeNull();

    for (const key of ['ArrowLeft', 'Escape']) {
      await click(query('chat-export-session-btn') as HTMLElement);
      act(() => {
        query('chat-export-back-btn')?.dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
        );
      });
      await settle();
      expect(query('chat-pin-session-btn')).not.toBeNull();
    }
  });

  it('opens the Export view on Right arrow', async () => {
    await mount([summary('a', 'Alpha')]);
    await openMenu();
    act(() => {
      query('chat-export-session-btn')?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })
      );
    });
    await settle();
    expect(query('chat-export-docx-btn')).not.toBeNull();
  });
});

describe('SessionList Copy items', () => {
  it('copies the Markdown on K, ahead of the ID and debug items', async () => {
    const onCopySession = vi.fn();
    const session = summary('a', 'Alpha');
    await mount([session], { onCopySession });

    await openMenu();
    const copyItems = [...document.querySelectorAll('[role="menu"] [data-testid^="chat-copy-session-"]')];
    expect(copyItems.map(node => node.getAttribute('data-testid'))).toEqual([
      'chat-copy-session-markdown-btn',
      'chat-copy-session-id-btn',
      'chat-copy-session-debug-btn',
    ]);
    expect(query('chat-copy-session-markdown-btn')?.textContent).toBe('Copy as MarkdownK');
    await press('k');
    expect(onCopySession).toHaveBeenLastCalledWith(session, 'markdown');
  });

  it('copies the session ID on C and the debug info on I', async () => {
    const onCopySession = vi.fn();
    const session = summary('a', 'Alpha');
    await mount([session], { onCopySession });

    await openMenu();
    expect(query('chat-copy-session-id-btn')?.textContent).toBe('Copy session IDC');
    expect(query('chat-copy-session-debug-btn')?.textContent).toBe('Copy debug infoI');
    await press('c');
    expect(onCopySession).toHaveBeenLastCalledWith(session, 'id');

    await openMenu();
    await press('i');
    expect(onCopySession).toHaveBeenLastCalledWith(session, 'debug');
  });

  it('offers the Copy items on an archived session too', async () => {
    const onCopySession = vi.fn();
    const session = summary('a', 'Alpha', { archived: true });
    await mount([session], { onCopySession });
    await click(query('sidebar-archived-btn') as HTMLElement);
    await openMenu();

    await click(query('chat-copy-session-id-btn') as HTMLElement);
    expect(onCopySession).toHaveBeenCalledWith(session, 'id');
  });

  it('leaves the Copy items out when nothing handles them', async () => {
    await mount([summary('a', 'Alpha')]);
    await openMenu();
    expect(query('chat-copy-session-id-btn')).toBeNull();
    expect(query('chat-copy-session-debug-btn')).toBeNull();
  });
});
