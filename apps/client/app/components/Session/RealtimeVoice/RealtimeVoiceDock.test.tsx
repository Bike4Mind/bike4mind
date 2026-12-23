import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({
  post: vi.fn(),
  put: vi.fn(),
  setCurrentUser: vi.fn(),
  user: { current: null as { id: string; preferredRealtimeVoice: string | null } | null },
  startSession: vi.fn(),
  startCall: vi.fn(),
  enabled: { current: true },
  mobile: { current: true },
  voices: { current: null as null | readonly RealtimeVoiceOption[] },
}));

vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post: h.post, put: h.put } }));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: { getState: () => ({ currentUser: h.user.current, setCurrentUser: h.setCurrentUser }) },
}));
vi.mock('@elevenlabs/client', () => ({ Conversation: { startSession: h.startSession } }));
vi.mock('./callCues', () => ({
  primeCallCues: vi.fn(),
  playReadyCue: vi.fn(),
  playEndCue: vi.fn(),
  releaseCallCues: vi.fn(),
}));
vi.mock('@client/app/hooks/data/settings', () => ({ useGetSettingsValue: () => h.enabled.current }));
vi.mock('@client/app/hooks/useIsMobile', () => ({ useIsMobile: () => h.mobile.current }));
vi.mock('./useStartRealtimeCall', () => ({
  useStartRealtimeCall: () => ({ startCall: h.startCall, creditsModal: null }),
}));
vi.mock('./RealtimeVoiceGlow', () => ({ RealtimeVoiceGlow: () => <div data-testid="realtime-voice-glow" /> }));
vi.mock('./useRealtimeVoices', () => ({ useRealtimeVoices: () => h.voices.current }));

import { CALL_DOCK_ATTR } from './callBarState';
import { RealtimeVoiceDock, resetRealtimeVoiceSaves } from './RealtimeVoiceDock';
import { DOCK_EXIT_MS } from './RealtimeVoiceDockView';
import { DEFAULT_REALTIME_VOICES, useRealtimeVoicePreference, type RealtimeVoiceOption } from './realtimeVoices';
import { useRealtimeVoiceStore } from './useRealtimeVoice';

const appTheme = extendTheme({ ...getThemeConfig() });
const Wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const renderDock = () => render(<RealtimeVoiceDock />, { wrapper: Wrapper });
const setCall = (state: Partial<ReturnType<typeof useRealtimeVoiceStore.getState>>) =>
  act(() => {
    useRealtimeVoiceStore.setState(state);
  });

const IDLE = {
  phase: 'idle',
  mode: null,
  muted: false,
  agentMuted: false,
  dropped: false,
  droppedSessionId: null,
  connectedAt: null,
  errorMessage: null,
  canPickVoice: false,
  callVoiceId: null,
} as const;

beforeEach(() => {
  h.enabled.current = true;
  h.mobile.current = true;
  h.voices.current = DEFAULT_REALTIME_VOICES;
  h.startCall.mockClear();
  h.setCurrentUser.mockClear();
  h.put.mockReset();
  h.put.mockResolvedValue({ data: { id: 'u-1', preferredRealtimeVoice: null } });
  h.user.current = { id: 'u-1', preferredRealtimeVoice: null };
  resetRealtimeVoiceSaves();
  useRealtimeVoiceStore.setState(IDLE);
});

afterEach(() => {
  vi.useRealTimers();
  document.documentElement.removeAttribute(CALL_DOCK_ATTR);
});

describe('RealtimeVoiceDock', () => {
  it('renders nothing when the setting is off', () => {
    h.enabled.current = false;
    useRealtimeVoiceStore.setState({ phase: 'connecting' });
    renderDock();
    expect(screen.queryByTestId('realtime-voice-dock')).toBeNull();
  });

  it('renders nothing when not on a phone', () => {
    h.mobile.current = false;
    useRealtimeVoiceStore.setState({ phase: 'connecting' });
    renderDock();
    expect(screen.queryByTestId('realtime-voice-dock')).toBeNull();
  });

  it('renders nothing while no call is running', () => {
    renderDock();
    expect(screen.queryByTestId('realtime-voice-dock')).toBeNull();
    expect(document.documentElement).not.toHaveAttribute(CALL_DOCK_ATTR);
  });

  it('leaves the composer in place while the call connects', () => {
    useRealtimeVoiceStore.setState({ phase: 'connecting' });
    renderDock();
    expect(screen.queryByTestId('realtime-voice-dock')).toBeNull();
    expect(document.documentElement).not.toHaveAttribute(CALL_DOCK_ATTR);
  });

  it('shows the dock in the body and flags the html element once connected', () => {
    useRealtimeVoiceStore.setState({ phase: 'connected', connectedAt: Date.now() });
    renderDock();
    expect(document.body).toContainElement(screen.getByTestId('realtime-voice-dock'));
    expect(document.documentElement).toHaveAttribute(CALL_DOCK_ATTR);
  });

  it.each([
    ['speaking', false, 'speaking'],
    ['listening', true, 'muted'],
    ['speaking', true, 'speaking'],
    ['listening', false, 'listening'],
    [null, false, 'listening'],
  ] as const)('maps connected mode %s with mic muted %s to the %s state', (mode, muted, state) => {
    useRealtimeVoiceStore.setState({ phase: 'connected', mode, muted, connectedAt: Date.now() });
    renderDock();
    expect(screen.getByTestId('realtime-voice-dock')).toHaveAttribute('data-state', state);
  });

  it('plays the closing transition when the call ends, then unmounts', () => {
    vi.useFakeTimers();
    useRealtimeVoiceStore.setState({ phase: 'connected', mode: 'speaking', connectedAt: Date.now() });
    renderDock();
    expect(document.documentElement).toHaveAttribute(CALL_DOCK_ATTR);

    setCall({ phase: 'idle', mode: null, connectedAt: null });
    expect(screen.getByTestId('realtime-voice-dock')).toHaveAttribute('data-open', 'false');
    expect(document.documentElement).not.toHaveAttribute(CALL_DOCK_ATTR);
    expect(screen.getByTestId('realtime-voice-dock')).toHaveAttribute('data-state', 'speaking');

    act(() => {
      vi.advanceTimersByTime(DOCK_EXIT_MS);
    });
    expect(screen.queryByTestId('realtime-voice-dock')).toBeNull();
  });

  describe('dropped call', () => {
    beforeEach(() => {
      useRealtimeVoiceStore.setState({
        phase: 'error',
        dropped: true,
        droppedSessionId: 'nb-1',
        connectedAt: 1,
      });
    });

    it('shows the dropped state and calls again through startCall', () => {
      renderDock();
      expect(screen.getByTestId('realtime-voice-dock')).toHaveAttribute('data-state', 'dropped');
      fireEvent.click(screen.getByTestId('realtime-voice-dock-again-btn'));
      expect(h.startCall).toHaveBeenCalledTimes(1);
    });

    it('clears the dropped flag from the close button', () => {
      renderDock();
      fireEvent.click(screen.getByTestId('realtime-voice-dock-dismiss-btn'));
      expect(useRealtimeVoiceStore.getState()).toMatchObject({ dropped: false, droppedSessionId: null });
    });
  });

  it('moves the live call to the voice the picker rests on, skipping ones swiped past', () => {
    vi.useFakeTimers();
    const real = useRealtimeVoiceStore.getState();
    const switchVoice = vi.fn(() => true);
    useRealtimeVoiceStore.setState({ phase: 'connected', connectedAt: Date.now(), canPickVoice: true, switchVoice });
    renderDock();
    fireEvent.click(screen.getByTestId('realtime-voice-dock-settings-btn'));
    const [, sarah, river] = DEFAULT_REALTIME_VOICES;
    const pick = (id: string | null, restMs: number) => {
      fireEvent.click(screen.getByTestId(`realtime-voice-option-${id}`));
      act(() => {
        vi.advanceTimersByTime(restMs);
      });
    };

    pick(sarah.id, 600);
    pick(river.id, 1200);
    expect(switchVoice).toHaveBeenCalledTimes(1);
    expect(switchVoice).toHaveBeenLastCalledWith(river.id);

    pick(sarah.id, 600);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(switchVoice).toHaveBeenCalledTimes(2);
    expect(switchVoice).toHaveBeenLastCalledWith(sarah.id);
    act(() => {
      vi.advanceTimersByTime(1200);
    });
    expect(switchVoice).toHaveBeenCalledTimes(2);

    act(() => {
      useRealtimeVoiceStore.setState({ switchVoice: real.switchVoice });
      useRealtimeVoicePreference.getState().setVoiceId(null);
    });
  });

  describe('saving the pick', () => {
    const [, sarah, river] = DEFAULT_REALTIME_VOICES;
    const PUT_URL = '/api/users/u-1/update';
    let switchVoice: ReturnType<typeof vi.fn>;
    let real: ReturnType<typeof useRealtimeVoiceStore.getState>;

    beforeEach(() => {
      vi.useFakeTimers();
      real = useRealtimeVoiceStore.getState();
      switchVoice = vi.fn(() => true);
      useRealtimeVoiceStore.setState({ phase: 'connected', connectedAt: Date.now(), canPickVoice: true, switchVoice });
      renderDock();
      fireEvent.click(screen.getByTestId('realtime-voice-dock-settings-btn'));
    });

    afterEach(() => {
      act(() => {
        useRealtimeVoiceStore.setState({ switchVoice: real.switchVoice });
        useRealtimeVoicePreference.getState().setVoiceId(null);
      });
    });

    const rest = async (id: string | null, restMs: number) => {
      fireEvent.click(screen.getByTestId(`realtime-voice-option-${id ?? 'default'}`));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(restMs);
      });
    };

    it('saves the voice the picker rests on, not the cards swiped past', async () => {
      await rest(sarah.id, 600);
      await rest(river.id, 1200);

      expect(h.put).toHaveBeenCalledTimes(1);
      expect(h.put).toHaveBeenCalledWith(PUT_URL, { preferredRealtimeVoice: river.id });
      expect(h.setCurrentUser).toHaveBeenCalledWith({ id: 'u-1', preferredRealtimeVoice: null });
    });

    it('saves the pick as the picker closes, without waiting out the rest', async () => {
      await rest(sarah.id, 600);
      expect(h.put).not.toHaveBeenCalled();

      await act(async () => {
        fireEvent.keyDown(window, { key: 'Escape' });
      });

      expect(h.put).toHaveBeenCalledTimes(1);
      expect(h.put).toHaveBeenCalledWith(PUT_URL, { preferredRealtimeVoice: sarah.id });
    });

    it('saves the agent voice as null', async () => {
      h.user.current = { id: 'u-1', preferredRealtimeVoice: sarah.id };
      await rest(sarah.id, 600);
      await rest(null, 1200);

      expect(h.put).toHaveBeenCalledWith(PUT_URL, { preferredRealtimeVoice: null });
    });

    it('does not save a voice that is already the saved one', async () => {
      h.user.current = { id: 'u-1', preferredRealtimeVoice: sarah.id };
      await rest(sarah.id, 1200);

      expect(switchVoice).toHaveBeenCalledWith(sarah.id);
      expect(h.put).not.toHaveBeenCalled();
    });

    it('saves nothing when the call refuses the voice', async () => {
      switchVoice.mockReturnValue(false);

      await rest(sarah.id, 1200);

      expect(switchVoice).toHaveBeenCalledWith(sarah.id);
      expect(h.put).not.toHaveBeenCalled();
    });

    it('saves a second pick made before the first save lands, and keeps the second as the user', async () => {
      let landFirst!: (value: unknown) => void;
      h.put.mockImplementationOnce(() => new Promise(resolve => (landFirst = resolve)));
      h.put.mockResolvedValueOnce({ data: { id: 'u-1', preferredRealtimeVoice: null, from: 'second' } });

      await rest(sarah.id, 1200);
      await rest(null, 1200);

      expect(h.put).toHaveBeenCalledTimes(2);
      expect(h.put).toHaveBeenNthCalledWith(1, PUT_URL, { preferredRealtimeVoice: sarah.id });
      expect(h.put).toHaveBeenNthCalledWith(2, PUT_URL, { preferredRealtimeVoice: null });

      await act(async () => {
        landFirst({ data: { id: 'u-1', preferredRealtimeVoice: sarah.id, from: 'first' } });
      });

      expect(h.setCurrentUser).toHaveBeenCalledTimes(1);
      expect(h.setCurrentUser).toHaveBeenCalledWith({ id: 'u-1', preferredRealtimeVoice: null, from: 'second' });
    });

    it('ignores a response that lands after a newer pick was answered', async () => {
      const lands: Array<(value: unknown) => void> = [];
      h.put.mockImplementation(() => new Promise(resolve => lands.push(resolve)));

      await rest(sarah.id, 1200);
      await rest(river.id, 1200);
      expect(lands).toHaveLength(2);

      await act(async () => {
        lands[1]({ data: { id: 'u-1', from: 'second' } });
      });
      await act(async () => {
        lands[0]({ data: { id: 'u-1', from: 'first' } });
      });

      expect(h.setCurrentUser).toHaveBeenCalledTimes(1);
      expect(h.setCurrentUser).toHaveBeenCalledWith({ id: 'u-1', from: 'second' });
    });

    it('saves the same pick again after its save was rejected', async () => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      h.put.mockRejectedValueOnce(new Error('offline'));
      await rest(sarah.id, 1200);
      expect(h.put).toHaveBeenCalledTimes(1);

      await act(async () => {
        fireEvent.keyDown(window, { key: 'Escape' });
      });

      expect(h.put).toHaveBeenCalledTimes(2);
      expect(h.put).toHaveBeenLastCalledWith(PUT_URL, { preferredRealtimeVoice: sarah.id });
      expect(h.setCurrentUser).toHaveBeenCalledTimes(1);
      logged.mockRestore();
    });

    it('still moves the call when the save is rejected', async () => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      h.put.mockRejectedValue(new Error('offline'));

      await rest(sarah.id, 1200);

      expect(switchVoice).toHaveBeenCalledWith(sarah.id);
      expect(h.put).toHaveBeenCalledTimes(1);
      expect(h.setCurrentUser).not.toHaveBeenCalled();
      expect(logged).toHaveBeenCalled();
      logged.mockRestore();
    });
  });

  it('adds the settings button only when the voice can be picked', () => {
    useRealtimeVoiceStore.setState({ phase: 'connected', connectedAt: Date.now(), canPickVoice: true });
    const { unmount } = renderDock();
    expect(screen.getByTestId('realtime-voice-dock-settings-btn')).toBeInTheDocument();
    unmount();

    useRealtimeVoiceStore.setState({ canPickVoice: false });
    renderDock();
    expect(screen.queryByTestId('realtime-voice-dock-settings-btn')).toBeNull();
  });

  it('offers the voices the server lists, and treats a pick no longer listed as the agent voice', () => {
    const nova: RealtimeVoiceOption = { id: 'nova-id', name: 'Nova', label: 'Nova', description: 'Calm', hue: 300 };
    h.voices.current = [DEFAULT_REALTIME_VOICES[0], nova];
    useRealtimeVoicePreference.getState().setVoiceId(DEFAULT_REALTIME_VOICES[1].id);
    useRealtimeVoiceStore.setState({ phase: 'connected', connectedAt: Date.now(), canPickVoice: true });
    renderDock();
    fireEvent.click(screen.getByTestId('realtime-voice-dock-settings-btn'));

    expect(screen.getByTestId('realtime-voice-option-nova-id')).toBeInTheDocument();
    expect(screen.queryByTestId(`realtime-voice-option-${DEFAULT_REALTIME_VOICES[1].id}`)).toBeNull();
    expect(screen.getByTestId('realtime-voice-option-default')).toHaveAttribute('aria-pressed', 'true');

    act(() => useRealtimeVoicePreference.getState().setVoiceId(null));
  });
});
