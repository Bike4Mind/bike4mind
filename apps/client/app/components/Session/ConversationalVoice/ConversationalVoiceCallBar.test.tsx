import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

vi.mock('@client/app/hooks/data/useModelInfo', () => ({
  useModelInfo: () => ({ data: [{ id: 'claude-x', name: 'Claude X' }] }),
}));
const settings: Record<string, boolean> = { voiceV2Enabled: true, enforceCredits: true };
vi.mock('@client/app/hooks/data/settings', () => ({ useGetSettingsValue: (key: string) => settings[key] }));
const userState = { currentUser: { currentCredits: 1_000_000 } };
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => userState }));
vi.mock('@client/app/components/subscription/CreditsModal', () => ({
  default: ({ open }: { open: boolean }) => (open ? <div data-testid="credits-modal" /> : null),
}));
const navigate = vi.hoisted(() => vi.fn());
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }));

import {
  ConversationalVoiceCallBar,
  getInCallPlaceholder,
  sendComposerTextIntoCall,
} from './ConversationalVoiceCallBar';
import { useConversationalVoiceStore } from './useConversationalVoice';

const appTheme = extendTheme({ ...getThemeConfig() });
const initialState = useConversationalVoiceStore.getState();

const defaults = {
  currentSessionId: 'session-1',
  isGenerating: false,
  compact: false,
  text: '',
  onTextSent: vi.fn(),
};
const renderBar = (props: Partial<typeof defaults> = {}) =>
  render(
    <CssVarsProvider theme={appTheme}>
      <ConversationalVoiceCallBar {...defaults} {...props} />
    </CssVarsProvider>
  );

const T0 = new Date('2026-12-04T10:00:00Z').getTime();

beforeEach(() => {
  defaults.onTextSent.mockClear();
  navigate.mockClear();
  userState.currentUser = { currentCredits: 1_000_000 };
  useConversationalVoiceStore.setState(initialState, true);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('ConversationalVoiceCallBar', () => {
  it('renders nothing without a call', () => {
    renderBar();
    expect(screen.queryByTestId('voice-call-bar')).toBeNull();
  });

  it('ticks the elapsed time once a second from the first connect', () => {
    vi.useFakeTimers({ now: T0 + 134_000 });
    useConversationalVoiceStore.setState({ phase: 'connected', connectedAt: T0 });
    renderBar();
    expect(screen.getByTestId('voice-call-elapsed')).toHaveTextContent('02:14');
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.getByTestId('voice-call-elapsed')).toHaveTextContent('02:15');
  });

  it('holds the elapsed time still while reconnecting and after a drop', () => {
    vi.useFakeTimers({ now: T0 + 134_000 });
    useConversationalVoiceStore.setState({ phase: 'connected', connectedAt: T0 });
    renderBar();
    act(() => useConversationalVoiceStore.setState({ phase: 'reconnecting' }));
    act(() => vi.advanceTimersByTime(5000));
    expect(screen.getByTestId('voice-call-elapsed')).toHaveTextContent('02:14 \u00b7 connection lost');
    act(() => useConversationalVoiceStore.setState({ phase: 'ended', dropped: true }));
    act(() => vi.advanceTimersByTime(5000));
    expect(screen.getByTestId('voice-call-elapsed')).toHaveTextContent("Couldn't reconnect after 02:14");
  });

  it('shows no time for a call that dropped before it ever connected', () => {
    useConversationalVoiceStore.setState({ phase: 'error', dropped: true, connectedAt: null });
    renderBar();
    expect(screen.getByTestId('voice-call-elapsed')).toHaveTextContent(/^Couldn't reconnect$/);
  });

  it('names the model the server chose for the call in the orb tooltip', async () => {
    useConversationalVoiceStore.setState({ phase: 'connected', connectedAt: Date.now(), reasoningModelId: 'claude-x' });
    renderBar();
    fireEvent.mouseOver(screen.getByTestId('voice-orb').parentElement!);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Voice call with Claude X');
  });

  it('shows thinking while the agent is working on its answer', () => {
    useConversationalVoiceStore.setState({ phase: 'connected', connectedAt: Date.now(), mode: 'listening' });
    renderBar({ isGenerating: true });
    expect(screen.getByTestId('voice-call-state')).toHaveTextContent('Thinking');
  });

  it('toggles mute and ends the call', () => {
    const setMuted = vi.fn();
    const end = vi.fn();
    useConversationalVoiceStore.setState({ phase: 'connected', connectedAt: Date.now(), setMuted, end });
    renderBar();
    fireEvent.click(screen.getByTestId('voice-call-mute-btn'));
    expect(setMuted).toHaveBeenCalledWith(true);
    fireEvent.click(screen.getByTestId('voice-call-end-btn'));
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('calls again on the same session, leaving the model to the voice setting, or dismisses the drop', () => {
    const start = vi.fn();
    const dismissDropped = vi.fn();
    useConversationalVoiceStore.setState({ phase: 'ended', dropped: true, start, dismissDropped });
    renderBar();
    fireEvent.click(screen.getByTestId('voice-call-again-btn'));
    expect(start).toHaveBeenCalledWith({
      sessionId: 'session-1',
      onSessionResolved: expect.any(Function),
    });
    fireEvent.click(screen.getByTestId('voice-call-dismiss-btn'));
    expect(dismissDropped).toHaveBeenCalledTimes(1);
  });

  it('opens the credits modal instead of calling again when the balance is below the hold', () => {
    const start = vi.fn();
    userState.currentUser = { currentCredits: 0 };
    useConversationalVoiceStore.setState({ phase: 'ended', dropped: true, start });
    renderBar();
    fireEvent.click(screen.getByTestId('voice-call-again-btn'));
    expect(start).not.toHaveBeenCalled();
    expect(screen.getByTestId('credits-modal')).toBeInTheDocument();
  });

  it('navigates to the notebook a call again created', () => {
    const start = vi.fn();
    useConversationalVoiceStore.setState({ phase: 'ended', dropped: true, start });
    renderBar({ currentSessionId: null });
    fireEvent.click(screen.getByTestId('voice-call-again-btn'));
    start.mock.calls[0][0].onSessionResolved('new-session', true);
    expect(navigate).toHaveBeenCalledWith({ to: '/notebooks/new-session' });
  });
});

describe('sendComposerTextIntoCall', () => {
  it('pushes the text into a live call and reports it sent', () => {
    const sendText = vi.fn().mockReturnValue(true);
    const onSent = vi.fn();
    useConversationalVoiceStore.setState({ phase: 'connected', sendText });
    expect(sendComposerTextIntoCall('Also break out APAC', onSent)).toBe(true);
    expect(sendText).toHaveBeenCalledWith('Also break out APAC');
    expect(onSent).toHaveBeenCalledTimes(1);
  });

  it('swallows Enter on an empty field during a call, so nothing is sent and the call stays up', () => {
    const sendText = vi.fn();
    const end = vi.fn();
    const onSent = vi.fn();
    useConversationalVoiceStore.setState({ phase: 'connected', sendText, end });
    expect(sendComposerTextIntoCall('   ', onSent)).toBe(true);
    expect(sendText).not.toHaveBeenCalled();
    expect(end).not.toHaveBeenCalled();
    expect(onSent).not.toHaveBeenCalled();
  });

  it.each(['requesting-session', 'connecting', 'reconnecting'] as const)(
    'holds the text in the field while the call is %s, so no parallel chat turn starts',
    phase => {
      const sendText = vi.fn().mockReturnValue(true);
      const onSent = vi.fn();
      useConversationalVoiceStore.setState({ phase, sendText });
      expect(sendComposerTextIntoCall('APAC too', onSent)).toBe(true);
      expect(sendText).not.toHaveBeenCalled();
      expect(onSent).not.toHaveBeenCalled();
    }
  );

  it.each(['ended', 'error'] as const)('leaves the text to the normal chat once the call has %s', phase => {
    const sendText = vi.fn().mockReturnValue(true);
    useConversationalVoiceStore.setState({ phase, dropped: false, sendText });
    expect(sendComposerTextIntoCall('still here', vi.fn())).toBe(false);
    expect(sendText).not.toHaveBeenCalled();
  });

  it('leaves the text to the normal chat once the call has dropped', () => {
    const sendText = vi.fn().mockReturnValue(true);
    const onSent = vi.fn();
    useConversationalVoiceStore.setState({ phase: 'ended', dropped: true, sendText });
    expect(sendComposerTextIntoCall('still here', onSent)).toBe(false);
    expect(sendText).not.toHaveBeenCalled();
    expect(onSent).not.toHaveBeenCalled();
  });
});

describe('getInCallPlaceholder', () => {
  it.each(['connecting', 'live', 'reconnecting'] as const)('invites speech or typing while %s', kind => {
    expect(getInCallPlaceholder(kind)).toBe('Speak, or type a message');
  });

  it.each(['dropped', null] as const)('leaves the usual placeholder when %s', kind => {
    expect(getInCallPlaceholder(kind)).toBeNull();
  });
});
