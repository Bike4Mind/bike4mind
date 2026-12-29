import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';

const h = vi.hoisted(() => ({ toastError: vi.fn(), openView: vi.fn(), enforceCredits: true }));

vi.mock('sonner', () => ({ toast: { error: h.toastError } }));
vi.mock('@client/app/components/subscription/BillingDeepLinkModals', () => ({
  useBillingView: () => ({ openView: h.openView }),
}));
vi.mock('@client/app/hooks/data/settings', () => ({
  useGetSettingsValue: (key: string) => (key === 'enforceCredits' ? h.enforceCredits : undefined),
}));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post: vi.fn() } }));
vi.mock('@elevenlabs/client', () => ({ Conversation: { startSession: vi.fn() } }));
vi.mock('./callCues', () => ({
  playEndCue: vi.fn(),
  playReadyCue: vi.fn(),
  primeCallCues: vi.fn(),
  releaseCallCues: vi.fn(),
}));

import { VOICE_FREE_DAILY_LIMIT_ERROR_CODE, VOICE_FREE_PAUSED_ERROR_CODE } from '@bike4mind/common';
import { VOICE_FREE_PAUSED_MESSAGE } from './voiceStartError';
import {
  IN_CALL_PLACEHOLDER,
  getInCallPlaceholder,
  sendComposerTextIntoCall,
  useRealtimeCallErrorToast,
} from './composerCall';
import { useRealtimeVoiceStore } from './useRealtimeVoice';

const idle = {
  open: false,
  phase: 'idle' as const,
  mode: null,
  muted: false,
  connectedAt: null,
  dropped: false,
  droppedSessionId: null,
  errorMessage: null,
  errorCode: null,
};

const sendText = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  sendText.mockReturnValue(true);
  useRealtimeVoiceStore.setState({ ...idle, sendText });
});

describe('getInCallPlaceholder', () => {
  it('prompts for speech or text while connecting or live', () => {
    expect(getInCallPlaceholder('connecting')).toBe(IN_CALL_PLACEHOLDER);
    expect(getInCallPlaceholder('live')).toBe(IN_CALL_PLACEHOLDER);
  });

  it('leaves the placeholder alone otherwise', () => {
    expect(getInCallPlaceholder('dropped')).toBeNull();
    expect(getInCallPlaceholder(null)).toBeNull();
  });
});

describe('sendComposerTextIntoCall', () => {
  it('leaves the send to chat when no call is up', () => {
    const onSent = vi.fn();
    expect(sendComposerTextIntoCall('hi', onSent)).toBe(false);
    expect(sendText).not.toHaveBeenCalled();
    expect(onSent).not.toHaveBeenCalled();
  });

  it('owns the send while connecting, without sending, so the text waits in the field', () => {
    useRealtimeVoiceStore.setState({ phase: 'connecting' });
    const onSent = vi.fn();
    expect(sendComposerTextIntoCall('hi', onSent)).toBe(true);
    expect(sendText).not.toHaveBeenCalled();
    expect(onSent).not.toHaveBeenCalled();
  });

  it('owns the send of a blank field on a live call without sending', () => {
    useRealtimeVoiceStore.setState({ phase: 'connected' });
    const onSent = vi.fn();
    expect(sendComposerTextIntoCall('   ', onSent)).toBe(true);
    expect(sendText).not.toHaveBeenCalled();
    expect(onSent).not.toHaveBeenCalled();
  });

  it('sends the text into a live call and clears the field', () => {
    useRealtimeVoiceStore.setState({ phase: 'connected' });
    const onSent = vi.fn();
    expect(sendComposerTextIntoCall('hello there', onSent)).toBe(true);
    expect(sendText).toHaveBeenCalledWith('hello there');
    expect(onSent).toHaveBeenCalledTimes(1);
  });

  it("leaves the send to chat in a notebook other than the call's", () => {
    useRealtimeVoiceStore.setState({ phase: 'connected', callSessionId: 'nb-a' });
    const onSent = vi.fn();
    expect(sendComposerTextIntoCall('hello', onSent, 'nb-b')).toBe(false);
    expect(sendText).not.toHaveBeenCalled();

    expect(sendComposerTextIntoCall('hello', onSent, 'nb-a')).toBe(true);
    expect(sendText).toHaveBeenCalledWith('hello');
  });

  it('falls through to chat when the call refuses the text', () => {
    useRealtimeVoiceStore.setState({ phase: 'connected' });
    sendText.mockReturnValue(false);
    const onSent = vi.fn();
    expect(sendComposerTextIntoCall('hello', onSent)).toBe(false);
    expect(onSent).not.toHaveBeenCalled();
  });
});

describe('useRealtimeCallErrorToast', () => {
  const fail = (message: string, { errorCode = null as string | null, dropped = false } = {}) =>
    act(() => {
      useRealtimeVoiceStore.setState({ phase: 'error', errorMessage: message, errorCode, dropped });
    });

  it('toasts a call error once', () => {
    const { rerender } = renderHook(() => useRealtimeCallErrorToast(true));
    fail('Out of credits');
    rerender();
    expect(h.toastError).toHaveBeenCalledTimes(1);
    expect(h.toastError).toHaveBeenCalledWith('Out of credits');
  });

  it('offers Upgrade on the free-tier pause, opening the billing plans', () => {
    renderHook(() => useRealtimeCallErrorToast(true));
    fail(VOICE_FREE_PAUSED_MESSAGE, { errorCode: VOICE_FREE_PAUSED_ERROR_CODE });
    expect(h.toastError).toHaveBeenCalledWith(VOICE_FREE_PAUSED_MESSAGE, {
      action: { label: 'Upgrade', onClick: expect.any(Function) },
    });
    const [, options] = h.toastError.mock.lastCall as [string, { action: { onClick: () => void } }];
    options.action.onClick();
    expect(h.openView).toHaveBeenCalledWith('plans');
  });

  it('offers no Upgrade on the free-tier pause while billing is off', () => {
    h.enforceCredits = false;
    try {
      renderHook(() => useRealtimeCallErrorToast(true));
      fail(VOICE_FREE_PAUSED_MESSAGE, { errorCode: VOICE_FREE_PAUSED_ERROR_CODE });
      expect(h.toastError).toHaveBeenCalledWith(VOICE_FREE_PAUSED_MESSAGE);
    } finally {
      h.enforceCredits = true;
    }
  });

  it('offers Upgrade on the daily limit, and none on an unrelated error after it', () => {
    renderHook(() => useRealtimeCallErrorToast(true));
    fail('Daily minutes used', { errorCode: VOICE_FREE_DAILY_LIMIT_ERROR_CODE });
    expect(h.toastError).toHaveBeenLastCalledWith('Daily minutes used', {
      action: { label: 'Upgrade', onClick: expect.any(Function) },
    });
    act(() => useRealtimeVoiceStore.setState({ ...idle }));
    fail('Boom');
    expect(h.toastError).toHaveBeenLastCalledWith('Boom');
  });

  it('toasts the same message again after the error clears', () => {
    renderHook(() => useRealtimeCallErrorToast(true));
    fail('Boom');
    act(() => useRealtimeVoiceStore.setState({ ...idle }));
    fail('Boom');
    expect(h.toastError).toHaveBeenCalledTimes(2);
  });

  it('does not toast a dropped call, which the bar shows itself', () => {
    renderHook(() => useRealtimeCallErrorToast(true));
    fail('The call was disconnected.', { dropped: true });
    expect(h.toastError).not.toHaveBeenCalled();
  });

  it('does not toast when disabled', () => {
    renderHook(() => useRealtimeCallErrorToast(false));
    fail('Out of credits');
    expect(h.toastError).not.toHaveBeenCalled();
  });
});
