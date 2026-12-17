import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { TextSizeStepper } from './TextSizeStepper';

const userSettings = vi.hoisted(() => ({ textSize: 100, updatePreferences: vi.fn() }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
}));
vi.mock('@client/app/contexts/UserSettingsContext', () => ({
  useUserSettings: () => ({
    settings: { textSize: userSettings.textSize },
    updatePreferences: userSettings.updatePreferences,
  }),
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const renderAt = (textSize: number) => {
  userSettings.textSize = textSize;
  render(
    <CssVarsProvider theme={appTheme}>
      <TextSizeStepper testId="size" inMenu />
    </CssVarsProvider>
  );
};

describe('TextSizeStepper', () => {
  beforeEach(() => userSettings.updatePreferences.mockReset());

  it.each([
    ['size-larger-btn', 110],
    ['size-smaller-btn', 90],
  ])('saves the neighbouring step from %s', (testId, expected) => {
    renderAt(100);
    fireEvent.click(screen.getByTestId(testId));
    expect(userSettings.updatePreferences).toHaveBeenCalledWith({ textSize: expected });
  });

  it('resets to 100% from the percentage', () => {
    renderAt(125);
    expect(screen.getByTestId('size-reset-btn')).toHaveTextContent('125%');
    fireEvent.click(screen.getByTestId('size-reset-btn'));
    expect(userSettings.updatePreferences).toHaveBeenCalledWith({ textSize: 100 });
  });

  // aria-disabled keeps the button focusable, so stepping to the end does not drop keyboard focus.
  it.each([
    [150, 'size-larger-btn'],
    [90, 'size-smaller-btn'],
    [100, 'size-reset-btn'],
  ])('at %i%%, %s is inert but still focusable', (textSize, testId) => {
    renderAt(textSize);
    const button = screen.getByTestId(testId);
    expect(button).toHaveAttribute('aria-disabled', 'true');
    button.focus();
    expect(button).toHaveFocus();
    fireEvent.click(button);
    expect(userSettings.updatePreferences).not.toHaveBeenCalled();
  });
});
