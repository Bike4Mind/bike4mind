import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

import { SiteListsEditor } from './SiteListsEditor';

const appTheme = extendTheme({ ...getThemeConfig() });

const renderEditor = (props: Partial<React.ComponentProps<typeof SiteListsEditor>> = {}) => {
  const handlers = {
    onListChange: vi.fn(),
    onUnlistedSourcesChange: vi.fn(),
    onAutoAdmitTrustedChange: vi.fn(),
  };
  render(
    <CssVarsProvider theme={appTheme}>
      <SiteListsEditor
        lists={{ trusted: [], review: [], blocked: [] }}
        unlistedSources="review"
        autoAdmitTrusted={false}
        {...handlers}
        {...props}
      />
    </CssVarsProvider>
  );
  return handlers;
};

describe('SiteListsEditor', () => {
  it('shows the three lists by title alone', () => {
    renderEditor();
    for (const [key, title] of [
      ['trusted', 'Always use'],
      ['review', 'Ask me first'],
      ['blocked', 'Never use'],
    ]) {
      const column = within(screen.getByTestId(`research-sites-${key}-column`));
      expect(column.getByText(title)).toBeInTheDocument();
    }
    expect(screen.queryByText('Always grab')).not.toBeInTheDocument();
  });

  it('places the auto-add switch under the columns, not inside Always use', () => {
    renderEditor({ lists: { trusted: ['a.com'], review: [], blocked: [] } });
    const toggle = screen.getByTestId('datalake-research-auto-admit-toggle');
    expect(
      within(screen.getByTestId('research-sites-trusted-column')).queryByTestId('datalake-research-auto-admit-toggle')
    ).toBeNull();
    expect(
      within(screen.getByTestId('datalake-research-auto-admit-group')).getByTestId(
        'datalake-research-auto-admit-toggle'
      )
    ).toBe(toggle);
  });

  it('names the auto-add switch by its visible label', () => {
    renderEditor();
    expect(screen.getByRole('switch', { name: 'Add trusted results automatically' })).toBe(
      screen.getByTestId('datalake-research-auto-admit-toggle')
    );
  });

  it('rejects a bare word', () => {
    const { onListChange } = renderEditor();
    const input = screen.getByTestId('research-sites-trusted-input');
    fireEvent.change(input, { target: { value: 'reuters' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onListChange).not.toHaveBeenCalled();
    expect(screen.getByTestId('research-sites-trusted-rejected')).toHaveTextContent('Not added: reuters');
  });

  it('says when a pasted page URL was reduced to its site', () => {
    const { onListChange } = renderEditor();
    const input = screen.getByTestId('research-sites-review-input');
    fireEvent.change(input, { target: { value: 'https://example.com/blog/post' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onListChange).toHaveBeenCalledWith('review', ['example.com']);
    expect(screen.getByTestId('research-sites-review-adjusted')).toHaveTextContent(
      'https://example.com/blog/post was added as example.com'
    );
  });

  it('adds no note when the reduced site is already listed', () => {
    const { onListChange } = renderEditor({ lists: { trusted: [], review: ['example.com'], blocked: [] } });
    const input = screen.getByTestId('research-sites-review-input');
    fireEvent.change(input, { target: { value: 'https://example.com/blog/post' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onListChange).not.toHaveBeenCalled();
    expect(screen.queryByTestId('research-sites-review-adjusted')).toBeNull();
  });

  it('adds no note when only the scheme or a trailing slash was dropped', () => {
    renderEditor();
    const input = screen.getByTestId('research-sites-review-input');
    fireEvent.change(input, { target: { value: 'https://example.com/' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.queryByTestId('research-sites-review-adjusted')).toBeNull();
  });

  it('names each list input by its title', () => {
    renderEditor();
    expect(screen.getByLabelText('Never use')).toBe(screen.getByTestId('research-sites-blocked-input'));
  });

  it('reports an added site against the right list, normalised', () => {
    const { onListChange } = renderEditor({ lists: { trusted: [], review: ['a.com'], blocked: [] } });
    const input = screen.getByTestId('research-sites-review-input');
    fireEvent.change(input, { target: { value: 'https://www.b.org/x' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onListChange).toHaveBeenCalledWith('review', ['a.com', 'b.org']);
  });

  it('changes what happens to sites on no list', () => {
    const { onUnlistedSourcesChange } = renderEditor();
    fireEvent.click(screen.getByTestId('research-sites-unlisted-select'));
    fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: 'Skip' }));
    expect(onUnlistedSourcesChange).toHaveBeenCalledWith('drop');
  });

  it('keeps the auto-add switch below the lists, disabled with its reason while the list is empty', () => {
    renderEditor();
    const column = screen.getByTestId('datalake-research-auto-admit-group');
    expect(within(column).getByTestId('datalake-research-auto-admit-toggle')).toBeDisabled();
    expect(within(column).getByTestId('datalake-research-auto-admit-disabled-reason')).toBeInTheDocument();
  });
});
