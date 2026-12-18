import type { ReactNode } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import SearchBar from './SearchBar';

const appTheme = extendTheme({ ...getThemeConfig() });
const Wrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

describe('SearchBar clear button', () => {
  it('is exposed by name, clears the input and reports an empty value', () => {
    const handleChange = vi.fn();
    render(
      <Wrapper>
        <SearchBar handleChange={handleChange} debounceTimeout={0} />
      </Wrapper>
    );
    const input = screen.getByPlaceholderText('Search by name or tags') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'notes' } });
    expect(input.value).toBe('notes');

    const clear = screen.getByRole('button', { name: 'Clear search' });
    expect(clear.getAttribute('data-testid')).toBe('session-search-clear-btn');
    fireEvent.click(clear);

    expect(input.value).toBe('');
    expect(handleChange).toHaveBeenLastCalledWith('');
  });

  it('calls onClose when the clear button is used', () => {
    const onClose = vi.fn();
    render(
      <Wrapper>
        <SearchBar handleChange={vi.fn()} debounceTimeout={0} onClose={onClose} showSearchBar />
      </Wrapper>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
  // The notebook's "Clear search" button empties the store, not this input. A debounce still
  // pending from typing must not put the old query back afterwards.
  it('empties when the owner clears the value, and drops a pending debounce', () => {
    vi.useFakeTimers();
    try {
      const handleChange = vi.fn();
      const view = (value: string) => (
        <Wrapper>
          <SearchBar handleChange={handleChange} value={value} placeHolder="Search" aria-label="Search" />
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
          <SearchBar handleChange={handleChange} value="" placeHolder="Search" aria-label="Search" />
        </Wrapper>
      );
      const input = screen.getByRole('textbox', { name: 'Search' }) as HTMLInputElement;
      fireEvent.change(input, { target: { value: 'abc' } });
      vi.advanceTimersByTime(500);
      fireEvent.click(screen.getByTestId('session-search-clear-btn'));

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
          <SearchBar handleChange={handleChange} value={value} placeHolder="Search" aria-label="Search" />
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
