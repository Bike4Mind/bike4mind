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

const nav = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => nav.navigate }));

const storeState = {
  open: false,
  phase: 'idle',
  mode: null as string | null,
  muted: false,
  errorMessage: null as string | null,
  requesting: false,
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
    Object.assign(storeState, {
      open: false,
      phase: 'idle',
      mode: null,
      muted: false,
      errorMessage: null,
      requesting: false,
    });
    settings.voiceRealtimeEnabled = true;
    settings.enforceCredits = true;
    userState.currentUser = { currentCredits: 1_000_000 };
  });

  it('spins in place of its icon while the call connects, and a tap then cancels it', () => {
    storeState.phase = 'connecting';
    renderButton();
    const button = screen.getByTestId('realtime-voice-btn');
    expect(screen.getByTestId('realtime-voice-btn-spinner')).toBeInTheDocument();
    expect(button).toHaveAccessibleName('Cancel call');
    expect(button).toHaveAttribute('aria-busy', 'true');

    fireEvent.click(button);
    expect(storeState.end).toHaveBeenCalledTimes(1);
    expect(storeState.start).not.toHaveBeenCalled();
  });

  it('ignores taps until the start request is answered', () => {
    Object.assign(storeState, { phase: 'connecting', requesting: true });
    renderButton();
    const button = screen.getByTestId('realtime-voice-btn');
    expect(button).toHaveAccessibleName('Starting call');
    expect(button).toHaveAttribute('aria-disabled', 'true');

    fireEvent.click(button);
    fireEvent.click(button);
    expect(storeState.end).not.toHaveBeenCalled();
    expect(storeState.start).not.toHaveBeenCalled();
  });

  it('shows no spinner when no call is connecting', () => {
    renderButton();
    expect(screen.queryByTestId('realtime-voice-btn-spinner')).toBeNull();
    expect(screen.getByTestId('realtime-voice-btn')).toHaveAccessibleName('Voice call');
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
    expect(storeState.start).toHaveBeenCalledWith('nb-1', { onSessionResolved: expect.any(Function) });
  });

  it('starts a call with no notebook when none is open', () => {
    renderButton(null);
    fireEvent.click(screen.getByTestId('realtime-voice-btn'));
    expect(storeState.start).toHaveBeenCalledWith(undefined, { onSessionResolved: expect.any(Function) });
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
    expect(storeState.start).toHaveBeenCalledWith('nb-1', { onSessionResolved: expect.any(Function) });
  });

  describe('opening the call notebook', () => {
    const startAndGetResolver = () => {
      renderButton(null);
      fireEvent.click(screen.getByTestId('realtime-voice-btn'));
      return storeState.start.mock.calls[0][1].onSessionResolved as (id: string, isNew: boolean) => void;
    };

    it('navigates to the notebook the server made for the call', () => {
      startAndGetResolver()('made-1', true);
      expect(nav.navigate).toHaveBeenCalledWith({ to: '/notebooks/made-1' });
    });

    it('stays put when the call uses a notebook that already existed', () => {
      startAndGetResolver()('nb-1', false);
      expect(nav.navigate).not.toHaveBeenCalled();
    });
  });
});
