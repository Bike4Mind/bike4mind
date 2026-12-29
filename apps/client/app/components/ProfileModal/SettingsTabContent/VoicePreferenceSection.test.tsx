// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const mocks = vi.hoisted(() => ({
  post: vi.fn(),
  put: vi.fn(),
  toastError: vi.fn(),
  setCurrentUser: vi.fn(),
  setSamplePlaying: vi.fn(),
  realtimeEnabled: { current: false },
  realtimeVoices: { current: null as null | readonly RealtimeVoiceOption[] },
  currentUser: {
    current: {} as {
      id: string;
      preferredVoice: string;
      preferredRealtimeVoice?: string | null;
      assistantName?: string | null;
    },
  },
}));

vi.mock('@client/app/contexts/ApiContext', () => ({
  api: {
    post: (...args: unknown[]) => mocks.post(...args),
    put: (...args: unknown[]) => mocks.put(...args),
  },
}));

vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: () => ({ currentUser: mocks.currentUser.current, setCurrentUser: mocks.setCurrentUser }),
}));

vi.mock('@client/app/hooks/data/settings', () => ({
  useGetSettingsValue: (key: string) => key === 'voiceRealtimeEnabled' && mocks.realtimeEnabled.current,
}));

vi.mock('@client/app/components/Session/RealtimeVoice/useRealtimeVoice', () => ({
  useRealtimeVoiceStore: (select: (state: { setSamplePlaying: typeof mocks.setSamplePlaying }) => unknown) =>
    select({ setSamplePlaying: mocks.setSamplePlaying }),
}));

vi.mock('@client/app/components/Session/RealtimeVoice/useRealtimeVoices', () => ({
  useRealtimeVoices: () => mocks.realtimeVoices.current,
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: (...args: unknown[]) => mocks.toastError(...args) },
}));

import VoicePreferenceSection from './VoicePreferenceSection';
import {
  DEFAULT_REALTIME_VOICES,
  type RealtimeVoiceOption,
} from '@client/app/components/Session/RealtimeVoice/realtimeVoices';
import { cleanSpokenName } from '@client/app/components/Session/RealtimeVoice/callIntro';

const appTheme = extendTheme({ ...getThemeConfig() });
const renderSection = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <VoicePreferenceSection />
    </CssVarsProvider>
  );

beforeEach(() => {
  vi.clearAllMocks();
  mocks.realtimeEnabled.current = false;
  mocks.realtimeVoices.current = DEFAULT_REALTIME_VOICES;
  mocks.currentUser.current = { id: 'user-1', preferredVoice: 'echo', preferredRealtimeVoice: null };
  URL.createObjectURL = vi.fn(() => 'blob:audio');
  URL.revokeObjectURL = vi.fn();
  vi.stubGlobal(
    'Audio',
    vi.fn(() => ({ play: vi.fn().mockResolvedValue(undefined), pause: vi.fn() }))
  );
});

describe('VoicePreferenceSection voice test', () => {
  it('names the assistant voice select after its row title', () => {
    renderSection();

    expect(screen.getByRole('combobox', { name: 'Assistant Voice' })).toBeInTheDocument();
  });

  it('auditions through /api/ai/tts as a base64 preview that is never saved', async () => {
    mocks.post.mockResolvedValue({ data: { audio: 'AAA=', contentType: 'audio/mpeg' } });
    renderSection();

    fireEvent.click(screen.getByTestId('voice-test-btn'));

    await waitFor(() => expect(mocks.post).toHaveBeenCalled());
    const [path, body] = mocks.post.mock.calls[0];
    expect(path).toBe('/api/ai/tts');
    expect(body).toMatchObject({ provider: 'openai', voice: 'echo', preview: true, encoding: 'base64' });
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalled());
  });

  it('revokes the inline object URL when playback ends', async () => {
    const audio: { play: () => Promise<void>; pause: () => void; onended?: () => void } = {
      play: vi.fn().mockResolvedValue(undefined),
      pause: vi.fn(),
    };
    vi.stubGlobal(
      'Audio',
      vi.fn(function () {
        return audio;
      })
    );
    mocks.post.mockResolvedValue({ data: { delivery: 'inline', audio: 'AAA=', contentType: 'audio/mpeg' } });
    renderSection();

    fireEvent.click(screen.getByTestId('voice-test-btn'));
    await waitFor(() => expect(audio.play).toHaveBeenCalled());
    audio.onended?.();

    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:audio');
  });

  it('plays an oversized url delivery directly and never revokes it', async () => {
    const audio: { play: () => Promise<void>; pause: () => void; onended?: () => void } = {
      play: vi.fn().mockResolvedValue(undefined),
      pause: vi.fn(),
    };
    const AudioMock = vi.fn(function () {
      return audio;
    });
    vi.stubGlobal('Audio', AudioMock);
    mocks.post.mockResolvedValue({
      data: { delivery: 'url', url: 'https://example.com/a.mp3', bytes: 5, contentType: 'audio/mpeg' },
    });
    renderSection();

    fireEvent.click(screen.getByTestId('voice-test-btn'));
    await waitFor(() => expect(audio.play).toHaveBeenCalled());
    audio.onended?.();

    expect(AudioMock).toHaveBeenCalledWith('https://example.com/a.mp3');
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  });

  it('refuses to play a substituted provider voice as an OpenAI audition', async () => {
    mocks.post.mockResolvedValue({
      data: {
        delivery: 'inline',
        audio: 'AAA=',
        contentType: 'audio/mpeg',
        format: 'mp3',
        provider: 'elevenlabs',
        fallbackFrom: 'openai',
      },
    });
    renderSection();

    fireEvent.click(screen.getByTestId('voice-test-btn'));

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        'OpenAI is unavailable, so this voice cannot be previewed. Please contact your administrator.'
      )
    );
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('maps the classified insufficient_credits 422 to a credits message', async () => {
    mocks.post.mockRejectedValue(
      Object.assign(new Error('fail'), {
        isAxiosError: true,
        response: { status: 422, data: { errorCode: 'insufficient_credits' } },
      })
    );
    renderSection();

    fireEvent.click(screen.getByTestId('voice-test-btn'));

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('You do not have enough credits to test this voice.')
    );
  });
});

describe('VoicePreferenceSection live call voice', () => {
  const SARAH = 'EXAVITQu4vr4xnSDxMaL';
  const select = () => within(screen.getByTestId('voice-realtime-select')).getByRole('combobox');

  beforeEach(() => {
    mocks.realtimeEnabled.current = true;
    mocks.put.mockResolvedValue({ data: { id: 'user-1' } });
  });

  it('is hidden while live voice calls are off', () => {
    mocks.realtimeEnabled.current = false;
    renderSection();

    expect(screen.queryByTestId('voice-realtime-select')).toBeNull();
    expect(screen.getByTestId('voice-test-btn')).toBeInTheDocument();
  });

  it('keeps its own label next to the assistant voice select', () => {
    renderSection();

    expect(screen.getByRole('combobox', { name: 'Live call voice' })).toBe(select());
  });

  it('shows the default voice when none is saved', () => {
    renderSection();

    expect(screen.getByTestId('voice-realtime-select')).toHaveTextContent('Default (Roger)');
  });

  it('shows the saved voice', () => {
    mocks.currentUser.current = { id: 'user-1', preferredVoice: 'echo', preferredRealtimeVoice: SARAH };
    renderSection();

    expect(screen.getByTestId('voice-realtime-select')).toHaveTextContent('Sarah');
  });

  it('shows the default for a saved voice that is no longer offered', () => {
    mocks.currentUser.current = { id: 'user-1', preferredVoice: 'echo', preferredRealtimeVoice: 'removed-voice' };
    renderSection();

    expect(screen.getByTestId('voice-realtime-select')).toHaveTextContent('Default (Roger)');
  });

  it('saves the voice picked and updates the user from the response', async () => {
    renderSection();

    fireEvent.click(select());
    fireEvent.click(screen.getByTestId(`voice-realtime-option-${SARAH}`));

    await waitFor(() =>
      expect(mocks.put).toHaveBeenCalledWith('/api/users/user-1/update', { preferredRealtimeVoice: SARAH })
    );
    await waitFor(() => expect(mocks.setCurrentUser).toHaveBeenCalledWith({ id: 'user-1' }));
  });

  it('saves null when the default is picked', async () => {
    mocks.currentUser.current = { id: 'user-1', preferredVoice: 'echo', preferredRealtimeVoice: SARAH };
    renderSection();

    fireEvent.click(select());
    fireEvent.click(screen.getByTestId('voice-realtime-option-default'));

    await waitFor(() =>
      expect(mocks.put).toHaveBeenCalledWith('/api/users/user-1/update', { preferredRealtimeVoice: null })
    );
  });

  it('keeps the OpenAI voice untouched by a live call voice pick', async () => {
    renderSection();

    fireEvent.click(select());
    fireEvent.click(screen.getByTestId(`voice-realtime-option-${SARAH}`));

    await waitFor(() => expect(mocks.put).toHaveBeenCalled());
    expect(mocks.put.mock.calls[0][1]).not.toHaveProperty('preferredVoice');
  });

  it('offers the voices the server lists, in its order', () => {
    const nova: RealtimeVoiceOption = { id: 'nova-id', name: 'Nova', label: 'Nova', description: 'Calm', hue: 300 };
    mocks.realtimeVoices.current = [DEFAULT_REALTIME_VOICES[0], nova, DEFAULT_REALTIME_VOICES[1]];
    renderSection();

    fireEvent.click(select());
    const options = screen.getAllByRole('option').map(option => option.getAttribute('data-testid'));
    expect(options).toEqual([
      'voice-realtime-option-default',
      'voice-realtime-option-nova-id',
      `voice-realtime-option-${SARAH}`,
    ]);
  });

  it('shows the default for a saved voice the admin removed', () => {
    mocks.realtimeVoices.current = [DEFAULT_REALTIME_VOICES[0]];
    mocks.currentUser.current = { id: 'user-1', preferredVoice: 'echo', preferredRealtimeVoice: SARAH };
    renderSection();

    expect(screen.getByTestId('voice-realtime-select')).toHaveTextContent('Default (Roger)');
  });

  it('tells the user when the save fails and leaves the user as it was', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.put.mockRejectedValue(new Error('offline'));
    renderSection();

    fireEvent.click(select());
    fireEvent.click(screen.getByTestId(`voice-realtime-option-${SARAH}`));

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('Failed to update live call voice'));
    expect(mocks.setCurrentUser).not.toHaveBeenCalled();
    logged.mockRestore();
  });
});

describe('VoicePreferenceSection live call voice sample', () => {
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

  const [, SARAH, WILL] = DEFAULT_REALTIME_VOICES;
  const sampleBtn = () => screen.getByTestId('voice-realtime-sample-btn');

  beforeEach(() => {
    FakeAudio.instances = [];
    vi.stubGlobal('Audio', FakeAudio);
    mocks.realtimeEnabled.current = true;
    mocks.put.mockResolvedValue({ data: { id: 'user-1' } });
  });

  it("plays the selected voice's sample", () => {
    mocks.currentUser.current = { id: 'user-1', preferredVoice: 'echo', preferredRealtimeVoice: SARAH.id };
    renderSection();

    expect(sampleBtn()).toHaveAttribute('aria-label', 'Play sample');
    fireEvent.click(sampleBtn());

    expect(FakeAudio.instances).toHaveLength(1);
    expect(FakeAudio.instances[0].src).toBe(SARAH.sampleUrl);
    expect(FakeAudio.instances[0].play).toHaveBeenCalled();
    expect(sampleBtn()).toHaveAttribute('aria-label', 'Stop sample');
  });

  it('stops the sample on a second press', () => {
    mocks.currentUser.current = { id: 'user-1', preferredVoice: 'echo', preferredRealtimeVoice: SARAH.id };
    renderSection();

    fireEvent.click(sampleBtn());
    fireEvent.click(sampleBtn());

    expect(FakeAudio.instances).toHaveLength(1);
    expect(FakeAudio.instances[0].pause).toHaveBeenCalled();
    expect(sampleBtn()).toHaveAttribute('aria-label', 'Play sample');
  });

  it('returns to the play state when the sample ends', () => {
    mocks.currentUser.current = { id: 'user-1', preferredVoice: 'echo', preferredRealtimeVoice: SARAH.id };
    renderSection();

    fireEvent.click(sampleBtn());
    act(() => FakeAudio.instances[0].fire('ended'));

    expect(sampleBtn()).toHaveAttribute('aria-label', 'Play sample');
  });

  it('is disabled for the default voice, which has no sample', () => {
    renderSection();

    expect(sampleBtn()).toBeDisabled();
    expect(sampleBtn().parentElement).toHaveAttribute('title', 'No sample for this voice. Start a call to hear it.');
    fireEvent.click(sampleBtn());
    expect(FakeAudio.instances).toHaveLength(0);
  });

  it("plays the default voice's sample when the admin list gives it one", () => {
    const sampleUrl = 'https://storage.googleapis.com/samples/roger.mp3';
    mocks.realtimeVoices.current = [{ ...DEFAULT_REALTIME_VOICES[0], sampleUrl }, SARAH];
    renderSection();

    expect(sampleBtn()).toBeEnabled();
    fireEvent.click(sampleBtn());

    expect(FakeAudio.instances).toHaveLength(1);
    expect(FakeAudio.instances[0].src).toBe(sampleUrl);
  });

  it('carries no hint when the voice has a sample', () => {
    mocks.currentUser.current = { id: 'user-1', preferredVoice: 'echo', preferredRealtimeVoice: SARAH.id };
    renderSection();

    expect(sampleBtn()).toBeEnabled();
    expect(sampleBtn().parentElement).not.toHaveAttribute('title');
  });

  it('stops the sample when the saved voice changes', () => {
    mocks.currentUser.current = { id: 'user-1', preferredVoice: 'echo', preferredRealtimeVoice: SARAH.id };
    const { rerender } = renderSection();
    fireEvent.click(sampleBtn());

    mocks.currentUser.current = { id: 'user-1', preferredVoice: 'echo', preferredRealtimeVoice: WILL.id };
    rerender(
      <CssVarsProvider theme={appTheme}>
        <VoicePreferenceSection />
      </CssVarsProvider>
    );

    expect(FakeAudio.instances[0].pause).toHaveBeenCalled();
    expect(sampleBtn()).toHaveAttribute('aria-label', 'Play sample');
  });

  it('stops the sample as soon as another voice is picked', () => {
    mocks.put.mockReturnValue(new Promise(() => {}));
    mocks.currentUser.current = { id: 'user-1', preferredVoice: 'echo', preferredRealtimeVoice: SARAH.id };
    renderSection();
    fireEvent.click(sampleBtn());

    fireEvent.click(within(screen.getByTestId('voice-realtime-select')).getByRole('combobox'));
    fireEvent.click(screen.getByTestId(`voice-realtime-option-${WILL.id}`));

    expect(FakeAudio.instances[0].pause).toHaveBeenCalled();
  });

  it('stops the sample when the section unmounts', () => {
    mocks.currentUser.current = { id: 'user-1', preferredVoice: 'echo', preferredRealtimeVoice: SARAH.id };
    const { unmount } = renderSection();
    fireEvent.click(sampleBtn());

    unmount();

    expect(FakeAudio.instances[0].pause).toHaveBeenCalled();
  });

  it('silences a live call while the sample plays and gives it back when the sample stops', () => {
    mocks.currentUser.current = { id: 'user-1', preferredVoice: 'echo', preferredRealtimeVoice: SARAH.id };
    renderSection();
    expect(mocks.setSamplePlaying).not.toHaveBeenCalled();

    fireEvent.click(sampleBtn());
    expect(mocks.setSamplePlaying).toHaveBeenLastCalledWith(true);

    fireEvent.click(sampleBtn());
    expect(mocks.setSamplePlaying).toHaveBeenLastCalledWith(false);
    expect(mocks.setSamplePlaying).toHaveBeenCalledTimes(2);
  });

  it('gives the call back when the sample ends on its own', () => {
    mocks.currentUser.current = { id: 'user-1', preferredVoice: 'echo', preferredRealtimeVoice: SARAH.id };
    renderSection();
    fireEvent.click(sampleBtn());

    act(() => FakeAudio.instances[0].fire('ended'));

    expect(mocks.setSamplePlaying).toHaveBeenLastCalledWith(false);
  });

  it('gives the call back when the section unmounts mid-sample', () => {
    mocks.currentUser.current = { id: 'user-1', preferredVoice: 'echo', preferredRealtimeVoice: SARAH.id };
    const { unmount } = renderSection();
    fireEvent.click(sampleBtn());

    unmount();

    expect(mocks.setSamplePlaying).toHaveBeenLastCalledWith(false);
    expect(mocks.setSamplePlaying).toHaveBeenCalledTimes(2);
  });

  it('is hidden while live voice calls are off', () => {
    mocks.realtimeEnabled.current = false;
    renderSection();

    expect(screen.queryByTestId('voice-realtime-sample-btn')).toBeNull();
  });
});

describe('VoicePreferenceSection assistant name', () => {
  const input = () => within(screen.getByTestId('voice-assistant-name-input')).getByRole('textbox');
  const type = (value: string) => fireEvent.change(input(), { target: { value } });

  beforeEach(() => {
    mocks.realtimeEnabled.current = true;
    mocks.put.mockResolvedValue({ data: { id: 'user-1' } });
  });

  it('is hidden while live voice calls are off', () => {
    mocks.realtimeEnabled.current = false;
    renderSection();

    expect(screen.queryByTestId('voice-assistant-name-input')).toBeNull();
  });

  it('shows the saved name, capped at 40 characters', () => {
    mocks.currentUser.current = { id: 'user-1', preferredVoice: 'echo', assistantName: 'Nova' };
    renderSection();

    expect(input()).toHaveValue('Nova');
    expect(input()).toHaveAttribute('maxlength', '40');
  });

  it('shows an empty field when no name is saved', () => {
    renderSection();

    expect(input()).toHaveValue('');
  });

  it('saves the trimmed name on blur and updates the user from the response', async () => {
    renderSection();

    type('  Nova  ');
    expect(mocks.put).not.toHaveBeenCalled();
    fireEvent.blur(input());

    await waitFor(() => expect(mocks.put).toHaveBeenCalledWith('/api/users/user-1/update', { assistantName: 'Nova' }));
    await waitFor(() => expect(mocks.setCurrentUser).toHaveBeenCalledWith({ id: 'user-1' }));
    expect(mocks.put.mock.calls[0][1]).not.toHaveProperty('preferredRealtimeVoice');
  });

  it('saves once on Enter', async () => {
    renderSection();

    act(() => input().focus());
    type('Nova');
    fireEvent.keyDown(input(), { key: 'Enter' });

    await waitFor(() => expect(mocks.put).toHaveBeenCalledWith('/api/users/user-1/update', { assistantName: 'Nova' }));
    expect(mocks.put).toHaveBeenCalledTimes(1);
  });

  it('saves null when the name is cleared', async () => {
    mocks.currentUser.current = { id: 'user-1', preferredVoice: 'echo', assistantName: 'Nova' };
    renderSection();

    type('');
    fireEvent.blur(input());

    await waitFor(() => expect(mocks.put).toHaveBeenCalledWith('/api/users/user-1/update', { assistantName: null }));
  });

  it('saves null when the name is only spaces', async () => {
    mocks.currentUser.current = { id: 'user-1', preferredVoice: 'echo', assistantName: 'Nova' };
    renderSection();

    type('   ');
    fireEvent.blur(input());

    await waitFor(() => expect(mocks.put).toHaveBeenCalledWith('/api/users/user-1/update', { assistantName: null }));
  });

  it('sends nothing when the name is unchanged', () => {
    mocks.currentUser.current = { id: 'user-1', preferredVoice: 'echo', assistantName: 'Nova' };
    renderSection();

    fireEvent.blur(input());
    type('  Nova ');
    fireEvent.blur(input());

    expect(mocks.put).not.toHaveBeenCalled();
  });

  it('sends nothing when an empty field stays empty', () => {
    renderSection();

    type('   ');
    fireEvent.blur(input());

    expect(mocks.put).not.toHaveBeenCalled();
  });

  it('tells the user when the save fails and leaves the user as it was', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.put.mockRejectedValue(new Error('offline'));
    renderSection();

    type('Nova');
    fireEvent.blur(input());

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('Failed to update assistant name'));
    expect(mocks.setCurrentUser).not.toHaveBeenCalled();
    logged.mockRestore();
  });

  it('keeps the field read-only, and focusable, while the save is out', async () => {
    let land!: (value: unknown) => void;
    mocks.put.mockReturnValue(new Promise(resolve => (land = resolve)));
    renderSection();

    act(() => input().focus());
    type('Nova');
    fireEvent.blur(input());

    await waitFor(() => expect(input()).toHaveAttribute('readonly'));
    expect(input()).not.toBeDisabled();

    await act(async () => {
      land({ data: { id: 'user-1' } });
    });
    await waitFor(() => expect(input()).not.toHaveAttribute('readonly'));
  });

  it('saves the name the call will use and shows it in the field', async () => {
    renderSection();
    const cleaned = cleanSpokenName('<b>Max!</b>');
    expect(cleaned).toBeTruthy();

    type('<b>Max!</b>');
    fireEvent.blur(input());

    await waitFor(() => expect(mocks.put).toHaveBeenCalledWith('/api/users/user-1/update', { assistantName: cleaned }));
    expect(input()).toHaveValue(cleaned);
  });

  it('saves null for a name with nothing speakable in it', async () => {
    mocks.currentUser.current = { id: 'user-1', preferredVoice: 'echo', assistantName: 'Nova' };
    renderSection();

    type('<>!');
    fireEvent.blur(input());

    await waitFor(() => expect(mocks.put).toHaveBeenCalledWith('/api/users/user-1/update', { assistantName: null }));
    expect(input()).toHaveValue('');
  });

  describe('closing the modal with the field still being edited', () => {
    it('saves the edit', async () => {
      const { unmount } = renderSection();
      type('Nova');

      unmount();

      expect(mocks.put).toHaveBeenCalledTimes(1);
      expect(mocks.put).toHaveBeenCalledWith('/api/users/user-1/update', { assistantName: 'Nova' });
      await waitFor(() => expect(mocks.setCurrentUser).toHaveBeenCalledWith({ id: 'user-1' }));
      expect(mocks.toastError).not.toHaveBeenCalled();
    });

    it('saves the cleaned name', () => {
      const { unmount } = renderSection();
      type('<b>Max!</b>');

      unmount();

      expect(mocks.put).toHaveBeenCalledWith('/api/users/user-1/update', {
        assistantName: cleanSpokenName('<b>Max!</b>'),
      });
    });

    it('sends nothing when the field matches the saved name', () => {
      mocks.currentUser.current = { id: 'user-1', preferredVoice: 'echo', assistantName: 'Nova' };
      const { unmount } = renderSection();

      unmount();

      expect(mocks.put).not.toHaveBeenCalled();
    });

    it('sends nothing for an edit that was already saved on blur and is still out', async () => {
      mocks.put.mockReturnValue(new Promise(() => {}));
      const { unmount } = renderSection();
      type('Nova');
      fireEvent.blur(input());
      await waitFor(() => expect(mocks.put).toHaveBeenCalledTimes(1));

      unmount();

      expect(mocks.put).toHaveBeenCalledTimes(1);
    });

    it('does not say anything when the save fails', async () => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      mocks.put.mockRejectedValue(new Error('offline'));
      const { unmount } = renderSection();
      type('Nova');

      unmount();

      await waitFor(() => expect(logged).toHaveBeenCalled());
      expect(mocks.toastError).not.toHaveBeenCalled();
      expect(mocks.setCurrentUser).not.toHaveBeenCalled();
      logged.mockRestore();
    });
  });
});
