import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { AccountSpendLine } from './AccountSpendLine';

const appTheme = extendTheme({ ...getThemeConfig() });

const renderLine = (spentSinceDetection?: number) =>
  render(
    <CssVarsProvider theme={appTheme}>
      <AccountSpendLine
        balance={377}
        spent30d={1623}
        activity={undefined}
        spentSinceDetection={spentSinceDetection}
        testId="line"
      />
    </CssVarsProvider>
  );

describe('AccountSpendLine spending-now badge', () => {
  it('shows the badge with the credits charged since detection in its tooltip', async () => {
    renderLine(1623.4);

    const badge = screen.getByTestId('line-spending-now');
    expect(badge).toHaveTextContent('Spending now');
    expect(badge).toHaveAttribute('aria-label', 'Spending now');
    expect(badge).toHaveAttribute('tabindex', '0');
    fireEvent.mouseOver(badge);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      'Credits were charged to this account after this detection. 1,623 credits since detection.'
    );
  });

  it('describes spend when the badge receives keyboard focus', async () => {
    renderLine(0.25);

    const badge = screen.getByTestId('line-spending-now');
    const matches = badge.matches.bind(badge);
    // jsdom focuses the span on Tab but does not apply the browser's keyboard modality.
    vi.spyOn(badge, 'matches').mockImplementation(selector => selector === ':focus-visible' || matches(selector));
    await userEvent.setup().tab();
    expect(badge).toHaveFocus();
    const tooltip = await screen.findByRole('tooltip');
    expect(badge).toHaveAccessibleDescription(tooltip.textContent);
    expect(tooltip).toHaveTextContent('<1 credit since detection');
  });

  it('uses the singular for one credit', async () => {
    renderLine(1);

    fireEvent.mouseOver(screen.getByTestId('line-spending-now'));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('1 credit since detection.');
  });

  it.each([undefined, 0])('shows no badge when the credits since detection are %s', spent => {
    renderLine(spent);

    expect(screen.getByTestId('line-text')).toHaveTextContent('balance 377 credits | spent 1,623 in 30d');
    expect(screen.queryByTestId('line-spending-now')).toBeNull();
  });
});
