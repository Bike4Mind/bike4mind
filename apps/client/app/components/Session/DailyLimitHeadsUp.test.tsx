import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { ModelInfo } from '@bike4mind/common';
import { getThemeConfig } from '../../utils/themes';
import { useDailyAllowance } from '../../stores/useDailyAllowance';
import { useDailyLimitSwitch } from '../../stores/useDailyLimitSwitch';

const { trackUpsell, accountRef, estimateRef } = vi.hoisted(() => ({
  trackUpsell: vi.fn(),
  accountRef: { current: { kind: 'unsubscribed' } as { kind: string } },
  estimateRef: { current: { creditsPerAnswer: 20, admissionCredits: 30 } },
}));
vi.mock('@client/app/utils/funnelEvents', () => ({ trackUpsell }));
vi.mock('@client/app/utils/creditEstimate', async importActual => ({
  ...(await importActual<typeof import('@client/app/utils/creditEstimate')>()),
  modelCreditEstimate: (model: ModelInfo) => ({
    admissionCredits: estimateRef.current.admissionCredits,
    answer: { modelName: model.name, creditsPerAnswer: estimateRef.current.creditsPerAnswer },
  }),
}));
vi.mock('./CreditOfferActions', () => ({
  CREDIT_OFFER_SURFACES: { dailyLimitHeadsUp: 'daily_limit_heads_up' },
  useCreditOfferAccount: () => accountRef.current,
  CreditOfferActions: ({ trigger, surface }: { trigger: string; surface: string }) => (
    <div data-testid="credit-offer-actions" data-trigger={trigger} data-surface={surface} />
  ),
}));

import { DailyLimitHeadsUp, dailyAnswersLeft } from './DailyLimitHeadsUp';

const NOW = Date.parse('2026-11-24T20:00:00.000Z');
const RESET = Date.parse('2026-11-25T00:00:00.000Z');
const models = [
  { id: 'haiku', name: 'Haiku' },
  { id: 'opus', name: 'Opus' },
] as ModelInfo[];
const appTheme = extendTheme({ ...getThemeConfig() });
const note = (props: Partial<React.ComponentProps<typeof DailyLimitHeadsUp>> = {}) => (
  <CssVarsProvider theme={appTheme}>
    <DailyLimitHeadsUp
      userId="u1"
      sessionId="s-1"
      selectedModelId="haiku"
      models={models}
      credits={5000}
      inputTokens={1000}
      selectedMaxTokens={1000}
      {...props}
    />
  </CssVarsProvider>
);
const shown = () => screen.queryByTestId('daily-limit-heads-up');

describe('dailyAnswersLeft', () => {
  const estimate = { answer: { modelName: 'Haiku', creditsPerAnswer: 20 }, admissionCredits: 30 };

  it.each([
    [100, null],
    [99, 3],
    [80, 3],
    [60, 2],
    [40, 1],
    [21, 1],
    [20, null],
    [0, null],
  ])('with %i credits left before the turn, gives %s', (remaining, expected) => {
    expect(dailyAnswersLeft(remaining, estimate, 5000)).toBe(expected);
  });

  it('stays quiet when the balance runs out before the allowance', () => {
    expect(dailyAnswersLeft(80, estimate, 69)).toBeNull();
    expect(dailyAnswersLeft(80, estimate, 70)).toBe(3);
  });

  it('stays quiet for an unpriced or free model', () => {
    expect(dailyAnswersLeft(80, { answer: null, admissionCredits: 0 }, 5000)).toBeNull();
    expect(dailyAnswersLeft(80, { ...estimate, admissionCredits: null }, 5000)).toBeNull();
  });
});

describe('DailyLimitHeadsUp', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    window.localStorage.clear();
    trackUpsell.mockClear();
    accountRef.current = { kind: 'unsubscribed' };
    useDailyLimitSwitch.getState().clear();
    useDailyAllowance.getState().record({ userId: 'u1', modelId: 'haiku', remainingCredits: 80, resetAt: RESET });
  });
  afterEach(() => vi.useRealTimers());

  it('says how many answers are left and offers Pro', () => {
    render(note());
    expect(shown()).toHaveTextContent('About 3 free answers left today on Haiku');
    expect(shown()).toHaveTextContent('Your free limit resets at midnight UTC. Pro removes the daily limit.');
    expect(screen.getByTestId('credit-offer-actions')).toHaveAttribute('data-trigger', 'limit_near');
    expect(screen.getByTestId('credit-offer-actions')).toHaveAttribute('data-surface', 'daily_limit_heads_up');
  });

  it('uses the singular for the last answer', () => {
    useDailyAllowance.getState().record({ userId: 'u1', modelId: 'haiku', remainingCredits: 40, resetAt: RESET });
    render(note());
    expect(shown()).toHaveTextContent('About 1 free answer left today');
  });

  it.each(['org', 'subscriber', 'pending'])('is hidden for a %s account', kind => {
    accountRef.current = { kind };
    render(note());
    expect(shown()).toBeNull();
  });

  it('is hidden with no allowance, for another user, and on another model', () => {
    const { rerender } = render(note({ userId: 'u2' }));
    expect(shown()).toBeNull();
    rerender(note({ selectedModelId: 'opus' }));
    expect(shown()).toBeNull();
    rerender(note());
    expect(shown()).not.toBeNull();
    act(() => useDailyAllowance.getState().clear());
    expect(shown()).toBeNull();
  });

  it('gives way to the switch notice', () => {
    useDailyLimitSwitch.getState().record('s-1', { from: 'opus', to: 'haiku', reason: 'daily_limit' });
    render(note());
    expect(shown()).toBeNull();
  });

  it('goes away at the UTC reset', () => {
    render(note());
    act(() => void vi.advanceTimersByTime(RESET - NOW - 1));
    expect(shown()).not.toBeNull();
    act(() => void vi.advanceTimersByTime(1));
    expect(shown()).toBeNull();
  });

  it('stays dismissed for the day across remounts, for that user only, and reports it', () => {
    const { unmount } = render(note());
    fireEvent.click(screen.getByTestId('daily-limit-heads-up-dismiss'));
    expect(shown()).toBeNull();
    expect(trackUpsell).toHaveBeenCalledExactlyOnceWith('dismiss', {
      surface: 'daily_limit_heads_up',
      trigger: 'limit_near',
    });
    unmount();

    const second = render(note());
    expect(shown()).toBeNull();
    second.unmount();

    useDailyAllowance.getState().record({ userId: 'u2', modelId: 'haiku', remainingCredits: 80, resetAt: RESET });
    render(note({ userId: 'u2' }));
    expect(shown()).not.toBeNull();
  });
});
