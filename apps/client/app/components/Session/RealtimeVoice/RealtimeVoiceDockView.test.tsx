import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { CONTROLS_ARM_MS, RealtimeVoiceDockView, type RealtimeVoiceDockViewProps } from './RealtimeVoiceDockView';
import { REALTIME_VOICES } from './realtimeVoices';

vi.mock('./RealtimeVoiceGlow', () => ({ RealtimeVoiceGlow: () => <div data-testid="realtime-voice-glow" /> }));

const appTheme = extendTheme({ ...getThemeConfig() });
const Wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const handlers = {
  onToggleMic: vi.fn(),
  onToggleAgent: vi.fn(),
  onEnd: vi.fn(),
  onCallAgain: vi.fn(),
  onDismiss: vi.fn(),
};

const baseProps: RealtimeVoiceDockViewProps = {
  visible: true,
  state: 'listening',
  micMuted: false,
  agentMuted: false,
  ...handlers,
};

const voiceProps = {
  options: REALTIME_VOICES,
  selectedId: null,
  onSelect: vi.fn(),
};

const renderDock = (props: Partial<RealtimeVoiceDockViewProps> = {}) =>
  render(<RealtimeVoiceDockView {...baseProps} {...props} />, { wrapper: Wrapper });

const settleToast = () => {
  act(() => {
    vi.advanceTimersByTime(3000);
  });
  act(() => {
    vi.advanceTimersByTime(3000);
  });
};

const arm = () =>
  act(() => {
    vi.advanceTimersByTime(CONTROLS_ARM_MS);
  });

beforeEach(() => {
  vi.useFakeTimers();
  Object.values(handlers).forEach(fn => fn.mockClear());
  voiceProps.onSelect.mockClear();
});

afterEach(() => vi.useRealTimers());

describe('RealtimeVoiceDockView', () => {
  it('carries the open flag and state on the root', () => {
    const { rerender } = renderDock({ state: 'speaking' });
    expect(screen.getByTestId('realtime-voice-dock')).toHaveAttribute('data-open', 'true');
    expect(screen.getByTestId('realtime-voice-dock')).toHaveAttribute('data-state', 'speaking');

    rerender(<RealtimeVoiceDockView {...baseProps} visible={false} state="speaking" />);
    expect(screen.getByTestId('realtime-voice-dock')).toHaveAttribute('data-open', 'false');
  });

  it.each(['listening', 'speaking', 'muted', 'dropped'] as const)('carries the %s state', state => {
    renderDock({ state });
    expect(screen.getByTestId('realtime-voice-dock')).toHaveAttribute('data-state', state);
  });

  it('disables the mic and agent buttons and offers Cancel while connecting', () => {
    const { rerender } = renderDock({ state: 'connecting' });
    expect(screen.getByTestId('realtime-voice-dock-mic-btn')).toBeDisabled();
    expect(screen.getByTestId('realtime-voice-dock-agent-btn')).toBeDisabled();
    expect(screen.getByTestId('realtime-voice-dock-end-btn')).toHaveAccessibleName('Cancel');

    rerender(<RealtimeVoiceDockView {...baseProps} />);
    expect(screen.getByTestId('realtime-voice-dock-mic-btn')).toBeEnabled();
    expect(screen.getByTestId('realtime-voice-dock-agent-btn')).toBeEnabled();
    expect(screen.getByTestId('realtime-voice-dock-end-btn')).toHaveAccessibleName('End call');
  });

  it('calls the mic, agent and end handlers', () => {
    renderDock();
    fireEvent.click(screen.getByTestId('realtime-voice-dock-mic-btn'));
    fireEvent.click(screen.getByTestId('realtime-voice-dock-agent-btn'));
    fireEvent.click(screen.getByTestId('realtime-voice-dock-end-btn'));
    expect(handlers.onToggleMic).toHaveBeenCalledTimes(1);
    expect(handlers.onToggleAgent).toHaveBeenCalledTimes(1);
    expect(handlers.onEnd).toHaveBeenCalledTimes(1);
  });

  it('reflects the mic and agent mute in aria-pressed', () => {
    const { rerender } = renderDock();
    expect(screen.getByTestId('realtime-voice-dock-mic-btn')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('realtime-voice-dock-agent-btn')).toHaveAttribute('aria-pressed', 'false');

    rerender(<RealtimeVoiceDockView {...baseProps} micMuted agentMuted />);
    expect(screen.getByTestId('realtime-voice-dock-mic-btn')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('realtime-voice-dock-agent-btn')).toHaveAttribute('aria-pressed', 'true');
  });

  it('ignores pointer events on the controls until the arming delay has passed', () => {
    renderDock();
    expect(screen.getByTestId('realtime-voice-dock-controls')).toHaveStyle({ pointerEvents: 'none' });

    act(() => {
      vi.advanceTimersByTime(CONTROLS_ARM_MS - 1);
    });
    expect(screen.getByTestId('realtime-voice-dock-controls')).toHaveStyle({ pointerEvents: 'none' });

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getByTestId('realtime-voice-dock-controls')).toHaveStyle({ pointerEvents: 'auto' });
  });

  it('offers Call again and close on a dropped call', () => {
    renderDock({ state: 'dropped' });
    fireEvent.click(screen.getByTestId('realtime-voice-dock-again-btn'));
    fireEvent.click(screen.getByTestId('realtime-voice-dock-dismiss-btn'));
    expect(handlers.onCallAgain).toHaveBeenCalledTimes(1);
    expect(handlers.onDismiss).toHaveBeenCalledTimes(1);
  });

  describe('agent mute toast', () => {
    it('shows no toast on first render even when the agent is already muted', () => {
      renderDock({ agentMuted: true });
      expect(screen.queryByTestId('realtime-voice-dock-toast')).toBeNull();
    });

    it('toasts when the caller mutes and unmutes the agent, then removes it', () => {
      const { rerender } = renderDock();
      rerender(<RealtimeVoiceDockView {...baseProps} agentMuted />);
      expect(screen.getByTestId('realtime-voice-dock-toast')).toHaveTextContent('muted');

      settleToast();
      expect(screen.queryByTestId('realtime-voice-dock-toast')).toBeNull();

      rerender(<RealtimeVoiceDockView {...baseProps} agentMuted={false} />);
      expect(screen.getByTestId('realtime-voice-dock-toast')).toHaveTextContent(/on/);

      settleToast();
      expect(screen.queryByTestId('realtime-voice-dock-toast')).toBeNull();
    });

    it('hides a showing toast when the call drops before it would have gone', () => {
      const { rerender } = renderDock();
      rerender(<RealtimeVoiceDockView {...baseProps} agentMuted />);
      expect(screen.getByTestId('realtime-voice-dock-toast')).toBeInTheDocument();

      rerender(<RealtimeVoiceDockView {...baseProps} state="dropped" agentMuted />);
      settleToast();
      expect(screen.queryByTestId('realtime-voice-dock-toast')).toBeNull();
    });

    it('gives no toast when the mute changes while connecting', () => {
      const { rerender } = renderDock({ state: 'connecting', agentMuted: true });
      rerender(<RealtimeVoiceDockView {...baseProps} state="connecting" agentMuted={false} />);
      expect(screen.queryByTestId('realtime-voice-dock-toast')).toBeNull();
    });
  });

  describe('voice settings', () => {
    it('has no settings button without the voice prop', () => {
      renderDock();
      expect(screen.queryByTestId('realtime-voice-dock-settings-btn')).toBeNull();
    });

    it('opens the voice sheet from the settings button and closes it after the exit time', () => {
      renderDock({ voice: voiceProps });
      expect(screen.queryByTestId('realtime-voice-sheet')).toBeNull();
      arm();

      fireEvent.click(screen.getByTestId('realtime-voice-dock-settings-btn'));
      expect(screen.getByTestId('realtime-voice-sheet')).toBeInTheDocument();

      fireEvent.click(screen.getByTestId('realtime-voice-sheet-close-btn'));
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(screen.queryByTestId('realtime-voice-sheet')).toBeNull();
    });
  });
});
