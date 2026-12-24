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

import {
  VOICE_FREE_DAILY_LIMIT_ERROR_CODE,
  VOICE_FREE_PAUSED_ERROR_CODE,
  VOICE_FREE_PAUSED_MESSAGE,
} from '@bike4mind/common';
import { useShowVoiceErrorToast } from './voiceErrorToast';

const show = (message: string, errorCode?: string | null) =>
  renderHook(() => useShowVoiceErrorToast()).result.current(message, errorCode);

describe('useShowVoiceErrorToast', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.enforceCredits = true;
  });

  it.each([VOICE_FREE_PAUSED_ERROR_CODE, VOICE_FREE_DAILY_LIMIT_ERROR_CODE])(
    'adds an Upgrade action that opens the plans view to %s where billing is on',
    errorCode => {
      show('server text', errorCode);
      expect(h.toastError).toHaveBeenCalledWith('server text', {
        action: { label: 'Upgrade', onClick: expect.any(Function) },
      });
      h.toastError.mock.calls[0][1].action.onClick();
      expect(h.openView).toHaveBeenCalledWith('plans');
    }
  );

  it.each([VOICE_FREE_PAUSED_ERROR_CODE, VOICE_FREE_DAILY_LIMIT_ERROR_CODE])(
    'shows %s without an Upgrade action where billing is off',
    errorCode => {
      h.enforceCredits = false;
      show('server text', errorCode);
      expect(h.toastError).toHaveBeenCalledWith('server text');
    }
  );

  it('goes by the code, not the text', () => {
    show(VOICE_FREE_PAUSED_MESSAGE, null);
    expect(h.toastError).toHaveBeenCalledWith(VOICE_FREE_PAUSED_MESSAGE);
  });

  it('shows any other error as a plain toast', () => {
    show('Voice is busy right now. Try again in a few minutes.', 'voice_capacity_reached');
    expect(h.toastError).toHaveBeenCalledWith('Voice is busy right now. Try again in a few minutes.');
  });
});
