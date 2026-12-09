import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { estimateElevenLabsConversationalCost } from '@bike4mind/voice';
import { MAX_SESSION_SECONDS } from '@bike4mind/server-utils/voice/voiceSessionLimits';
import { getThemeConfig } from '@client/app/utils/themes';

const settings: Record<string, boolean> = { voiceRealtimeEnabled: true, enforceCredits: true };
vi.mock('@client/app/hooks/data/settings', () => ({ useGetSettingsValue: (key: string) => settings[key] }));
const userState: { currentUser: { currentCredits: number } | undefined } = {
  currentUser: { currentCredits: 1_000_000 },
};
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => userState }));
vi.mock('@client/app/components/subscription/CreditsModal', () => ({
  default: ({ open }: { open: boolean }) => (open ? <div data-testid="credits-modal" /> : null),
}));

const storeState = {
  open: false,
  phase: 'idle',
  mode: null as string | null,
  muted: false,
  errorMessage: null as string | null,
  start: vi.fn(),
  end: vi.fn(),
  toggleMute: vi.fn(),
};
vi.mock('./useRealtimeVoice', () => ({
  useRealtimeVoiceStore: (selector: (s: typeof storeState) => unknown) => selector(storeState),
  getRealtimeCallVolume: () => 0,
}));

import RealtimeVoiceButton from './RealtimeVoiceButton';

const appTheme = extendTheme({ ...getThemeConfig() });
const renderButton = (currentSessionId: string | null = 'nb-1') =>
  render(
    <CssVarsProvider theme={appTheme}>
      <RealtimeVoiceButton currentSessionId={currentSessionId} />
    </CssVarsProvider>
  );

describe('RealtimeVoiceButton', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(storeState, { open: false, phase: 'idle', mode: null, muted: false, errorMessage: null });
    settings.voiceRealtimeEnabled = true;
    settings.enforceCredits = true;
    userState.currentUser = { currentCredits: 1_000_000 };
  });

  it('renders nothing while realtime voice is off', () => {
    settings.voiceRealtimeEnabled = false;
    renderButton();
    expect(screen.queryByTestId('realtime-voice-btn')).toBeNull();
  });

  it('starts a call on the open notebook, priced as the server bills it', () => {
    renderButton();

    const perMinute = estimateElevenLabsConversationalCost(60).creditsToReserve;
    const button = screen.getByTestId('realtime-voice-btn');
    expect(button).toHaveAccessibleName('Voice call');
    expect(button).toHaveAccessibleDescription(
      `About ${perMinute.toLocaleString('en-US')} credits/min, billed by the second`
    );

    fireEvent.click(button);
    expect(storeState.start).toHaveBeenCalledWith('nb-1');
  });

  it('starts a call with no notebook when none is open', () => {
    renderButton(null);
    fireEvent.click(screen.getByTestId('realtime-voice-btn'));
    expect(storeState.start).toHaveBeenCalledWith(undefined);
  });

  it('offers credits and starts no call when the balance is below the hold', () => {
    const hold = estimateElevenLabsConversationalCost(MAX_SESSION_SECONDS).creditsToReserve;
    userState.currentUser = { currentCredits: hold - 1 };
    renderButton();

    const button = screen.getByTestId('realtime-voice-btn');
    expect(button).toHaveAccessibleDescription(
      `Voice calls need ${hold.toLocaleString('en-US')} credits to start. Unused credits are refunded.`
    );
    fireEvent.click(button);
    expect(storeState.start).not.toHaveBeenCalled();
    expect(screen.getByTestId('credits-modal')).toBeInTheDocument();
  });

  it('does not gate on the balance when credits are not enforced', () => {
    settings.enforceCredits = false;
    userState.currentUser = { currentCredits: 0 };
    renderButton();
    fireEvent.click(screen.getByTestId('realtime-voice-btn'));
    expect(storeState.start).toHaveBeenCalledWith('nb-1');
  });

  describe('call screen', () => {
    it('stays closed until a call opens it', () => {
      renderButton();
      expect(screen.queryByTestId('realtime-voice-call-screen')).toBeNull();
    });

    it('shows the connecting pill and no call controls while connecting', () => {
      Object.assign(storeState, { open: true, phase: 'connecting' });
      renderButton();

      expect(screen.getByTestId('realtime-voice-connecting')).toHaveTextContent('Connecting\u2026');
      expect(screen.queryByTestId('realtime-voice-end-btn')).toBeNull();
    });

    it.each([
      ['listening', false, 'Listening'],
      ['speaking', false, 'Speaking'],
      ['listening', true, 'Muted'],
    ])('labels a connected call %s (muted: %s) as %s', (mode, muted, label) => {
      Object.assign(storeState, { open: true, phase: 'connected', mode, muted });
      renderButton();
      expect(screen.getByTestId('realtime-voice-status')).toHaveTextContent(label);
    });

    it('mutes and ends from the call controls', () => {
      Object.assign(storeState, { open: true, phase: 'connected', mode: 'listening' });
      renderButton();

      const mute = screen.getByTestId('realtime-voice-mute-btn');
      expect(mute).toHaveAccessibleName('Mute microphone');
      expect(mute).toHaveAttribute('aria-pressed', 'false');
      fireEvent.click(mute);
      expect(storeState.toggleMute).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByTestId('realtime-voice-end-btn'));
      expect(storeState.end).toHaveBeenCalledTimes(1);
    });

    it('goes back to the chat by hanging up', () => {
      Object.assign(storeState, { open: true, phase: 'connected', mode: 'listening' });
      renderButton();
      fireEvent.click(screen.getByTestId('realtime-voice-back-btn'));
      expect(storeState.end).toHaveBeenCalledTimes(1);
    });

    it('shows why a call failed and calls again on the same notebook', () => {
      Object.assign(storeState, { open: true, phase: 'error', errorMessage: 'Out of Credits!' });
      renderButton();

      expect(screen.getByTestId('realtime-voice-status')).toHaveTextContent('Out of Credits!');
      fireEvent.click(screen.getByTestId('realtime-voice-retry-btn'));
      expect(storeState.start).toHaveBeenCalledWith('nb-1');
    });
  });
});
