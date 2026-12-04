import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { END_REARM_MS, VoiceCallBar, type VoiceCallBarProps } from './VoiceCallBar';

const appTheme = extendTheme({ ...getThemeConfig() });

let props: VoiceCallBarProps;
const bar = (over: Partial<VoiceCallBarProps> = {}) => {
  props = { ...props, ...over };
  return (
    <CssVarsProvider theme={appTheme}>
      <VoiceCallBar {...props} />
    </CssVarsProvider>
  );
};
const renderBar = (over: Partial<VoiceCallBarProps> = {}) => render(bar(over));

beforeEach(() => {
  vi.useFakeTimers();
  props = {
    kind: 'live',
    liveState: 'listening',
    elapsed: '00:05',
    modelName: 'Claude',
    isMuted: false,
    hasText: false,
    compact: false,
    onToggleMute: vi.fn(),
    onEnd: vi.fn(),
    onSend: vi.fn(),
    onCallAgain: vi.fn(),
    onDismiss: vi.fn(),
  };
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('VoiceCallBar', () => {
  it('live with an empty field: one End button', () => {
    renderBar({ kind: 'live', hasText: false });
    fireEvent.click(screen.getByTestId('voice-call-end-btn'));
    expect(props.onEnd).toHaveBeenCalledOnce();
    expect(screen.getByTestId('voice-call-end-btn')).toHaveAttribute('aria-label', 'End call');
    expect(screen.queryByTestId('voice-call-send-btn')).toBeNull();
  });

  it('with text the same slot is Send', () => {
    renderBar({ kind: 'live', hasText: true });
    fireEvent.click(screen.getByTestId('voice-call-send-btn'));
    expect(props.onSend).toHaveBeenCalledOnce();
    expect(screen.queryByTestId('voice-call-end-btn')).toBeNull();
  });

  it('End ignores clicks for END_REARM_MS after Send turns back into it', () => {
    const { rerender } = renderBar({ kind: 'live', hasText: true });
    rerender(bar({ kind: 'live', hasText: false }));
    fireEvent.click(screen.getByTestId('voice-call-end-btn'));
    expect(props.onEnd).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(END_REARM_MS);
    });
    fireEvent.click(screen.getByTestId('voice-call-end-btn'));
    expect(props.onEnd).toHaveBeenCalledOnce();
  });

  it('a re-arm cut short by typing again never blocks Cancel or Give up', () => {
    const { rerender } = renderBar({ kind: 'live', hasText: true });
    rerender(bar({ kind: 'live', hasText: false }));
    rerender(bar({ kind: 'live', hasText: true }));
    rerender(bar({ kind: 'reconnecting', hasText: true }));
    fireEvent.click(screen.getByTestId('voice-call-end-btn'));
    expect(props.onEnd).toHaveBeenCalledOnce();
  });

  it('re-arm never blocks the End shown while connecting', () => {
    const { rerender } = renderBar({ kind: 'live', hasText: true });
    rerender(bar({ kind: 'live', hasText: false }));
    rerender(bar({ kind: 'connecting', hasText: false }));
    fireEvent.click(screen.getByTestId('voice-call-end-btn'));
    expect(props.onEnd).toHaveBeenCalledOnce();
  });

  it('labels the live state and shows elapsed time', () => {
    renderBar({ kind: 'live', liveState: 'thinking', elapsed: '02:14' });
    expect(screen.getByTestId('voice-call-state')).toHaveTextContent('Thinking');
    expect(screen.getByTestId('voice-call-elapsed')).toHaveTextContent('02:14');
  });

  it('muted: Muted label and a pressed Unmute toggle', () => {
    renderBar({ kind: 'live', liveState: 'muted', isMuted: true });
    expect(screen.getByTestId('voice-call-state')).toHaveTextContent('Muted');
    const mute = screen.getByTestId('voice-call-mute-btn');
    expect(mute).toHaveAttribute('aria-pressed', 'true');
    expect(mute).toHaveAttribute('aria-label', 'Unmute');
  });

  it('connecting: no time, mute disabled, the red button cancels', () => {
    renderBar({ kind: 'connecting' });
    expect(screen.getByTestId('voice-call-state')).toHaveTextContent('Connecting\u2026');
    expect(screen.queryByTestId('voice-call-elapsed')).toBeNull();
    expect(screen.getByTestId('voice-call-mute-btn')).toBeDisabled();
    expect(screen.getByTestId('voice-call-end-btn')).toHaveAttribute('aria-label', 'Cancel');
  });

  it('reconnecting: time holds with a suffix, dropped on compact', () => {
    renderBar({ kind: 'reconnecting', elapsed: '02:14' });
    expect(screen.getByTestId('voice-call-elapsed')).toHaveTextContent('02:14 \u00b7 connection lost');
    expect(screen.getByTestId('voice-call-end-btn')).toHaveAttribute('aria-label', 'Give up and end the call');
    cleanup();
    renderBar({ kind: 'reconnecting', elapsed: '02:14', compact: true });
    expect(screen.getByTestId('voice-call-elapsed')).toHaveTextContent(/^02:14$/);
  });

  it('dropped: Call again and Dismiss, no mute or end', () => {
    renderBar({ kind: 'dropped', elapsed: '02:14' });
    expect(screen.getByTestId('voice-call-state')).toHaveTextContent('Call dropped');
    expect(screen.getByTestId('voice-call-elapsed')).toHaveTextContent("Couldn't reconnect after 02:14");
    fireEvent.click(screen.getByTestId('voice-call-again-btn'));
    fireEvent.click(screen.getByTestId('voice-call-dismiss-btn'));
    expect(props.onCallAgain).toHaveBeenCalledOnce();
    expect(props.onDismiss).toHaveBeenCalledOnce();
    expect(screen.queryByTestId('voice-call-mute-btn')).toBeNull();
    expect(screen.queryByTestId('voice-call-end-btn')).toBeNull();
  });

  it('dropped before it ever connected: no "after" suffix', () => {
    renderBar({ kind: 'dropped', elapsed: '' });
    expect(screen.getByTestId('voice-call-elapsed').textContent).toBe("Couldn't reconnect");
  });

  it('reconnecting with no elapsed time shows only the suffix', () => {
    renderBar({ kind: 'reconnecting', elapsed: '' });
    expect(screen.getByTestId('voice-call-elapsed').textContent).toBe('connection lost');
  });
});
