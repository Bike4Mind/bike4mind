// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import type { ChatModelOption } from '@shared/chat';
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

function Harness({ target = session }: { target?: CopyableSession }) {
  const { copy, toast } = useSessionCopy(models);
  return (
    <>
      <SessionOverflowMenu onCopy={kind => void copy(target, kind)} />
      {toast}
    </>
  );
}

async function mount(target?: CopyableSession) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <CssVarsProvider theme={desktopTheme}>
        <Harness target={target} />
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
  Object.assign(window, { b4m: { getAppInfo: vi.fn(async () => appInfo) } });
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
