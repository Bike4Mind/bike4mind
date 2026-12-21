// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import type { ChatToolCall } from '@shared/chat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolCallList } from './ToolCallList';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia = (query => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false,
})) as typeof window.matchMedia;

const refused = (overrides: Partial<ChatToolCall> = {}): ChatToolCall => ({
  id: 'call-1',
  name: 'bash_execute',
  input: { command: 'curl -sf https://cdn.example.com/x' },
  status: 'error',
  error: 'curl: (56) CONNECT tunnel failed, response 403',
  refusedHosts: ['cdn.example.com'],
  ...overrides,
});

describe('ToolCallList refused host action', () => {
  let container: HTMLDivElement;
  let root: Root;
  let allowRefusedHost: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    allowRefusedHost = vi.fn().mockResolvedValue({});
    vi.stubGlobal('b4m', { chat: { allowRefusedHost } });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const render = (calls: ChatToolCall[], sessionId: string | null = 'session-1') =>
    act(() =>
      root.render(
        <CssVarsProvider>
          <ToolCallList calls={calls} onRespond={() => {}} {...(sessionId ? { sessionId } : {})} />
        </CssVarsProvider>
      )
    );
  const find = (testId: string) => container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  const all = (testId: string) => [...container.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`)];

  it('offers "Allow <host> for this project" on the row without opening it', () => {
    render([refused()]);
    expect(find('chat-refused-host-allow-btn')?.textContent).toBe('Allowcdn.example.comfor this project');
    expect(find('chat-refused-host-punycode')).toBeNull();
  });

  it('offers one action per refused host', () => {
    render([refused({ refusedHosts: ['cdn.example.com', 'files.example.org'] })]);
    expect(all('chat-refused-host').map(entry => entry.dataset.host)).toEqual(['cdn.example.com', 'files.example.org']);
  });

  it('shows an internationalized name in punycode and says so', () => {
    render([refused({ refusedHosts: ['xn--bcher-kva.example'] })]);
    expect(find('chat-refused-host-allow-btn')?.textContent).toContain('xn--bcher-kva.example');
    expect(find('chat-refused-host-allow-btn')?.textContent).not.toContain('b\u00fccher');
    expect(find('chat-refused-host-punycode')).not.toBeNull();
  });

  it('asks main to allow exactly that host for this call, then says it is allowed', async () => {
    render([refused()]);
    await act(async () => find('chat-refused-host-allow-btn')?.click());
    expect(allowRefusedHost).toHaveBeenCalledWith('session-1', 'call-1', 'cdn.example.com');
    expect(find('chat-refused-host-allow-btn')).toBeNull();
    expect(find('chat-refused-host-allowed')?.textContent).toBe('cdn.example.com is allowed for this project.');
  });

  it('shows why main refused, and keeps the action', async () => {
    allowRefusedHost.mockRejectedValue(
      new Error("Error invoking remote method 'chat:allow-refused-host': Error: This chat has no project.")
    );
    render([refused()]);
    await act(async () => find('chat-refused-host-allow-btn')?.click());
    expect(find('chat-refused-host-error')?.textContent).toBe('This chat has no project.');
    expect(find('chat-refused-host-allow-btn')).not.toBeNull();
  });

  it('says the host could not be allowed when the rejection carries no reason', async () => {
    allowRefusedHost.mockRejectedValue(new Error("Error invoking remote method 'chat:allow-refused-host': Error: "));
    render([refused()]);
    await act(async () => find('chat-refused-host-allow-btn')?.click());
    expect(find('chat-refused-host-error')?.textContent).toBe('The host could not be allowed.');
  });

  it('offers nothing on a call the proxy refused nothing for', () => {
    render([refused({ refusedHosts: undefined })]);
    expect(find('chat-refused-hosts')).toBeNull();
  });

  it('offers nothing where there is no chat to allow it for', () => {
    render([refused()], null);
    expect(find('chat-refused-hosts')).toBeNull();
  });
});
