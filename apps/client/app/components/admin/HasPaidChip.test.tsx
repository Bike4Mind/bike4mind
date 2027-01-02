import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { HasPaidChip, paidChipOf } from './HasPaidChip';

const appTheme = extendTheme({ ...getThemeConfig() });
const entry = (userId: string, hasPaid: boolean, paymentFlagged: boolean | null) =>
  [userId, { userId, hasPaid, paymentFlagged }] as const;

const show = (userIds: string[], ...entries: ReturnType<typeof entry>[]) => {
  const paid = paidChipOf(userIds, new Map(entries));
  render(<CssVarsProvider theme={appTheme}>{paid && <HasPaidChip paid={paid} testId="chip" />}</CssVarsProvider>);
};

describe('HasPaidChip', () => {
  it.each([
    [['a'], [entry('a', true, false)], 'Has paid', 'This account bought credits or paid for a subscription.'],
    [
      ['a'],
      [entry('a', true, true)],
      'Paid, flagged',
      'This account paid, but a payment was refunded, disputed or flagged as risky.',
    ],
    [
      ['a', 'b'],
      [entry('a', true, false), entry('b', true, false)],
      'Has paid',
      'Each of these accounts bought credits or paid for a subscription.',
    ],
    [
      ['a', 'b'],
      [entry('a', true, false), entry('b', true, true)],
      'Paid, flagged',
      'These accounts paid, but a payment was refunded, disputed or flagged as risky.',
    ],
  ])('says so for %j', async (userIds, entries, label, tooltip) => {
    show(userIds, ...entries);
    const chip = screen.getByTestId('chip');
    expect(chip).toHaveTextContent(label);
    expect(chip).toHaveAttribute('aria-label', label);
    expect(chip).toHaveAttribute('tabindex', '0');
    fireEvent.mouseOver(chip);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(tooltip);
    expect(chip).toHaveAccessibleDescription(tooltip);
  });

  it.each([
    ['has not paid', ['a'], [entry('a', false, null)]],
    ['is not known to have paid', ['a'], []],
    ['paid but its flags are unread', ['a'], [entry('a', true, null)]],
    ['shares the row with one that has not', ['a', 'b'], [entry('a', true, false), entry('b', false, null)]],
  ])('is hidden when an account %s', (_name, userIds, entries) => {
    show(userIds, ...entries);
    expect(screen.queryByTestId('chip')).toBeNull();
  });
});
