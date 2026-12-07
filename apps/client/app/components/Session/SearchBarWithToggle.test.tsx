import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import SearchBarWithToggle from './SearchBarWithToggle';

const appTheme = extendTheme({ ...getThemeConfig() });

describe('SearchBarWithToggle', () => {
  it('names the icon-only buttons and the input for assistive tech', () => {
    render(
      <CssVarsProvider theme={appTheme}>
        <SearchBarWithToggle handleChange={vi.fn()} placeHolder="Search agents" />
      </CssVarsProvider>
    );
    expect(screen.getByTestId('search-toggle-btn').getAttribute('aria-label')).toBe('Search agents');
    expect(screen.getByTestId('search-clear-btn').getAttribute('aria-label')).toBe('Clear search');
    expect(screen.getByRole('textbox', { name: 'Search agents' })).toBeTruthy();
  });
});
