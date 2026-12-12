import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { RealtimeVoiceSheet, type RealtimeVoiceSheetProps } from './RealtimeVoiceSheet';
import { REALTIME_VOICES } from './realtimeVoices';

class FakeAudio {
  static instances: FakeAudio[] = [];
  listeners: Record<string, Array<() => void>> = {};
  pause = vi.fn();
  play = vi.fn(() => Promise.resolve());

  constructor(public src: string) {
    FakeAudio.instances.push(this);
  }

  addEventListener(type: string, fn: () => void) {
    (this.listeners[type] ??= []).push(fn);
  }

  fire(type: string) {
    this.listeners[type]?.forEach(fn => fn());
  }
}

const appTheme = extendTheme({ ...getThemeConfig() });
const Wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const handlers = {
  onSelect: vi.fn(),
  onClose: vi.fn(),
  onSamplePlaying: vi.fn(),
};

const [DEFAULT_VOICE, SARAH, RIVER] = REALTIME_VOICES;

const baseProps: RealtimeVoiceSheetProps = {
  open: true,
  voices: REALTIME_VOICES,
  selectedId: null,
  ...handlers,
};

const renderSheet = (props: Partial<RealtimeVoiceSheetProps> = {}) =>
  render(<RealtimeVoiceSheet {...baseProps} {...props} />, { wrapper: Wrapper });

const card = (id: string | null) => screen.getByTestId(`realtime-voice-option-${id ?? 'default'}`);

beforeEach(() => {
  vi.useFakeTimers();
  FakeAudio.instances = [];
  vi.stubGlobal('Audio', FakeAudio);
  Object.values(handlers).forEach(fn => fn.mockClear());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('RealtimeVoiceSheet', () => {
  it('renders nothing while closed', () => {
    renderSheet({ open: false });
    expect(screen.queryByTestId('realtime-voice-sheet')).toBeNull();
  });

  it('marks the selected voice card as pressed when open', () => {
    renderSheet({ selectedId: SARAH.id });
    expect(card(SARAH.id)).toHaveAttribute('aria-pressed', 'true');
    expect(card(null)).toHaveAttribute('aria-pressed', 'false');
  });

  it('moves the selection to a tapped card and reports it after the settle delay', () => {
    renderSheet();
    expect(card(null)).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(card(RIVER.id));
    expect(card(RIVER.id)).toHaveAttribute('aria-pressed', 'true');
    expect(card(null)).toHaveAttribute('aria-pressed', 'false');
    expect(handlers.onSelect).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(160);
    });
    expect(handlers.onSelect).toHaveBeenCalledTimes(1);
    expect(handlers.onSelect).toHaveBeenCalledWith(RIVER.id);
  });

  it('plays a sample from the active card, and stops it on a second tap', () => {
    renderSheet({ selectedId: SARAH.id });
    fireEvent.click(card(SARAH.id));

    expect(FakeAudio.instances).toHaveLength(1);
    expect(FakeAudio.instances[0].src).toBe(SARAH.sampleUrl);
    expect(FakeAudio.instances[0].play).toHaveBeenCalled();
    expect(handlers.onSamplePlaying).toHaveBeenLastCalledWith(true);
    expect(screen.getByTestId('realtime-voice-sheet-hint')).toHaveTextContent('Playing sample\u2026');

    fireEvent.click(card(SARAH.id));
    expect(FakeAudio.instances[0].pause).toHaveBeenCalled();
    expect(handlers.onSamplePlaying).toHaveBeenLastCalledWith(false);
    expect(screen.getByTestId('realtime-voice-sheet-hint')).not.toHaveTextContent('Playing sample');
  });

  it('stops the sample when it ends', () => {
    renderSheet({ selectedId: SARAH.id });
    fireEvent.click(card(SARAH.id));
    handlers.onSamplePlaying.mockClear();

    act(() => FakeAudio.instances[0].fire('ended'));
    expect(handlers.onSamplePlaying).toHaveBeenCalledWith(false);
    expect(screen.getByTestId('realtime-voice-sheet-hint')).not.toHaveTextContent('Playing sample');
  });

  it('creates no audio when the active Default card is tapped', () => {
    renderSheet({ selectedId: DEFAULT_VOICE.id });
    fireEvent.click(card(null));
    expect(FakeAudio.instances).toHaveLength(0);
    expect(handlers.onSamplePlaying).not.toHaveBeenCalledWith(true);
  });

  it('says a voice speaks from the next call when it differs from the call voice', () => {
    renderSheet({ selectedId: SARAH.id, callVoiceId: null });
    expect(screen.getByTestId('realtime-voice-sheet-hint')).toHaveTextContent('Sarah speaks from your next call');
  });

  it('says a voice speaks from the next reply when the call can move to it', () => {
    const switchesMidCall = vi.fn((id: string | null) => id === SARAH.id);
    renderSheet({ selectedId: SARAH.id, callVoiceId: null, switchesMidCall });
    const hint = screen.getByTestId('realtime-voice-sheet-hint');
    expect(hint).toHaveTextContent('Sarah speaks from the next reply');
    expect(hint).not.toHaveTextContent('next call');
    expect(switchesMidCall).toHaveBeenCalledWith(SARAH.id);
  });

  it('omits the next-call hint without a call or when the voices match', () => {
    const { rerender } = renderSheet({ selectedId: SARAH.id, callVoiceId: undefined });
    expect(screen.getByTestId('realtime-voice-sheet-hint')).not.toHaveTextContent('speaks from your next call');

    rerender(<RealtimeVoiceSheet {...baseProps} selectedId={SARAH.id} callVoiceId={SARAH.id} />);
    expect(screen.getByTestId('realtime-voice-sheet-hint')).not.toHaveTextContent('speaks from your next call');
  });

  it('closes from the close button, the scrim and Escape', () => {
    renderSheet();
    fireEvent.click(screen.getByTestId('realtime-voice-sheet-close-btn'));
    fireEvent.click(screen.getByTestId('realtime-voice-sheet-scrim'));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(handlers.onClose).toHaveBeenCalledTimes(3);
  });

  it('stops a playing sample and leaves the document when closed from outside', () => {
    const { rerender } = renderSheet({ selectedId: SARAH.id });
    fireEvent.click(card(SARAH.id));
    handlers.onSamplePlaying.mockClear();

    rerender(<RealtimeVoiceSheet {...baseProps} selectedId={SARAH.id} open={false} />);
    expect(handlers.onSamplePlaying).toHaveBeenCalledWith(false);
    expect(FakeAudio.instances[0].pause).toHaveBeenCalled();
    expect(screen.getByTestId('realtime-voice-sheet')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(320);
    });
    expect(screen.queryByTestId('realtime-voice-sheet')).toBeNull();
  });
});
