import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { ModelInfo } from '@bike4mind/common';
import { getThemeConfig } from '../../utils/themes';
import { useDailyLimitSwitch } from '../../stores/useDailyLimitSwitch';

const { selectSessionModel } = vi.hoisted(() => ({ selectSessionModel: vi.fn() }));
vi.mock('@client/app/contexts/LLMContext', () => ({ useLLM: { getState: () => ({ selectSessionModel }) } }));
vi.mock('./CreditOfferActions', () => ({
  CREDIT_OFFER_SURFACES: { dailyLimitSwitch: 'daily_limit_switch' },
  CreditOfferActions: ({ trigger }: { trigger: string }) => (
    <div data-testid="credit-offer-actions" data-trigger={trigger} />
  ),
}));

import { DailyLimitSwitchNotice } from './DailyLimitSwitchNotice';

const models = [
  { id: 'frontier', name: 'Frontier' },
  { id: 'cheap', name: 'Cheap' },
] as ModelInfo[];
const appTheme = extendTheme({ ...getThemeConfig() });
const notice = (selectedModelId: string, sessionId = 's-1') => (
  <CssVarsProvider theme={appTheme}>
    <DailyLimitSwitchNotice sessionId={sessionId} selectedModelId={selectedModelId} models={models} />
  </CssVarsProvider>
);

describe('DailyLimitSwitchNotice', () => {
  beforeEach(() => {
    selectSessionModel.mockReset();
    useDailyLimitSwitch.getState().clear();
    useDailyLimitSwitch.getState().record('s-1', { from: 'frontier', to: 'cheap', reason: 'daily_limit' });
  });

  it('moves the picker to the switched model once and explains it with an upgrade action', () => {
    const { rerender } = render(notice('frontier'));
    expect(selectSessionModel).toHaveBeenCalledExactlyOnceWith('cheap', models[1]);

    rerender(notice('cheap'));
    expect(screen.getByTestId('daily-limit-switch-notice')).toHaveTextContent('Switched to Cheap');
    expect(screen.getByTestId('daily-limit-switch-notice')).toHaveTextContent('Pro removes the daily limit.');
    expect(screen.getByTestId('credit-offer-actions')).toHaveAttribute('data-trigger', 'limit_hit');

    // Going back to the first model is the user's choice; the notice must not undo it.
    rerender(notice('frontier'));
    expect(selectSessionModel).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('daily-limit-switch-notice')).toBeNull();
  });

  it('leaves a model picked while the send was in flight alone', () => {
    render(notice('other'));
    expect(selectSessionModel).not.toHaveBeenCalled();
    expect(screen.queryByTestId('daily-limit-switch-notice')).toBeNull();
  });

  it('does nothing in another chat', () => {
    render(notice('frontier', 's-2'));
    expect(selectSessionModel).not.toHaveBeenCalled();
  });

  it('explains an empty balance without promising a daily reset', () => {
    useDailyLimitSwitch.getState().record('s-1', { from: 'frontier', to: 'cheap', reason: 'out_of_credits' });
    render(notice('cheap'));
    expect(screen.getByTestId('daily-limit-switch-notice')).toHaveTextContent('You are out of credits');
    expect(screen.getByTestId('daily-limit-switch-notice')).not.toHaveTextContent('midnight');
    expect(screen.getByTestId('daily-limit-switch-notice')).not.toHaveTextContent('Pro removes');
    expect(screen.getByTestId('credit-offer-actions')).not.toHaveAttribute('data-trigger');
  });

  it('goes away when dismissed', () => {
    render(notice('cheap'));
    fireEvent.click(screen.getByTestId('daily-limit-switch-dismiss'));
    expect(screen.queryByTestId('daily-limit-switch-notice')).toBeNull();
  });
});
