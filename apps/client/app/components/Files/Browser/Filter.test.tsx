import { act, fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';
import FileBrowserFilter from './Filter';

const appTheme = extendTheme({ ...getThemeConfig() });

const renderFilter = (type?: 'video') => {
  const onChange = vi.fn();
  render(
    <CssVarsProvider theme={appTheme}>
      <FileBrowserFilter value={type ? { filters: { type } } : undefined} onChange={onChange} />
    </CssVarsProvider>
  );
  return onChange;
};

const openTypeSelect = () => fireEvent.click(screen.getByRole('combobox'));

describe('FileBrowserFilter search box', () => {
  const searchInput = () => screen.getByTestId('file-browser-search-input').querySelector('input') as HTMLInputElement;

  it('empties when the parent clears the committed search', () => {
    const onChange = vi.fn();
    const ui = (search: string) => (
      <CssVarsProvider theme={appTheme}>
        <FileBrowserFilter value={{ search }} onChange={onChange} />
      </CssVarsProvider>
    );
    const { rerender } = render(ui('zzqq'));
    expect(searchInput().value).toBe('zzqq');

    rerender(ui(''));

    expect(searchInput().value).toBe('');
  });

  it('keeps a pending commit when a different filter instance is cleared externally', () => {
    vi.useFakeTimers();
    try {
      const onChangeA = vi.fn();
      const ui = (searchB: string) => (
        <CssVarsProvider theme={appTheme}>
          <FileBrowserFilter value={{}} onChange={onChangeA} />
          <FileBrowserFilter value={{ search: searchB }} onChange={vi.fn()} />
        </CssVarsProvider>
      );
      const { rerender } = render(ui('old'));
      const inputA = screen.getAllByTestId('file-browser-search-input')[0].querySelector('input') as HTMLInputElement;
      fireEvent.change(inputA, { target: { value: 'abc' } });

      rerender(ui(''));
      act(() => {
        vi.advanceTimersByTime(500);
      });

      expect(onChangeA).toHaveBeenCalledWith({ search: 'abc' });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('FileBrowserFilter file type', () => {
  it('emits type video when Video is selected', () => {
    const onChange = renderFilter();
    openTypeSelect();
    fireEvent.click(screen.getByRole('option', { name: 'Video' }));
    expect(onChange).toHaveBeenCalledWith({ filters: { type: 'video' } });
  });

  it('clears the type when all is selected', () => {
    const onChange = renderFilter('video');
    openTypeSelect();
    fireEvent.click(screen.getByRole('option', { name: 'All Files Type' }));
    expect(onChange).toHaveBeenCalledWith({ filters: { type: undefined } });
  });
});
