// @vitest-environment jsdom
import { CssVarsProvider } from '@mui/joy/styles';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ChatMessage } from '@shared/chat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MessageThread } from './MessageThread';

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }));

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

const AT = '2026-12-21T12:00:00.000Z';

const reply = (id: string, callId: string): ChatMessage => ({
  id,
  role: 'assistant',
  content: '',
  createdAt: AT,
  toolCalls: [
    {
      id: callId,
      name: 'bash_execute',
      input: { command: 'curl -sI https://cdn.example.com/' },
      status: 'done',
      preview: 'HTTP/2 200',
      refusedHosts: ['cdn.example.com'],
    },
  ],
});

describe('MessageThread refused host action', () => {
  let container: HTMLDivElement;
  let root: Root;
  const allowRefusedHost = vi.fn().mockResolvedValue({});

  beforeEach(() => {
    Element.prototype.scrollIntoView = () => undefined;
    vi.stubGlobal('b4m', { ...(window as { b4m?: object }).b4m, chat: { allowRefusedHost } });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const render = (messages: ChatMessage[], streaming: boolean) =>
    act(() =>
      root.render(
        <CssVarsProvider>
          <MessageThread
            messages={messages}
            sessionId="s1"
            streaming={streaming}
            onRespond={() => undefined}
            onContinue={() => undefined}
          />
        </CssVarsProvider>
      )
    );
  const buttons = () => [...container.querySelectorAll<HTMLElement>('[data-testid="chat-refused-host-allow-btn"]')];

  it('keeps the action on an earlier reply once the chat has moved on', async () => {
    render(
      [
        { id: 'u1', role: 'user', content: 'Fetch it.', createdAt: AT },
        reply('a1', 'c1'),
        { id: 'u2', role: 'user', content: 'Why did that fail?', createdAt: AT },
        { id: 'a2', role: 'assistant', content: 'The sandbox refused the host.', createdAt: AT },
      ],
      false
    );
    expect(buttons()).toHaveLength(1);
    await act(async () => buttons()[0].click());
    expect(allowRefusedHost).toHaveBeenCalledWith('s1', 'c1', 'cdn.example.com');
  });

  it('offers it on the last reply once it has finished', async () => {
    render([{ id: 'u1', role: 'user', content: 'Fetch it.', createdAt: AT }, reply('a1', 'c1')], false);
    expect(buttons()).toHaveLength(1);
    await act(async () => buttons()[0].click());
    expect(allowRefusedHost).toHaveBeenCalledWith('s1', 'c1', 'cdn.example.com');
  });

  it('keeps it on an earlier reply while a later one streams, but not on the reply still streaming', () => {
    render(
      [
        { id: 'u1', role: 'user', content: 'Fetch it.', createdAt: AT },
        reply('a1', 'c1'),
        { id: 'u2', role: 'user', content: 'Again.', createdAt: AT },
        reply('a2', 'c2'),
      ],
      true
    );
    expect(buttons()).toHaveLength(1);
    expect(buttons()[0].closest('[data-testid="chat-refused-host"]')).not.toBeNull();
  });
});
