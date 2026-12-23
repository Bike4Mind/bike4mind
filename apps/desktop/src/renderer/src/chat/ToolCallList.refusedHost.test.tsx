// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import type { ChatToolCall } from '@shared/chat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionDirectory } from '../host/sessionDirectory';
import { MAX_SHOWN_REFUSED_HOSTS } from './RefusedHostAction';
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
  status: 'done',
  preview: 'HTTP/2 200',
  refusedHosts: ['cdn.example.com'],
  ...overrides,
});

describe('ToolCallList refused host action', () => {
  let container: HTMLDivElement;
  let root: Root;
  let allowRefusedHost: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    sessionDirectory.forget(['session-1']);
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

  const render = (calls: ChatToolCall[], allowHostsIn: string | null = 'session-1') =>
    act(() =>
      root.render(
        <CssVarsProvider>
          <ToolCallList calls={calls} onRespond={() => {}} {...(allowHostsIn ? { allowHostsIn } : {})} />
        </CssVarsProvider>
      )
    );
  const find = (testId: string) => container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  const all = (testId: string) => [...container.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`)];

  it('offers "Allow <host> for this project" on the row without opening it', () => {
    render([refused()]);
    expect(find('chat-refused-host-allow-btn')?.textContent).toBe('Allow cdn.example.com for this project');
    expect(find('chat-refused-hosts-intro')?.textContent).toBe(
      'The sandbox refused a host this command tried to reach.'
    );
    expect(find('chat-refused-host-punycode')).toBeNull();
  });

  it('offers one action per refused host', () => {
    render([refused({ refusedHosts: ['cdn.example.com', 'files.example.org'] })]);
    expect(all('chat-refused-host').map(entry => entry.dataset.host)).toEqual(['cdn.example.com', 'files.example.org']);
    expect(find('chat-refused-hosts-intro')?.textContent).toBe(
      'The sandbox refused these hosts this command tried to reach.'
    );
    expect(find('chat-refused-hosts-more')).toBeNull();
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

  it('keeps the cap at 10 buttons', () => {
    expect(MAX_SHOWN_REFUSED_HOSTS).toBe(10);
  });

  it(`draws at most ${MAX_SHOWN_REFUSED_HOSTS} actions and points to Settings for the rest`, () => {
    const hosts = Array.from({ length: MAX_SHOWN_REFUSED_HOSTS + 1 }, (_, index) => `h${index}.example.com`);
    render([refused({ refusedHosts: hosts.slice(0, MAX_SHOWN_REFUSED_HOSTS) })]);
    expect(all('chat-refused-host')).toHaveLength(MAX_SHOWN_REFUSED_HOSTS);
    expect(find('chat-refused-hosts-more')).toBeNull();
    render([refused({ id: 'call-2', refusedHosts: hosts })]);
    expect(all('chat-refused-host')).toHaveLength(MAX_SHOWN_REFUSED_HOSTS);
    expect(find('chat-refused-hosts-more')?.textContent).toBe(
      'Not every refused host is shown here. Add the rest in Settings, Permissions, Sandbox network.'
    );
  });

  it('asks main once while it is saving, and drops the punycode note once allowed', async () => {
    let finish: (value: unknown) => void = () => undefined;
    allowRefusedHost.mockReturnValue(new Promise(resolve => (finish = resolve)));
    render([refused({ refusedHosts: ['xn--bcher-kva.example'] })]);
    await act(async () => find('chat-refused-host-allow-btn')?.click());
    await act(async () => find('chat-refused-host-allow-btn')?.click());
    expect(allowRefusedHost).toHaveBeenCalledTimes(1);
    expect(find('chat-refused-host-allow-btn')?.getAttribute('disabled')).not.toBeNull();
    await act(async () => finish({}));
    expect(find('chat-refused-host-allowed')).not.toBeNull();
    expect(find('chat-refused-host-punycode')).toBeNull();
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
  it('offers nothing for a chat on a connected host, whose list lives on that host', () => {
    sessionDirectory.record('remote-host', ['session-1']);
    render([refused()]);
    expect(find('chat-refused-hosts')).toBeNull();
  });

  it('offers a host once per row, on the first call that was refused it', async () => {
    render([refused(), refused({ id: 'call-2', refusedHosts: ['cdn.example.com', 'other.example.com'] })]);
    expect(all('chat-refused-host').map(row => row.dataset.host)).toEqual(['cdn.example.com', 'other.example.com']);
    await act(async () => all('chat-refused-host-allow-btn')[0].click());
    expect(allowRefusedHost).toHaveBeenCalledWith('session-1', 'call-1', 'cdn.example.com');
  });
});
