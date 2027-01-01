import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { ModelInfo } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import { estimateAnswerCount, modelAnswerCost } from '@client/app/utils/creditEstimate';

const { trackUpsell } = vi.hoisted(() => ({ trackUpsell: vi.fn() }));
vi.mock('@client/app/utils/funnelEvents', () => ({ trackUpsell }));

import LockedModelsSection from './LockedModelsSection';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const PLAN = { name: 'Professional', monthlyCredits: 50_000 };
const PRICING = { 200_000: { input: 0.000005, output: 0.000025 } };

const locked = (id: string, reason: 'requires_paid_plan' | 'org_policy', extra: Partial<ModelInfo> = {}) =>
  ({ id, name: id, type: 'text', access: { locked: true, reason }, ...extra }) as unknown as ModelInfo;

const renderSection = (models: ModelInfo[], onUpgrade?: (model?: ModelInfo) => void) =>
  render(<LockedModelsSection models={models} onUpgrade={onUpgrade} plan={PLAN} />, { wrapper: TestWrapper });

describe('LockedModelsSection', () => {
  beforeEach(() => trackUpsell.mockClear());

  it('keeps org-locked rows inert, with the org reason and no offer', () => {
    renderSection([locked('blocked', 'org_policy', { pricing: PRICING })], vi.fn());

    const row = screen.getByTestId('org-locked-model-row-blocked');
    expect(screen.getByText('Not allowed by your organization')).toBeTruthy();
    expect(row.getAttribute('title')).toBe('Your organization does not allow this model');
    expect(within(row).queryByRole('button')).toBeNull();
    expect(screen.queryByTestId('locked-models-upgrade-btn')).toBeNull();
    expect(screen.queryByTestId('locked-models-section')).toBeNull();
    expect(trackUpsell).not.toHaveBeenCalled();
  });

  it('upgrades for the clicked model, and for none from the group button', () => {
    const onUpgrade = vi.fn();
    const paid = locked('paid', 'requires_paid_plan');
    renderSection([paid, locked('blocked', 'org_policy')], onUpgrade);

    expect(screen.queryByTestId('locked-model-row-blocked')).toBeNull();
    fireEvent.click(screen.getByTestId('locked-model-row-paid-btn'));
    expect(onUpgrade).toHaveBeenLastCalledWith(paid);
    fireEvent.click(screen.getByTestId('locked-models-upgrade-btn'));
    expect(onUpgrade).toHaveBeenLastCalledWith(undefined);
    expect(onUpgrade).toHaveBeenCalledTimes(2);
  });

  it('reports the offer being shown and which model was clicked', () => {
    renderSection([locked('paid', 'requires_paid_plan')], vi.fn());
    const offer = { surface: 'locked_models', trigger: 'locked_model', plan: 'Professional' };

    expect(trackUpsell).toHaveBeenCalledExactlyOnceWith('impression', offer);
    fireEvent.click(screen.getByTestId('locked-model-row-paid-btn'));
    expect(trackUpsell).toHaveBeenLastCalledWith('click', { ...offer, model: 'paid' });
  });

  it('shows the estimate the plan credits give at the model price', () => {
    const model = locked('priced', 'requires_paid_plan', { pricing: PRICING });
    renderSection([model], vi.fn());

    const expected = estimateAnswerCount(PLAN.monthlyCredits, modelAnswerCost(model)!.creditsPerAnswer);
    expect(expected).toBeGreaterThan(1);
    expect(screen.getByTestId('locked-model-row-priced-estimate').textContent).toBe(
      `About ${expected.toLocaleString('en-US')} answers a month`
    );
    expect(screen.getByTestId('locked-models-estimate-note')).toBeTruthy();
  });

  it('gives no answer estimate for an unpriced or non-text model', () => {
    renderSection(
      [
        locked('unpriced', 'requires_paid_plan'),
        locked('picture', 'requires_paid_plan', { type: 'image', pricing: PRICING }),
      ],
      vi.fn()
    );

    expect(screen.queryByTestId('locked-model-row-unpriced-estimate')).toBeNull();
    expect(screen.queryByTestId('locked-model-row-picture-estimate')).toBeNull();
    expect(screen.queryByTestId('locked-models-estimate-note')).toBeNull();
  });

  it('explains the lock without an offer when there is no upgrade flow', () => {
    renderSection([locked('paid', 'requires_paid_plan', { pricing: PRICING })]);

    const row = screen.getByTestId('locked-model-row-paid');
    expect(screen.getByText('Available on paid plans')).toBeTruthy();
    expect(within(row).getByText('(requires a paid plan)')).toBeTruthy();
    expect(within(row).queryByRole('button')).toBeNull();
    expect(screen.queryByTestId('locked-model-row-paid-estimate')).toBeNull();
    expect(trackUpsell).not.toHaveBeenCalled();
  });

  it('renders nothing with no locked models', () => {
    const { container } = renderSection([]);

    expect(container.textContent).toBe('');
  });
});
