import type { ReactNode } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import NotebookSearchEmptyState, { shouldShowSearchEmptyState } from './NotebookSearchEmptyState';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

describe('NotebookSearchEmptyState', () => {
  it('names the term and clears the search', () => {
    const onClear = vi.fn();
    render(<NotebookSearchEmptyState term="zzqq nomatch" onClear={onClear} />, { wrapper: TestWrapper });

    expect(screen.getByTestId('notebook-search-empty-state-message').textContent).toBe(
      'No messages match "zzqq nomatch"'
    );
    fireEvent.click(screen.getByTestId('notebook-search-clear-btn'));
    expect(onClear).toHaveBeenCalledTimes(1);
  });
});

describe('shouldShowSearchEmptyState', () => {
  it('shows only for an active search that left nothing and is not loading', () => {
    expect(shouldShowSearchEmptyState({ searchTerm: 'x', filteredCount: 0, isFetching: false })).toBe(true);
    expect(shouldShowSearchEmptyState({ searchTerm: '', filteredCount: 0, isFetching: false })).toBe(false);
    expect(shouldShowSearchEmptyState({ searchTerm: 'x', filteredCount: 1, isFetching: false })).toBe(false);
    expect(shouldShowSearchEmptyState({ searchTerm: 'x', filteredCount: 0, isFetching: true })).toBe(false);
  });
});
