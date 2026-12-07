import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

/**
 * SessionToolbar's own markup: the send gate and the voice transcript gate. Every child is
 * stubbed. The Agent-mode toggle moved into the plus menu, and its admin-gate test with it
 * (AttachFileButton.plusMenu.test.tsx).
 */

const mocks = vi.hoisted(() => ({
  // onRecordingEnd from each VoiceRecordButton render, oldest first.
  voiceRecordingEnds: [] as ((prompt: string) => Promise<void>)[],
  // onRecordingStart from each VoiceRecordButton render, oldest first.
  voiceRecordingStarts: [] as (() => void)[],
  rowCompact: false,
}));

// Children and hooks reach `api` at module load.
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post: vi.fn(), get: vi.fn() } }));

// Re-mocked locally so any transitive import gets the ReadyState enum plus a benign
// useWebsocket (the global mock in vitest.setup.ts does not export ReadyState).
vi.mock('@client/app/contexts/WebsocketContext', () => ({
  ReadyState: { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 },
  useWebsocket: () => ({ subscribe: vi.fn(), unsubscribe: vi.fn(), send: vi.fn(), isConnected: true }),
}));

// Stub every child SessionToolbar imports so only its own gate markup renders and
// no child pulls in its own context/`@/`-alias chain.
vi.mock('@client/app/components/Session/AttachFileButton', () => ({ default: () => null }));
vi.mock('@client/app/components/Session/AISettings/FilesSection', () => ({ default: () => null }));
vi.mock('@client/app/components/Session/AdvancedAISettings', () => {
  // Reports the row as collapsed when the test says so, like the real overflow check would.
  const AdvancedAISettingsStub = ({ onCompactChange }: { onCompactChange?: (compact: boolean) => void }) => {
    React.useEffect(() => onCompactChange?.(mocks.rowCompact), [onCompactChange]);
    return <div data-testid="ai-settings-row" />;
  };
  return { default: AdvancedAISettingsStub };
});
vi.mock('@client/app/components/Session/RephraseButton', () => ({ default: () => <div data-testid="rephrase-btn" /> }));
vi.mock('@client/app/components/common/VoiceRecordButton', () => {
  const VoiceRecordButtonStub = React.forwardRef<
    HTMLDivElement,
    { onRecordingEnd: (prompt: string) => Promise<void>; onRecordingStart: () => void }
  >(props => {
    mocks.voiceRecordingEnds.push(props.onRecordingEnd);
    mocks.voiceRecordingStarts.push(props.onRecordingStart);
    return <div data-testid="voice-record-btn" />;
  });
  VoiceRecordButtonStub.displayName = 'VoiceRecordButtonStub';
  return { default: VoiceRecordButtonStub };
});
vi.mock('@client/app/components/Session/VoiceSessionModal/VoiceInlineIndicator', () => ({
  default: () => null,
  VoiceControlsStrip: () => null,
  VOICE_DEBUG_STATE: false,
}));
// Like the real button: nothing while a call is up.
vi.mock('@client/app/components/Session/ConversationalVoice/ConversationalVoiceButton', async () => {
  const voice = await vi.importActual<
    typeof import('@client/app/components/Session/ConversationalVoice/useConversationalVoice')
  >('@client/app/components/Session/ConversationalVoice/useConversationalVoice');
  const ConversationalVoiceButtonStub = () =>
    voice.useConversationalVoiceStore(s => voice.isCallActivePhase(s.phase)) ? null : (
      <div data-testid="conversational-voice-btn" />
    );
  return { default: ConversationalVoiceButtonStub };
});
const toastError = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { error: toastError, info: vi.fn(), success: vi.fn() } }));
vi.mock('@client/app/hooks/data/useModelInfo', () => ({ useModelInfo: () => ({ data: [] }) }));
vi.mock('@client/app/components/Session/ConversationalVoice/useStartVoiceCall', () => ({
  useStartVoiceCall: () => ({ needsCredits: false, startCall: vi.fn(), creditsModal: null }),
}));

import { SessionToolbar, appendTranscript } from './SessionToolbar';
import { useConversationalVoiceStore } from '@client/app/components/Session/ConversationalVoice/useConversationalVoice';
import { useChatInput } from '@client/app/hooks/useChatInput';
import { act } from '@testing-library/react';

const initialVoiceState = useConversationalVoiceStore.getState();

const appTheme = extendTheme({ ...getThemeConfig() });
const Wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

// All ~40 SessionToolbar props (SessionToolbar.tsx:33-91). Handlers are vi.fn(),
// the composer is empty and no voice session is active so the render stays on the
// simplest branch (no send/stop button, no files dropdown).
const baseProps = {
  isMobile: false,
  mode: 'light' as const,
  canAttachFiles: true,
  workBenchFiles: [],
  currentSessionId: null,
  currentSession: null,
  setWorkBenchFiles: vi.fn(),
  setCurrentSession: vi.fn(),
  toggleFileUpload: vi.fn(),
  setFileBrowserOpen: vi.fn(),
  rollRandomDice: vi.fn(),
  isSessionFileMode: false,
  setIsSessionFileMode: vi.fn(),
  totalFilesCount: 0,
  hasEmbeddingMismatches: false,
  model: 'gpt-4o',
  filesDropdownOpen: false,
  setFilesDropdownOpen: vi.fn(),
  chatInputValue: '',
  setChatInputValue: vi.fn(),
  setRephraseGlow: vi.fn(),
  stream: true,
  setStream: vi.fn(),
  spokenWords: 0,
  setSpokenWords: vi.fn(),
  submitting: false,
  stoppingMessage: false,
  shouldShowStopButton: false,
  handleSendClick: vi.fn(),
  handleStopMessage: vi.fn(),
  pendingAutoSubmitGoal: null,
  sendBlockedReason: null,
  onVoiceSendBlocked: vi.fn(),
  isModelsLoading: false,
  isVoiceSessionEnabled: false,
  voiceEngine: null,
  creditsBlocked: false,
  setDebugDrawerOpen: vi.fn(),
};

beforeEach(() => {
  mocks.voiceRecordingEnds.length = 0;
  mocks.voiceRecordingStarts.length = 0;
  mocks.rowCompact = false;
  baseProps.onVoiceSendBlocked.mockClear();
  useConversationalVoiceStore.setState(initialVoiceState, true);
});

describe('SessionToolbar - narrow pane layout', () => {
  // jsdom has no layout engine, so this pins the CSS. A narrow pane folds the model, Tools and
  // Agents to icons (useOverflowCompact); a wrapping row would never overflow, so they would not fold.
  it('keeps the actions row on one line', () => {
    render(<SessionToolbar {...baseProps} />, { wrapper: Wrapper });
    const row = screen.getByTestId('session-bottom-actions');
    expect(getComputedStyle(row).flexWrap).not.toBe('wrap');
  });
});

describe('SessionToolbar - Send button blocked reason', () => {
  it('disables Send and exposes why when the socket is reconnecting', () => {
    render(<SessionToolbar {...baseProps} chatInputValue="hello" sendBlockedReason="reconnecting" />, {
      wrapper: Wrapper,
    });
    expect(screen.getByTestId('send-message-btn')).toBeDisabled();
    expect(screen.getByTestId('send-message-btn-wrapper')).toHaveAttribute('data-blocked-reason', 'reconnecting');
  });

  it('enables Send with no blocked reason when nothing blocks it', () => {
    render(<SessionToolbar {...baseProps} chatInputValue="hello" />, { wrapper: Wrapper });
    expect(screen.getByTestId('send-message-btn')).not.toBeDisabled();
    expect(screen.getByTestId('send-message-btn-wrapper')).not.toHaveAttribute('data-blocked-reason');
  });

  it('gives Send an accessible name, since its tooltip hangs off the wrapper', () => {
    render(<SessionToolbar {...baseProps} chatInputValue="hello" />, { wrapper: Wrapper });
    expect(screen.getByTestId('send-message-btn')).toHaveAccessibleName(/send/i);
  });
});

describe('SessionToolbar - optimize prompt', () => {
  it.each([false, true])('puts Optimize beside Send instead of dictation once there is text (phone: %s)', isMobile => {
    render(<SessionToolbar {...baseProps} isMobile={isMobile} chatInputValue="draft" />, { wrapper: Wrapper });
    expect(screen.getByTestId('rephrase-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('voice-record-btn')).toBeNull();
  });

  it('offers dictation, not Optimize, while the composer is empty', () => {
    render(<SessionToolbar {...baseProps} isMobile />, { wrapper: Wrapper });
    expect(screen.queryByTestId('rephrase-btn')).toBeNull();
    expect(screen.getByTestId('voice-record-btn')).toBeInTheDocument();
  });
});

describe('SessionToolbar - dictation', () => {
  it('hides the voice session while a prompt is being dictated, leaving the recording and its confirm', () => {
    render(<SessionToolbar {...baseProps} />, { wrapper: Wrapper });
    expect(screen.getByTestId('conversational-voice-btn')).toBeInTheDocument();
    act(() => mocks.voiceRecordingStarts.at(-1)?.());
    expect(screen.queryByTestId('conversational-voice-btn')).toBeNull();
    expect(screen.getByTestId('voice-record-confirm-btn')).toBeInTheDocument();
  });
});

describe('SessionToolbar - voice pill in a collapsed row or on phones', () => {
  it('keeps the model, Tools and Agents beside the recording at full width', () => {
    render(<SessionToolbar {...baseProps} />, { wrapper: Wrapper });
    act(() => mocks.voiceRecordingStarts.at(-1)?.());
    expect(screen.getByTestId('ai-settings-row')).toBeVisible();
  });

  it('gives their space to the recording once the row has collapsed to icons', () => {
    mocks.rowCompact = true;
    render(<SessionToolbar {...baseProps} />, { wrapper: Wrapper });
    expect(screen.getByTestId('ai-settings-row')).toBeVisible();
    act(() => mocks.voiceRecordingStarts.at(-1)?.());
    expect(screen.getByTestId('ai-settings-row')).not.toBeVisible();
  });

  it('gives their space to the recording on phones, where the model holds the row alone', () => {
    render(<SessionToolbar {...baseProps} isMobile />, { wrapper: Wrapper });
    act(() => mocks.voiceRecordingStarts.at(-1)?.());
    expect(screen.getByTestId('ai-settings-row')).not.toBeVisible();
  });
});

describe('SessionToolbar - voice call', () => {
  it('shows the call bar instead of the action row while a call is connected', () => {
    useConversationalVoiceStore.setState({ phase: 'connected', connectedAt: Date.now() });
    render(<SessionToolbar {...baseProps} chatInputValue="" />, { wrapper: Wrapper });
    expect(screen.getByTestId('voice-call-bar')).toBeInTheDocument();
    expect(screen.queryByTestId('send-message-btn')).toBeNull();
    expect(screen.queryByTestId('conversational-voice-btn')).toBeNull();
    expect(screen.queryByTestId('voice-record-btn')).toBeNull();
    expect(screen.getByTestId('ai-settings-row')).not.toBeVisible();
  });

  it('keeps the Send button and Optimize out of the row while a call has text', () => {
    useConversationalVoiceStore.setState({ phase: 'connected', connectedAt: Date.now() });
    render(<SessionToolbar {...baseProps} chatInputValue="draft" />, { wrapper: Wrapper });
    expect(screen.queryByTestId('send-message-btn')).toBeNull();
    expect(screen.queryByTestId('rephrase-btn')).toBeNull();
    expect(screen.getByTestId('voice-call-send-btn')).toBeInTheDocument();
  });

  it('Send in the bar pushes the composer text into the call and clears it', () => {
    const sendText = vi.fn().mockReturnValue(true);
    const setChatInputValue = vi.fn();
    useConversationalVoiceStore.setState({ phase: 'connected', connectedAt: Date.now(), sendText });
    render(
      <SessionToolbar {...baseProps} chatInputValue="Also break out APAC" setChatInputValue={setChatInputValue} />,
      {
        wrapper: Wrapper,
      }
    );
    fireEvent.click(screen.getByTestId('voice-call-send-btn'));
    expect(sendText).toHaveBeenCalledWith('Also break out APAC');
    expect(setChatInputValue).toHaveBeenCalledWith('');
  });

  it('sends into the call while the agent is still answering', () => {
    const sendText = vi.fn().mockReturnValue(true);
    useConversationalVoiceStore.setState({ phase: 'connected', connectedAt: Date.now(), sendText });
    render(
      <SessionToolbar {...baseProps} chatInputValue="APAC too" sendBlockedReason="generating" shouldShowStopButton />,
      { wrapper: Wrapper }
    );
    expect(screen.getByTestId('voice-call-state')).toHaveTextContent('Thinking');
    fireEvent.click(screen.getByTestId('voice-call-send-btn'));
    expect(sendText).toHaveBeenCalledWith('APAC too');
  });

  it('toasts a failed connect even when the composer has text', () => {
    toastError.mockClear();
    useConversationalVoiceStore.setState({ phase: 'connecting' });
    render(<SessionToolbar {...baseProps} chatInputValue="typed while connecting" />, { wrapper: Wrapper });
    act(() => useConversationalVoiceStore.setState({ phase: 'error', errorMessage: 'Microphone blocked' }));
    expect(screen.queryByTestId('voice-call-bar')).toBeNull();
    expect(toastError).toHaveBeenCalledExactlyOnceWith('Microphone blocked');
  });

  it('shows the drop as its own row above a normal action row, so the user can still send', () => {
    useConversationalVoiceStore.setState({ phase: 'ended', dropped: true, droppedSessionId: 'session-1' });
    render(<SessionToolbar {...baseProps} currentSessionId="session-1" chatInputValue="draft" />, {
      wrapper: Wrapper,
    });
    expect(screen.getByTestId('voice-call-bar')).toHaveAttribute('data-kind', 'dropped');
    expect(screen.getByTestId('voice-call-dropped-row')).toContainElement(screen.getByTestId('voice-call-bar'));
    expect(screen.getByTestId('session-bottom-actions')).not.toContainElement(screen.getByTestId('voice-call-bar'));
    expect(screen.getByTestId('send-message-btn')).toBeEnabled();
    expect(screen.getByTestId('rephrase-btn')).toBeInTheDocument();
    expect(screen.getByTestId('ai-settings-row')).toBeVisible();
  });

  it('keeps Stop in the row after a drop while a reply is generating', () => {
    useConversationalVoiceStore.setState({ phase: 'error', dropped: true, droppedSessionId: 'session-1' });
    render(
      <SessionToolbar
        {...baseProps}
        currentSessionId="session-1"
        chatInputValue="draft"
        sendBlockedReason="generating"
        shouldShowStopButton
      />,
      { wrapper: Wrapper }
    );
    expect(screen.getByTestId('voice-call-bar')).toHaveAttribute('data-kind', 'dropped');
    expect(screen.getByTestId('stop-generation-btn')).toBeInTheDocument();
  });

  it('offers dictation and a new call beside the drop when the composer is empty', () => {
    useConversationalVoiceStore.setState({ phase: 'ended', dropped: true, droppedSessionId: 'session-1' });
    render(<SessionToolbar {...baseProps} currentSessionId="session-1" chatInputValue="" />, { wrapper: Wrapper });
    expect(screen.getByTestId('voice-record-btn')).toBeInTheDocument();
    expect(screen.getByTestId('conversational-voice-btn')).toBeInTheDocument();
  });

  it('clears the drop once the user switches notebooks', () => {
    useConversationalVoiceStore.setState({ phase: 'ended', dropped: true, droppedSessionId: 'session-1' });
    const { rerender } = render(<SessionToolbar {...baseProps} currentSessionId="session-1" />, { wrapper: Wrapper });
    expect(screen.getByTestId('voice-call-bar')).toBeInTheDocument();
    rerender(<SessionToolbar {...baseProps} currentSessionId="session-2" />);
    expect(screen.queryByTestId('voice-call-bar')).toBeNull();
    expect(useConversationalVoiceStore.getState().dropped).toBe(false);
  });

  it('clears a drop from another notebook when the toolbar mounts', () => {
    useConversationalVoiceStore.setState({ phase: 'ended', dropped: true, droppedSessionId: 'session-1' });
    render(<SessionToolbar {...baseProps} currentSessionId={null} />, { wrapper: Wrapper });
    expect(screen.queryByTestId('voice-call-bar')).toBeNull();
    expect(useConversationalVoiceStore.getState().dropped).toBe(false);
  });

  it('gives the row back once the call ends normally', () => {
    useConversationalVoiceStore.setState({ phase: 'ended', dropped: false });
    render(<SessionToolbar {...baseProps} chatInputValue="" />, { wrapper: Wrapper });
    expect(screen.queryByTestId('voice-call-bar')).toBeNull();
    expect(screen.getByTestId('conversational-voice-btn')).toBeInTheDocument();
    expect(screen.getByTestId('voice-record-btn')).toBeInTheDocument();
  });
});

describe('SessionToolbar - voice transcript gate', () => {
  // The real VoiceRecordButton binds onRecordingEnd into mediaRecorder.onstop when recording
  // STARTS, so the first-render callback is the one that fires at transcript time.
  it('reads the gate at transcript time, not from the render recording started in', async () => {
    const handleSendClick = vi.fn();
    const setChatInputValue = vi.fn();
    useChatInput.setState({ chatInputValue: '' });
    const { rerender } = render(
      <SessionToolbar {...baseProps} handleSendClick={handleSendClick} setChatInputValue={setChatInputValue} />,
      { wrapper: Wrapper }
    );
    const capturedAtStart = mocks.voiceRecordingEnds[0];

    rerender(
      <SessionToolbar
        {...baseProps}
        handleSendClick={handleSendClick}
        setChatInputValue={setChatInputValue}
        sendBlockedReason="reconnecting"
      />
    );
    await act(async () => {
      await capturedAtStart('spoken words');
    });

    expect(handleSendClick).not.toHaveBeenCalled();
    expect(setChatInputValue).toHaveBeenCalledWith('spoken words');
    expect(baseProps.onVoiceSendBlocked).toHaveBeenCalledExactlyOnceWith('reconnecting');
  });

  it('sends when the gate cleared while recording', async () => {
    const handleSendClick = vi.fn();
    const { rerender } = render(
      <SessionToolbar {...baseProps} handleSendClick={handleSendClick} sendBlockedReason="reconnecting" />,
      { wrapper: Wrapper }
    );
    const capturedAtStart = mocks.voiceRecordingEnds[0];

    rerender(<SessionToolbar {...baseProps} handleSendClick={handleSendClick} />);
    await act(async () => {
      await capturedAtStart('spoken words');
    });

    expect(handleSendClick).toHaveBeenCalledWith('spoken words');
    expect(baseProps.onVoiceSendBlocked).not.toHaveBeenCalled();
  });

  it('appends a blocked transcript after text already typed instead of replacing it', async () => {
    const setChatInputValue = vi.fn();
    useChatInput.setState({ chatInputValue: 'typed draft ' });
    render(<SessionToolbar {...baseProps} setChatInputValue={setChatInputValue} sendBlockedReason="uploading" />, {
      wrapper: Wrapper,
    });

    await act(async () => {
      await mocks.voiceRecordingEnds[0]('and spoken');
    });

    expect(setChatInputValue).toHaveBeenCalledWith('typed draft and spoken');
    expect(baseProps.onVoiceSendBlocked).toHaveBeenCalledExactlyOnceWith('uploading');
  });
});

describe('appendTranscript', () => {
  it('uses the transcript alone for an empty composer', () => {
    expect(appendTranscript('  ', 'hello')).toBe('hello');
  });

  it('joins onto existing text with a single space', () => {
    expect(appendTranscript('draft\n', 'hello')).toBe('draft hello');
  });
});

describe('SessionToolbar - dark send button fill', () => {
  // Pins the dark override that matches the native sendButton role (design-tokens nativeTheme.ts).
  const ModeWrapper = (mode: 'light' | 'dark'): React.FC<{ children: React.ReactNode }> => {
    const ModeProvider = ({ children }: { children: React.ReactNode }) => (
      <CssVarsProvider
        theme={appTheme}
        defaultMode={mode}
        modeStorageKey={`toolbar-${mode}`}
        colorSchemeStorageKey={`toolbar-${mode}-scheme`}
      >
        {children}
      </CssVarsProvider>
    );
    return ModeProvider;
  };
  const fill = () => getComputedStyle(screen.getByTestId('send-message-btn')).backgroundColor;

  it('fills the enabled button with the dark accent', () => {
    render(<SessionToolbar {...baseProps} chatInputValue="hello" />, { wrapper: ModeWrapper('dark') });
    expect(fill()).toBe('var(--joy-palette-reading-accent)');
  });

  it('keeps the disabled styling in dark mode', () => {
    render(<SessionToolbar {...baseProps} chatInputValue="hello" sendBlockedReason="reconnecting" />, {
      wrapper: ModeWrapper('dark'),
    });
    expect(fill()).toBe(
      'var(--variant-solidDisabledBg, var(--joy-palette-primary-solidDisabledBg, var(--joy-palette-neutral-100, #F0F4F8)))'
    );
  });

  it('leaves light mode on the primary solid fill', () => {
    render(<SessionToolbar {...baseProps} chatInputValue="hello" />, { wrapper: ModeWrapper('light') });
    expect(fill()).toBe('var(--variant-solidBg, var(--joy-palette-primary-solidBg, #0066C1))');
  });

  // getComputedStyle cannot see pseudo-classes, so check the emitted rules. Matched loosely so a
  // stylis/Joy serialization change does not break it.
  it('shades the fill on hover (hover-capable pointers only) and on press', () => {
    render(<SessionToolbar {...baseProps} chatInputValue="hello" />, { wrapper: ModeWrapper('dark') });
    const cls = [...screen.getByTestId('send-message-btn').classList].find(name => name.startsWith('css-'));
    const css = Array.from(document.querySelectorAll('style'))
      .map(style => style.textContent)
      .join('\n');
    const rule = (pseudo: string, percent: number) =>
      new RegExp(
        `\\.${cls}:not\\(:disabled\\):${pseudo}\\s*\\{[^}]*background-color:\\s*color-mix\\(in srgb,\\s*var\\(--joy-palette-reading-accent\\)\\s*${percent}%,\\s*black\\)`
      );
    expect(css).toMatch(rule('hover', 88));
    expect(css).toMatch(rule('active', 78));
    expect(css).toMatch(new RegExp(`@media \\(hover: ?hover\\)\\s*\\{[^{}]*\\.${cls}:not\\(:disabled\\):hover`));
  });

  it('draws the enabled glyph dark in dark mode and keeps Joy solid color otherwise', () => {
    const color = () => getComputedStyle(screen.getByTestId('send-message-btn')).color;
    const { unmount } = render(<SessionToolbar {...baseProps} chatInputValue="hello" />, {
      wrapper: ModeWrapper('dark'),
    });
    expect(color()).toBe('var(--joy-palette-background-body)');
    unmount();
    render(<SessionToolbar {...baseProps} chatInputValue="hello" />, { wrapper: ModeWrapper('light') });
    expect(color()).toBe('var(--variant-solidColor, var(--joy-palette-primary-solidColor, #FFFFFF))');
  });

  it('keeps the disabled glyph on Joy solid disabled color in dark mode', () => {
    render(<SessionToolbar {...baseProps} chatInputValue="hello" sendBlockedReason="reconnecting" />, {
      wrapper: ModeWrapper('dark'),
    });
    expect(getComputedStyle(screen.getByTestId('send-message-btn')).color).not.toBe(
      'var(--joy-palette-background-body)'
    );
  });

  it('paints the spinner arc dark on the enabled dark fill', () => {
    render(<SessionToolbar {...baseProps} chatInputValue="hello" submitting />, { wrapper: ModeWrapper('dark') });
    const cls = [...screen.getByTestId('send-message-btn').classList].find(name => name.startsWith('css-'));
    const css = Array.from(document.querySelectorAll('style'))
      .map(style => style.textContent)
      .join('\n');
    expect(css).toMatch(
      new RegExp(
        `\\.${cls}:not\\(:disabled\\) \\.MuiCircularProgress-root\\s*\\{[^}]*--CircularProgress-progressColor:\\s*var\\(--joy-palette-background-body\\)`
      )
    );
    expect(css).toMatch(
      new RegExp(
        `\\.${cls}:not\\(:disabled\\) \\.MuiCircularProgress-root\\s*\\{[^}]*--CircularProgress-trackColor:\\s*transparent`
      )
    );
  });

  it('gives the recording confirm button the same dark fill, since it takes the same slot', () => {
    render(<SessionToolbar {...baseProps} />, { wrapper: ModeWrapper('dark') });
    act(() => mocks.voiceRecordingStarts.at(-1)?.());
    expect(getComputedStyle(screen.getByTestId('voice-record-confirm-btn')).backgroundColor).toBe(
      'var(--joy-palette-reading-accent)'
    );
  });

  // Ties the web fill to the native sendButton pin (nativeTheme.test.ts expects #61AFEF).
  it('resolves the dark accent to the value the native sendButton role uses', () => {
    expect(appTheme.colorSchemes.dark.palette.reading.accent.toLowerCase()).toBe('#61afef');
  });
});
