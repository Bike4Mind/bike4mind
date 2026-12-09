import { describe, it, expect, vi } from 'vitest';
import type { ReactNode } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import SearchBarWithToggle from './SearchBarWithToggle';

const appTheme = extendTheme({ ...getThemeConfig() });
const Wrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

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
  // The notebook's "Clear search" button empties the store, not this input. A debounce still
  // pending from typing must not put the old query back afterwards.
  it('empties when the owner clears the value, and drops a pending debounce', () => {
    vi.useFakeTimers();
    try {
      const handleChange = vi.fn();
      const view = (value: string) => (
        <Wrapper>
          <SearchBarWithToggle handleChange={handleChange} value={value} placeHolder="Search" />
        </Wrapper>
      );
      const { rerender } = render(view('notes'));
      const input = screen.getByRole('textbox', { name: 'Search' }) as HTMLInputElement;
      fireEvent.change(input, { target: { value: 'notesx' } });

      rerender(view(''));
      expect(input.value).toBe('');

      vi.advanceTimersByTime(5000);
      expect(handleChange).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops a pending debounce when its own clear button is used', () => {
    vi.useFakeTimers();
    try {
      const handleChange = vi.fn();
      render(
        <Wrapper>
          <SearchBarWithToggle handleChange={handleChange} value="" placeHolder="Search" />
        </Wrapper>
      );
      const input = screen.getByRole('textbox', { name: 'Search' }) as HTMLInputElement;
      fireEvent.change(input, { target: { value: 'abc' } });
      vi.advanceTimersByTime(150);
      fireEvent.click(screen.getByTestId('search-clear-btn'));

      vi.advanceTimersByTime(5000);
      expect(input.value).toBe('');
      expect(handleChange).not.toHaveBeenCalledWith('abc');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the typed text when the owner echoes it back as the value', () => {
    vi.useFakeTimers();
    try {
      const handleChange = vi.fn();
      const view = (value: string) => (
        <Wrapper>
          <SearchBarWithToggle handleChange={handleChange} value={value} placeHolder="Search" />
        </Wrapper>
      );
      const { rerender } = render(view(''));
      const input = screen.getByRole('textbox', { name: 'Search' }) as HTMLInputElement;
      fireEvent.change(input, { target: { value: 'notesx' } });
      vi.advanceTimersByTime(5000);
      expect(handleChange).toHaveBeenLastCalledWith('notesx');

      rerender(view('notesx'));
      expect(input.value).toBe('notesx');
    } finally {
      vi.useRealTimers();
    }
  });
});
