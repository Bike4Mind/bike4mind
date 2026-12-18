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
  submit: vi.fn(),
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
vi.mock('@client/app/hooks/useChatInput', () => ({
  useChatInput: (selector: (s: { setProgrammaticSubmit: (p: string) => void }) => unknown) =>
    selector({ setProgrammaticSubmit: h.submit }),
}));
vi.mock('./DirectButton', () => ({
  DirectDialog: () => <div data-testid="stub-direct-dialog" />,
}));

import { defaultStudioTimeline, type StudioCompositionResponse } from '@bike4mind/common';
import DirectChatPanel from './DirectChatPanel';
import { directProgress, type DirectProgress } from './useDirectRunProgress';

const composition: StudioCompositionResponse = {
  id: 'c'.repeat(24),
  title: 'Spring ad',
  template: 'ad_campaign',
  brief: {},
  brandKit: { colors: [], productFileIds: [], characters: [] },
  shots: [{ id: 's1', title: 'Hook', fileIds: [] }],
  timeline: defaultStudioTimeline('ad_campaign'),
  createdAt: new Date(),
  updatedAt: new Date(),
};

const assembled = directProgress(
  [
    {
      iteration: 0,
      step: { type: 'observation', content: '{}', metadata: { toolName: 'production_assemble', timestamp: 0 } },
      isComplete: true,
      receivedAt: 0,
    },
  ],
  { isActive: false, shotCount: 1 }
);

const appTheme = extendTheme({ ...getThemeConfig() });
const panel = (
  props: { onClose?: () => void; onExport?: () => void; progress?: DirectProgress; isRunning?: boolean } = {}
) => (
  <CssVarsProvider theme={appTheme}>
    <DirectChatPanel
      sessionId="session1"
      composition={composition}
      progress={props.progress ?? directProgress([], { isActive: false, shotCount: 0 })}
      isRunning={props.isRunning ?? false}
      onExport={props.onExport ?? vi.fn()}
      onClose={props.onClose ?? vi.fn()}
    />
  </CssVarsProvider>
);
const renderPanel = (onClose = vi.fn()) => render(panel({ onClose }));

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
    rerender(panel());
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

  it('shows no tracker or chips before the run calls a production tool', () => {
    h.currentSessionId = 'session1';
    renderPanel();
    expect(screen.queryByTestId('production-direct-progress')).toBeNull();
    expect(screen.queryByTestId('production-direct-followups')).toBeNull();
  });

  it('shows the steps and, after the run, chips that send a message or open the export', () => {
    h.currentSessionId = 'session1';
    const onExport = vi.fn();
    render(panel({ progress: assembled, onExport }));
    expect(screen.getByTestId('production-direct-step-assemble')).toHaveAttribute('data-state', 'done');
    fireEvent.click(screen.getByTestId('production-direct-followup-shorter'));
    expect(h.submit).toHaveBeenCalledWith(expect.stringContaining('shorter'));
    fireEvent.click(screen.getByTestId('production-direct-followup-export'));
    expect(onExport).toHaveBeenCalledTimes(1);
  });

  it('hides the chips while the run is going', () => {
    h.currentSessionId = 'session1';
    render(panel({ progress: assembled, isRunning: true }));
    expect(screen.queryByTestId('production-direct-followups')).toBeNull();
    expect(screen.getByTestId('production-direct-chat-new-btn')).toBeDisabled();
  });

  it('starts a new Direct chat through the Direct dialog', () => {
    h.currentSessionId = 'session1';
    renderPanel();
    fireEvent.click(screen.getByTestId('production-direct-chat-new-btn'));
    expect(screen.getByTestId('stub-direct-dialog')).toBeInTheDocument();
  });
});
