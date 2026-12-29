import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { CommandSuggestions } from './CommandSuggestions';

const appTheme = extendTheme({ ...getThemeConfig() });

const numberStylesIn = (mode: 'light' | 'dark') => {
  render(
    <CssVarsProvider theme={appTheme} defaultMode={mode} modeStorageKey={`command-suggestions-test-${mode}`}>
      <CommandSuggestions
        input="/"
        onSelectSuggestion={vi.fn()}
        suggestions={[
          { command: '/first', description: 'First', example: 'a' },
          { command: '/second', description: 'Second', example: 'b' },
        ]}
      />
    </CssVarsProvider>
  );
  const [selected, other] = screen.getAllByTestId('command-suggestion-number').map(el => getComputedStyle(el));
  return { selected, other };
};

describe('CommandSuggestions number on the selected command', () => {
  it('uses green[950] text on a 10% green fill in light mode', () => {
    const { selected, other } = numberStylesIn('light');
    expect(selected.color).toBe('rgb(22, 114, 48)');
    expect(selected.backgroundColor).toBe('rgba(31, 184, 75, 0.1)');
    expect(other.color).not.toBe(selected.color);
  });

  it('keeps green[800] text on the 20% fill in dark mode', () => {
    const { selected } = numberStylesIn('dark');
    expect(selected.color).toBe('rgb(31, 184, 75)');
    expect(selected.backgroundColor).toBe('rgba(31, 184, 75, 0.2)');
  });
});
