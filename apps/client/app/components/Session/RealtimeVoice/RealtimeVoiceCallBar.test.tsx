import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({ startCall: vi.fn() }));

vi.mock('./useStartRealtimeCall', () => ({
  useStartRealtimeCall: () => ({ startCall: h.startCall, creditsModal: <div data-testid="credits-modal" /> }),
}));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post: vi.fn() } }));
vi.mock('@elevenlabs/client', () => ({ Conversation: { startSession: vi.fn() } }));
vi.mock('./callCues', () => ({
  playEndCue: vi.fn(),
  playReadyCue: vi.fn(),
  primeCallCues: vi.fn(),
  releaseCallCues: vi.fn(),
}));

import { RealtimeVoiceCallBar } from './RealtimeVoiceCallBar';
import { useRealtimeVoiceStore } from './useRealtimeVoice';

const appTheme = extendTheme({ ...getThemeConfig() });
const Wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const idle = {
  open: false,
  phase: 'idle' as const,
  mode: null,
  muted: false,
  connectedAt: null,
  dropped: false,
  droppedSessionId: null,
  errorMessage: null,
};

const sendText = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  sendText.mockReturnValue(true);
  useRealtimeVoiceStore.setState({ ...idle, sendText });
});

describe('RealtimeVoiceCallBar', () => {
  const renderBar = (text = '') => {
    const onTextSent = vi.fn();
    render(<RealtimeVoiceCallBar currentSessionId="nb-1" text={text} onTextSent={onTextSent} />, {
      wrapper: Wrapper,
    });
    return onTextSent;
  };

  it('renders nothing when idle', () => {
    renderBar();
    expect(screen.queryByTestId('realtime-voice-call-bar')).toBeNull();
    expect(screen.queryByTestId('credits-modal')).toBeNull();
  });

  it('renders nothing for an error that was not a drop', () => {
    useRealtimeVoiceStore.setState({ phase: 'error', errorMessage: 'x' });
    renderBar();
    expect(screen.queryByTestId('realtime-voice-call-bar')).toBeNull();
  });

  it('shows the connecting bar', () => {
    useRealtimeVoiceStore.setState({ phase: 'connecting' });
    renderBar();
    expect(screen.getByTestId('realtime-voice-call-bar')).toHaveAttribute('data-kind', 'connecting');
    expect(screen.getByTestId('credits-modal')).toBeInTheDocument();
  });

  it('shows the live bar and sends composer text into the call', () => {
    useRealtimeVoiceStore.setState({ phase: 'connected', connectedAt: Date.now() });
    const onTextSent = renderBar('hello');
    expect(screen.getByTestId('realtime-voice-call-bar')).toHaveAttribute('data-kind', 'live');
    act(() => screen.getByTestId('realtime-voice-call-send-btn').click());
    expect(sendText).toHaveBeenCalledWith('hello');
    expect(onTextSent).toHaveBeenCalledTimes(1);
  });

  it('shows how long a dropped call lasted and offers Call again and Dismiss', () => {
    const dismissDropped = vi.fn();
    useRealtimeVoiceStore.setState({
      phase: 'error',
      dropped: true,
      connectedAt: Date.now() - 134_000,
      dismissDropped,
    });
    renderBar();
    expect(screen.getByTestId('realtime-voice-call-elapsed')).toHaveTextContent(/^Disconnected after \d\d:\d\d$/);
    act(() => screen.getByTestId('realtime-voice-call-again-btn').click());
    expect(h.startCall).toHaveBeenCalledTimes(1);
    act(() => screen.getByTestId('realtime-voice-call-dismiss-btn').click());
    expect(dismissDropped).toHaveBeenCalledTimes(1);
  });
});
