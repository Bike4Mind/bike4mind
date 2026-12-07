// @vitest-environment jsdom
import { forwardRef, type ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({
  changeSession: vi.fn(),
  currentSessionId: null as string | null,
  subscribedQuests: vi.fn(),
  subscribedSession: vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: forwardRef<HTMLAnchorElement, { to: string; children: ReactNode }>(function StubLink(
    { to, children, ...rest },
    ref
  ) {
    return (
      <a ref={ref} href={to} {...rest}>
        {children}
      </a>
    );
  }),
}));
vi.mock('@client/app/contexts/SessionsContext', () => ({
  useSessions: () => ({ changeSession: h.changeSession, currentSessionId: h.currentSessionId }),
}));
vi.mock('@client/app/hooks/data/sessions', () => ({
  useSubscribeToSessionQuests: (...args: unknown[]) => h.subscribedQuests(...args),
  useSubscribeToSession: (...args: unknown[]) => h.subscribedSession(...args),
}));
vi.mock('@client/app/hooks/useStreamingState', () => ({
  useStreamingState: (selector: (s: { isStreamingSession: () => boolean }) => unknown) =>
    selector({ isStreamingSession: () => false }),
}));
vi.mock('@client/app/contexts/ChatCompletionContext', () => ({
  ChatCompletionProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('@client/app/components/Session/SessionMiddle', () => ({
  default: ({ sessionId }: { sessionId: string }) => <div data-testid="stub-session-middle">{sessionId}</div>,
}));
vi.mock('@client/app/components/Session/SessionBottom', () => ({
  default: () => <div data-testid="stub-session-bottom" />,
}));

import DirectChatPanel from './DirectChatPanel';

const appTheme = extendTheme({ ...getThemeConfig() });
const renderPanel = (onClose = vi.fn()) =>
  render(
    <CssVarsProvider theme={appTheme}>
      <DirectChatPanel sessionId="session1" onClose={onClose} />
    </CssVarsProvider>
  );

beforeEach(() => {
  vi.clearAllMocks();
  h.currentSessionId = null;
});

describe('DirectChatPanel', () => {
  it('opens its session and waits for it before mounting the chat', () => {
    h.currentSessionId = 'other';
    renderPanel();
    expect(h.changeSession).toHaveBeenCalledWith('session1');
    expect(screen.getByTestId('production-direct-chat-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('stub-session-bottom')).toBeNull();
    expect(h.subscribedSession).toHaveBeenCalledWith('session1');
  });

  it('asks to open the session only once while it is not current', () => {
    const { rerender } = renderPanel();
    rerender(
      <CssVarsProvider theme={appTheme}>
        <DirectChatPanel sessionId="session1" onClose={vi.fn()} />
      </CssVarsProvider>
    );
    expect(h.changeSession).toHaveBeenCalledTimes(1);
  });

  it('shows the messages and composer once the session is current', () => {
    h.currentSessionId = 'session1';
    renderPanel();
    expect(h.changeSession).not.toHaveBeenCalled();
    expect(screen.getByTestId('stub-session-middle')).toHaveTextContent('session1');
    expect(screen.getByTestId('stub-session-bottom')).toBeInTheDocument();
  });

  it('links to the full notebook and closes', () => {
    h.currentSessionId = 'session1';
    const onClose = vi.fn();
    renderPanel(onClose);
    expect(screen.getByTestId('production-direct-chat-open-full-link')).toHaveAttribute('href', '/notebooks/session1');
    fireEvent.click(screen.getByTestId('production-direct-chat-close-btn'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
