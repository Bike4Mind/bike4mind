// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import type { ChatModelOption, ChatSessionExportResult } from '@shared/chat';
import type { AppInfo } from '@shared/ipc';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopTheme } from '../theme';
import { SessionOverflowMenu } from './SessionOverflowMenu';
import { useSessionCopy, type CopyableSession } from './useSessionCopy';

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

const appInfo: AppInfo = {
  appVersion: '0.42.1',
  electronVersion: '44.0.0',
  nodeVersion: '24.0.0',
  chromeVersion: '140.0.0',
  homeDirectory: '/Users/someone',
  buildChannel: 'stable',
  platform: 'darwin',
  arch: 'arm64',
  osVersion: '26.6',
};

const models: ChatModelOption[] = [{ id: 'claude-opus-5-5', name: 'Opus', backend: 'anthropic' }];
const session: CopyableSession = { id: '6751c0ffee1234567890abcd', model: 'claude-opus-5-5' };

let root: Root | null = null;
let host: HTMLElement | null = null;
let writeText: ReturnType<typeof vi.fn>;
let exportSession: ReturnType<typeof vi.fn>;
let revealExport: ReturnType<typeof vi.fn>;
let sessionMarkdown: ReturnType<typeof vi.fn>;

function Harness({
  target = session,
  exportable = false,
  title = 'Alpha',
}: {
  target?: CopyableSession;
  exportable?: boolean;
  title?: string;
}) {
  const { copy, exportSession, toast } = useSessionCopy(models);
  return (
    <>
      <SessionOverflowMenu
        onCopy={kind => void copy(target, kind)}
        onExport={exportable ? format => void exportSession({ id: target.id, title }, format) : undefined}
      />
      {toast}
    </>
  );
}

async function mount(target?: CopyableSession, exportable = false, title?: string) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <CssVarsProvider theme={desktopTheme}>
        <Harness target={target} exportable={exportable} title={title} />
      </CssVarsProvider>
    );
  });
}

const get = (testId: string) => {
  const found = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  if (!found) throw new Error(`no ${testId}`);
  return found;
};
const click = (testId: string) => act(async () => get(testId).click());

beforeEach(() => {
  writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  exportSession = vi.fn(async (_id: string, _format: string): Promise<ChatSessionExportResult> => ({ saved: false }));
  revealExport = vi.fn(async (_path: string) => undefined);
  sessionMarkdown = vi.fn(async (_id: string) => '# Alpha\n');
  Object.assign(window, {
    b4m: {
      getAppInfo: vi.fn(async () => appInfo),
      chat: { exportSession, revealExport, sessionMarkdown },
    },
  });
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

describe('SessionOverflowMenu with useSessionCopy', () => {
  it('copies the bare session ID and says so', async () => {
    await mount();
    await click('chat-header-menu-btn');
    await click('chat-header-copy-session-id-btn');

    expect(writeText).toHaveBeenCalledWith('6751c0ffee1234567890abcd');
    expect(get('session-copy-toast').textContent).toBe('Session ID copied');
  });

  it('copies the debug block with the model provider as the engine', async () => {
    await mount();
    await click('chat-header-menu-btn');
    await click('chat-header-copy-session-debug-btn');

    const copied = String(writeText.mock.calls[0]?.[0]);
    expect(copied).toContain('Session: 6751c0ffee1234567890abcd');
    expect(copied).toContain('App: 0.42.1 (stable)');
    expect(copied).toContain('Engine: anthropic');
    expect(copied).toContain('OS: macOS 26.6 (arm64)');
    expect(copied).not.toContain('/Users/someone');
    expect(get('session-copy-toast').textContent).toBe('Debug info copied');
  });

  it('copies the session engine and the model that ran when the session names them', async () => {
    await mount({ ...session, engine: 'codex', lastModel: 'gpt-5.5' });
    await click('chat-header-menu-btn');
    await click('chat-header-copy-session-debug-btn');

    const copied = String(writeText.mock.calls[0]?.[0]);
    expect(copied).toContain('Engine: codex');
    expect(copied).toContain('Model: gpt-5.5 (selected: claude-opus-5-5)');
  });

  it('takes the engine from the provider of the model that ran, not the selected one', async () => {
    await mount({ id: '6751c0ffee1234567890abcd', model: 'gpt-4o', lastModel: 'claude-opus-5-5' });
    await click('chat-header-menu-btn');
    await click('chat-header-copy-session-debug-btn');

    const copied = String(writeText.mock.calls[0]?.[0]);
    expect(copied).toContain('Engine: anthropic');
    expect(copied).toContain('Model: claude-opus-5-5 (selected: gpt-4o)');
  });

  it('still copies the debug block when main cannot be asked', async () => {
    Object.assign(window, { b4m: { getAppInfo: vi.fn(async () => Promise.reject(new Error('gone'))) } });
    await mount();
    await click('chat-header-menu-btn');
    await click('chat-header-copy-session-debug-btn');

    expect(String(writeText.mock.calls[0]?.[0])).toContain('App: unknown');
  });

  it('reports a clipboard failure instead of claiming success', async () => {
    writeText.mockRejectedValueOnce(new Error('denied'));
    await mount();
    await click('chat-header-menu-btn');
    await click('chat-header-copy-session-id-btn');

    expect(get('session-copy-toast').textContent).toBe("Couldn't copy to the clipboard");
  });
});

describe('SessionOverflowMenu Export and Copy as Markdown', () => {
  const itemIds = () =>
    [...document.querySelectorAll('[data-testid="chat-header-menu"] [role="menuitem"]')].map(node =>
      node.getAttribute('data-testid')
    );

  it('leaves both out when the session cannot export', async () => {
    await mount();
    await click('chat-header-menu-btn');
    expect(itemIds()).toEqual(['chat-header-copy-session-id-btn', 'chat-header-copy-session-debug-btn']);
  });

  it('puts Export first, then a divider, then Copy as Markdown above the other Copy items', async () => {
    await mount(undefined, true);
    await click('chat-header-menu-btn');
    expect(itemIds()).toEqual([
      'chat-header-export-btn',
      'chat-header-copy-session-markdown-btn',
      'chat-header-copy-session-id-btn',
      'chat-header-copy-session-debug-btn',
    ]);
    expect(get('chat-header-export-btn').getAttribute('aria-haspopup')).toBe('menu');
    expect(get('chat-header-export-btn').getAttribute('aria-keyshortcuts')).toBe('L');
    expect(document.querySelectorAll('[data-testid="chat-header-menu"] [role="separator"]')).toHaveLength(1);
  });

  it('copies the same Markdown the .md export saves, and says so', async () => {
    await mount(undefined, true);
    await click('chat-header-menu-btn');
    await click('chat-header-copy-session-markdown-btn');

    expect(sessionMarkdown).toHaveBeenCalledWith('6751c0ffee1234567890abcd');
    expect(writeText).toHaveBeenCalledWith('# Alpha\n');
    expect(get('session-copy-toast').textContent).toBe('Markdown copied');
  });

  it('opens the Export view on click and Right arrow, and comes back without closing', async () => {
    await mount(undefined, true);
    await click('chat-header-menu-btn');
    await click('chat-header-export-btn');
    expect(itemIds().slice(0, 3)).toEqual(['chat-export-back-btn', 'chat-export-docx-btn', 'chat-export-html-btn']);

    await click('chat-export-back-btn');
    expect(itemIds()[0]).toBe('chat-header-export-btn');

    await act(async () => {
      get('chat-header-export-btn').dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })
      );
    });
    expect(itemIds()[1]).toBe('chat-export-docx-btn');
  });

  it('saves in the picked format and offers to show the file', async () => {
    exportSession.mockResolvedValueOnce({ saved: true, path: '/Users/someone/Downloads/Alpha.docx' });
    await mount(undefined, true);
    await click('chat-header-menu-btn');
    await click('chat-header-export-btn');
    await click('chat-export-docx-btn');

    expect(exportSession).toHaveBeenCalledWith('6751c0ffee1234567890abcd', 'docx');
    expect(get('session-copy-toast').textContent).toContain('Saved "Alpha.docx"');
    await click('session-export-reveal-btn');
    expect(revealExport).toHaveBeenCalledWith('/Users/someone/Downloads/Alpha.docx');
  });

  it('says nothing when the save dialog is cancelled', async () => {
    await mount(undefined, true);
    await click('chat-header-menu-btn');
    await click('chat-header-export-btn');
    await click('chat-export-md-btn');

    expect(exportSession).toHaveBeenCalledWith('6751c0ffee1234567890abcd', 'md');
    expect(document.querySelector('[data-testid="session-copy-toast"]')).toBeNull();
  });

  it('reports a failed export with the title and format', async () => {
    exportSession.mockRejectedValueOnce(new Error('disk full'));
    await mount(undefined, true);
    await click('chat-header-menu-btn');
    await click('chat-header-export-btn');
    await click('chat-export-txt-btn');

    expect(get('session-copy-toast').textContent).toBe('Could not export "Alpha" as plain text.');
  });

  it('names an untitled chat in a failure instead of quoting nothing', async () => {
    exportSession.mockRejectedValueOnce(new Error('disk full'));
    await mount(undefined, true, '');
    await click('chat-header-menu-btn');
    await click('chat-header-export-btn');
    await click('chat-export-json-btn');

    expect(get('session-copy-toast').textContent).toBe('Could not export "Untitled" as JSON.');
  });

  it('shows nothing for a save that reports no path', async () => {
    exportSession.mockResolvedValueOnce({ saved: true });
    await mount(undefined, true);
    await click('chat-header-menu-btn');
    await click('chat-header-export-btn');
    await click('chat-export-md-btn');

    expect(document.querySelector('[data-testid="session-copy-toast"]')).toBeNull();
  });

  it('says so when the saved file cannot be shown', async () => {
    exportSession.mockResolvedValueOnce({ saved: true, path: 'C:\\Users\\x\\Alpha.docx' });
    revealExport.mockRejectedValueOnce(new Error('gone'));
    await mount(undefined, true);
    await click('chat-header-menu-btn');
    await click('chat-header-export-btn');
    await click('chat-export-docx-btn');
    expect(get('session-copy-toast').textContent).toContain('Saved "Alpha.docx"');

    await click('session-export-reveal-btn');
    expect(get('session-copy-toast').textContent).toBe("Couldn't show the file");
  });

  it('closes the menu once a format is picked', async () => {
    await mount(undefined, true);
    await click('chat-header-menu-btn');
    await click('chat-header-export-btn');
    await click('chat-export-md-btn');

    expect(document.querySelector('[data-testid="chat-header-menu"] [role="menuitem"]')).toBeNull();
  });

  it('goes back from the Export view on Left arrow and Escape, without closing the menu', async () => {
    await mount(undefined, true);
    await click('chat-header-menu-btn');
    for (const key of ['ArrowLeft', 'Escape']) {
      await click('chat-header-export-btn');
      await act(async () => {
        get('chat-export-back-btn').dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
        );
      });
      expect(itemIds()[0]).toBe('chat-header-export-btn');
    }
  });

  it('reopens on the main items after closing from the Export view, with Word focused inside it', async () => {
    await mount(undefined, true);
    await click('chat-header-menu-btn');
    await click('chat-header-export-btn');
    await act(async () => {
      await new Promise(resolve => requestAnimationFrame(resolve));
    });
    expect(document.activeElement).toBe(get('chat-export-docx-btn'));

    await act(async () => {
      get('chat-export-docx-btn').dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      );
    });
    await click('chat-header-menu-btn');
    expect(itemIds()[0]).toBe('chat-header-export-btn');
  });
});
