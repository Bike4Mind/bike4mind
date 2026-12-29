import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { AccountSpendLine } from './AccountSpendLine';
import { rowSpending, type SpendingNow } from './SpendingNowChip';

const appTheme = extendTheme({ ...getThemeConfig() });

const renderLine = (spending?: SpendingNow) =>
  render(
    <CssVarsProvider theme={appTheme}>
      <AccountSpendLine balance={377} spent30d={1623} activity={undefined} spending={spending} testId="line" />
    </CssVarsProvider>
  );

describe('AccountSpendLine spending-now badge', () => {
  it('shows the badge with the credits charged since detection in its tooltip', async () => {
    renderLine(rowSpending({ credits: 1623.4, organizationCredits: 0 }));

    const badge = screen.getByTestId('line-spending-now');
    expect(badge).toHaveTextContent('Spending now');
    expect(badge).toHaveAttribute('aria-label', 'Spending now');
    expect(badge).toHaveAttribute('tabindex', '0');
    fireEvent.mouseOver(badge);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      'This account used 1,623 credits after this detection.'
    );
  });

  it('describes spend when the badge receives keyboard focus', async () => {
    renderLine(rowSpending({ credits: 0.25, organizationCredits: 0 }));

    const badge = screen.getByTestId('line-spending-now');
    const matches = badge.matches.bind(badge);
    // jsdom focuses the span on Tab but does not apply the browser's keyboard modality.
    vi.spyOn(badge, 'matches').mockImplementation(selector => selector === ':focus-visible' || matches(selector));
    await userEvent.setup().tab();
    expect(badge).toHaveFocus();
    const tooltip = await screen.findByRole('tooltip');
    expect(badge).toHaveAccessibleDescription(tooltip.textContent);
    expect(tooltip).toHaveTextContent('<1 credit after this detection');
  });

  it('says when the spend could not be read', async () => {
    renderLine({ status: 'unknown' });

    const badge = screen.getByTestId('line-spending-now');
    expect(badge).toHaveTextContent('Spending unknown');
    fireEvent.mouseOver(badge);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Usage since detection could not be read.');
  });

  it('shows no badge without spend since detection', () => {
    renderLine();

    expect(screen.getByTestId('line-text')).toHaveTextContent('balance 377 credits | spent 1,623 in 30d');
    expect(screen.queryByTestId('line-spending-now')).toBeNull();
  });
});
