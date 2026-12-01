// @vitest-environment jsdom
import { CssVarsProvider } from '@mui/joy/styles';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { HOST_STOPPED_STOP, type ChatMessage } from '@shared/chat';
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

const AT = '2026-11-30T12:00:00.000Z';

describe('a conversation the host stopped under', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    Element.prototype.scrollIntoView = () => undefined;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('says the turn was interrupted, offers Continue, and heads its notices as the app', () => {
    const onContinue = vi.fn();
    const messages: ChatMessage[] = [
      { id: 'p1', role: 'user', content: 'Clean the build folder.', createdAt: AT },
      {
        id: 'host-stopped-approval-a1',
        role: 'user',
        system: true,
        hostStopped: true,
        content: '[The host stopped while `bash_execute` was waiting for the user approval. It did not run.]',
        display: 'The host stopped while `bash_execute` was waiting for your approval, so it did not run.',
        createdAt: AT,
      },
      { id: 'host-stopped-p1', role: 'assistant', content: '', stopReason: HOST_STOPPED_STOP, createdAt: AT },
    ];
    act(() =>
      root.render(
        <CssVarsProvider>
          <MessageThread
            messages={messages}
            sessionId="s1"
            streaming={false}
            onRespond={() => undefined}
            onContinue={onContinue}
          />
        </CssVarsProvider>
      )
    );

    const notice = container.querySelector('[data-testid="chat-message-system"]');
    expect(notice?.textContent).toContain('After the host stopped');
    expect(notice?.textContent).not.toContain('From a session you started');
    expect(container.querySelector('[data-testid="chat-host-stopped-chip"]')?.textContent).toBe(
      'Interrupted: the host stopped'
    );
    act(() => (container.querySelector('[data-testid="chat-continue-reply-btn"]') as HTMLButtonElement).click());
    expect(onContinue).toHaveBeenCalledTimes(1);
  });
});
