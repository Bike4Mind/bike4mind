import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import MonthlySpendCapModal, { formatMonthlySpend } from './MonthlySpendCapModal';

const appTheme = extendTheme({ ...getThemeConfig() });

const renderModal = (currentCap: number | null, onSave = vi.fn()) => {
  render(
    <CssVarsProvider theme={appTheme}>
      <MonthlySpendCapModal
        open
        onClose={vi.fn()}
        subjectName="My MCP client"
        currentCap={currentCap}
        spentCredits={120}
        saving={false}
        onSave={onSave}
      />
    </CssVarsProvider>
  );
  return onSave;
};

const input = () => screen.getByTestId('monthly-spend-cap-input') as HTMLInputElement;
const save = () => screen.getByTestId('monthly-spend-cap-save-btn');

describe('MonthlySpendCapModal', () => {
  it('opens on the saved cap and shows the month spend against it', () => {
    renderModal(500);
    expect(input().value).toBe('500');
    expect(screen.getByTestId('monthly-spend-cap-spent').textContent).toContain('120 / 500 credits this month');
  });

  it('saves a new whole-number cap', () => {
    const onSave = renderModal(null);
    fireEvent.change(input(), { target: { value: '2500' } });
    fireEvent.click(save());
    expect(onSave).toHaveBeenCalledWith(2500);
  });

  it('clears the cap when the field is emptied', () => {
    const onSave = renderModal(500);
    fireEvent.change(input(), { target: { value: '' } });
    fireEvent.click(save());
    expect(onSave).toHaveBeenCalledWith(null);
  });

  it.each(['0', '-5', '1.5', '1e3'])('refuses %s as a cap', value => {
    const onSave = renderModal(null);
    fireEvent.change(input(), { target: { value } });
    expect(save()).toBeDisabled();
    fireEvent.click(save());
    expect(onSave).not.toHaveBeenCalled();
  });
});

describe('formatMonthlySpend', () => {
  it('shows the spend alone when there is no cap', () => {
    expect(formatMonthlySpend(1234.4, null)).toBe('1,234 credits this month');
  });
});
