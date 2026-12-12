import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { END_REARM_MS, RealtimeVoiceCallBarView, type RealtimeVoiceCallBarViewProps } from './RealtimeVoiceCallBarView';

const appTheme = extendTheme({ ...getThemeConfig() });
const Wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const handlers = {
  onToggleMute: vi.fn(),
  onEnd: vi.fn(),
  onSend: vi.fn(),
  onCallAgain: vi.fn(),
  onDismiss: vi.fn(),
};

const baseProps: RealtimeVoiceCallBarViewProps = {
  kind: 'live',
  liveState: 'listening',
  elapsed: '00:12',
  isMuted: false,
  hasText: false,
  ...handlers,
};

const renderBar = (props: Partial<RealtimeVoiceCallBarViewProps> = {}) =>
  render(<RealtimeVoiceCallBarView {...baseProps} {...props} />, { wrapper: Wrapper });

beforeEach(() => {
  Object.values(handlers).forEach(fn => fn.mockClear());
});

afterEach(() => vi.useRealTimers());

describe('RealtimeVoiceCallBarView', () => {
  it('shows a Connecting label with no clock, a Cancel button and a disabled mute', () => {
    renderBar({ kind: 'connecting', elapsed: '' });
    expect(screen.getByTestId('realtime-voice-call-bar')).toHaveAttribute('data-kind', 'connecting');
    expect(screen.getByTestId('realtime-voice-call-state')).toHaveTextContent('Connecting\u2026');
    expect(screen.queryByTestId('realtime-voice-call-elapsed')).toBeNull();
    expect(screen.getByTestId('realtime-voice-call-end-btn')).toHaveAccessibleName('Cancel');
    expect(screen.getByTestId('realtime-voice-call-mute-btn')).toBeDisabled();
  });

  it.each([
    ['listening', 'Listening'],
    ['speaking', 'Speaking'],
    ['muted', 'Muted'],
  ] as const)('labels the live %s state', (liveState, label) => {
    renderBar({ liveState });
    expect(screen.getByTestId('realtime-voice-call-state')).toHaveTextContent(label);
    expect(screen.getByTestId('realtime-voice-bar-orb')).toHaveAttribute('data-state', liveState);
  });

  it('spaces mute and end 12px apart on phones', () => {
    renderBar({ isMobile: true });
    expect(screen.getByTestId('realtime-voice-call-actions')).toHaveStyle({ gap: '12px' });
  });

  it('shows the elapsed time while live', () => {
    renderBar();
    expect(screen.getByTestId('realtime-voice-call-elapsed')).toHaveTextContent('00:12');
  });

  it('toggles mute and reflects the muted state', () => {
    const { rerender } = renderBar();
    expect(screen.getByTestId('realtime-voice-call-mute-btn')).toHaveAccessibleName('Mute');
    fireEvent.click(screen.getByTestId('realtime-voice-call-mute-btn'));
    expect(handlers.onToggleMute).toHaveBeenCalledTimes(1);

    rerender(<RealtimeVoiceCallBarView {...baseProps} isMuted liveState="muted" />);
    expect(screen.getByTestId('realtime-voice-call-mute-btn')).toHaveAccessibleName('Unmute');
    expect(screen.getByTestId('realtime-voice-call-mute-btn')).toHaveAttribute('aria-pressed', 'true');
  });

  it('ends the call from the End button', () => {
    renderBar();
    expect(screen.getByTestId('realtime-voice-call-end-btn')).toHaveAccessibleName('End call');
    fireEvent.click(screen.getByTestId('realtime-voice-call-end-btn'));
    expect(handlers.onEnd).toHaveBeenCalledTimes(1);
  });

  it('swaps End for Send while there is text, and Send does not end the call', () => {
    renderBar({ hasText: true });
    expect(screen.queryByTestId('realtime-voice-call-end-btn')).toBeNull();
    fireEvent.click(screen.getByTestId('realtime-voice-call-send-btn'));
    expect(handlers.onSend).toHaveBeenCalledTimes(1);
    expect(handlers.onEnd).not.toHaveBeenCalled();
  });

  it('keeps End while connecting even with text in the field', () => {
    renderBar({ kind: 'connecting', elapsed: '', hasText: true });
    expect(screen.queryByTestId('realtime-voice-call-send-btn')).toBeNull();
    expect(screen.getByTestId('realtime-voice-call-end-btn')).toBeInTheDocument();
  });

  it('ignores an End click during the re-arm window after the text is sent, then accepts it', () => {
    vi.useFakeTimers();
    const { rerender } = renderBar({ hasText: true });
    rerender(<RealtimeVoiceCallBarView {...baseProps} hasText={false} />);

    fireEvent.click(screen.getByTestId('realtime-voice-call-end-btn'));
    expect(handlers.onEnd).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(END_REARM_MS);
    });
    fireEvent.click(screen.getByTestId('realtime-voice-call-end-btn'));
    expect(handlers.onEnd).toHaveBeenCalledTimes(1);
  });

  it('shows the time the call lasted when dropped, with Call again and Dismiss', () => {
    renderBar({ kind: 'dropped', elapsed: '02:14' });
    expect(screen.getByTestId('realtime-voice-call-bar')).toHaveAttribute('data-kind', 'dropped');
    expect(screen.getByTestId('realtime-voice-call-state')).toHaveTextContent('Call dropped');
    expect(screen.getByTestId('realtime-voice-call-elapsed')).toHaveTextContent('Disconnected after 02:14');
    expect(screen.queryByTestId('realtime-voice-call-mute-btn')).toBeNull();
    expect(screen.queryByTestId('realtime-voice-call-end-btn')).toBeNull();

    fireEvent.click(screen.getByTestId('realtime-voice-call-again-btn'));
    expect(handlers.onCallAgain).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('realtime-voice-call-dismiss-btn'));
    expect(handlers.onDismiss).toHaveBeenCalledTimes(1);
  });

  it('says only Disconnected when a dropped call has no time', () => {
    renderBar({ kind: 'dropped', elapsed: '' });
    expect(screen.getByTestId('realtime-voice-call-elapsed')).toHaveTextContent(/^Disconnected$/);
  });
});
