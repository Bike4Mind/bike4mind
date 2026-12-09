import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, renderHook, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({ toastError: vi.fn(), startCall: vi.fn() }));

vi.mock('sonner', () => ({ toast: { error: h.toastError } }));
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

import {
  IN_CALL_PLACEHOLDER,
  RealtimeVoiceCallBar,
  getInCallPlaceholder,
  sendComposerTextIntoCall,
  useRealtimeCallErrorToast,
} from './RealtimeVoiceCallBar';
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

describe('getInCallPlaceholder', () => {
  it('prompts for speech or text while connecting or live', () => {
    expect(getInCallPlaceholder('connecting')).toBe(IN_CALL_PLACEHOLDER);
    expect(getInCallPlaceholder('live')).toBe(IN_CALL_PLACEHOLDER);
  });

  it('leaves the placeholder alone otherwise', () => {
    expect(getInCallPlaceholder('dropped')).toBeNull();
    expect(getInCallPlaceholder(null)).toBeNull();
  });
});

describe('sendComposerTextIntoCall', () => {
  it('leaves the send to chat when no call is up', () => {
    const onSent = vi.fn();
    expect(sendComposerTextIntoCall('hi', onSent)).toBe(false);
    expect(sendText).not.toHaveBeenCalled();
    expect(onSent).not.toHaveBeenCalled();
  });

  it('owns the send while connecting, without sending, so the text waits in the field', () => {
    useRealtimeVoiceStore.setState({ phase: 'connecting' });
    const onSent = vi.fn();
    expect(sendComposerTextIntoCall('hi', onSent)).toBe(true);
    expect(sendText).not.toHaveBeenCalled();
    expect(onSent).not.toHaveBeenCalled();
  });

  it('owns the send of a blank field on a live call without sending', () => {
    useRealtimeVoiceStore.setState({ phase: 'connected' });
    const onSent = vi.fn();
    expect(sendComposerTextIntoCall('   ', onSent)).toBe(true);
    expect(sendText).not.toHaveBeenCalled();
    expect(onSent).not.toHaveBeenCalled();
  });

  it('sends the text into a live call and clears the field', () => {
    useRealtimeVoiceStore.setState({ phase: 'connected' });
    const onSent = vi.fn();
    expect(sendComposerTextIntoCall('hello there', onSent)).toBe(true);
    expect(sendText).toHaveBeenCalledWith('hello there');
    expect(onSent).toHaveBeenCalledTimes(1);
  });

  it('falls through to chat when the call refuses the text', () => {
    useRealtimeVoiceStore.setState({ phase: 'connected' });
    sendText.mockReturnValue(false);
    const onSent = vi.fn();
    expect(sendComposerTextIntoCall('hello', onSent)).toBe(false);
    expect(onSent).not.toHaveBeenCalled();
  });
});

describe('useRealtimeCallErrorToast', () => {
  const fail = (message: string, dropped = false) =>
    act(() => {
      useRealtimeVoiceStore.setState({ phase: 'error', errorMessage: message, dropped });
    });

  it('toasts a call error once', () => {
    const { rerender } = renderHook(() => useRealtimeCallErrorToast(true));
    fail('Out of credits');
    rerender();
    expect(h.toastError).toHaveBeenCalledTimes(1);
    expect(h.toastError).toHaveBeenCalledWith('Out of credits');
  });

  it('toasts the same message again after the error clears', () => {
    renderHook(() => useRealtimeCallErrorToast(true));
    fail('Boom');
    act(() => useRealtimeVoiceStore.setState({ ...idle }));
    fail('Boom');
    expect(h.toastError).toHaveBeenCalledTimes(2);
  });

  it('does not toast a dropped call, which the bar shows itself', () => {
    renderHook(() => useRealtimeCallErrorToast(true));
    fail('The call was disconnected.', true);
    expect(h.toastError).not.toHaveBeenCalled();
  });

  it('does not toast when disabled', () => {
    renderHook(() => useRealtimeCallErrorToast(false));
    fail('Out of credits');
    expect(h.toastError).not.toHaveBeenCalled();
  });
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
