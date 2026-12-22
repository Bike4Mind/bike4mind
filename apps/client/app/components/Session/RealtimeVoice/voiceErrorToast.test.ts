import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';

const h = vi.hoisted(() => ({ toastError: vi.fn(), openView: vi.fn(), enforceCredits: true }));

vi.mock('sonner', () => ({ toast: { error: h.toastError } }));
vi.mock('@client/app/components/subscription/BillingDeepLinkModals', () => ({
  useBillingView: () => ({ openView: h.openView }),
}));
vi.mock('@client/app/hooks/data/settings', () => ({
  useGetSettingsValue: (key: string) => (key === 'enforceCredits' ? h.enforceCredits : undefined),
}));

import { VOICE_FREE_PAUSED_MESSAGE } from '@bike4mind/common';
import { useShowVoiceErrorToast } from './voiceErrorToast';

const show = (message: string) => renderHook(() => useShowVoiceErrorToast()).result.current(message);

describe('useShowVoiceErrorToast', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.enforceCredits = true;
  });

  it('adds an Upgrade action that opens the plans view to the free-tier pause where billing is on', () => {
    show(VOICE_FREE_PAUSED_MESSAGE);
    expect(h.toastError).toHaveBeenCalledWith(VOICE_FREE_PAUSED_MESSAGE, {
      action: { label: 'Upgrade', onClick: expect.any(Function) },
    });
    h.toastError.mock.calls[0][1].action.onClick();
    expect(h.openView).toHaveBeenCalledWith('plans');
  });

  it('shows the pause without an Upgrade action where billing is off', () => {
    h.enforceCredits = false;
    show(VOICE_FREE_PAUSED_MESSAGE);
    expect(h.toastError).toHaveBeenCalledWith(VOICE_FREE_PAUSED_MESSAGE);
  });

  it('shows any other error as a plain toast', () => {
    show('Voice is busy right now. Try again in a few minutes.');
    expect(h.toastError).toHaveBeenCalledWith('Voice is busy right now. Try again in a few minutes.');
  });
});
