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
  it('shows the three lists with their titles and subtitles', () => {
    renderEditor();
    for (const [key, title, subtitle] of [
      ['trusted', 'Always use', 'Always grab'],
      ['review', 'Ask me first', 'Show me, let me decide'],
      ['blocked', 'Never use', 'Never listen to these'],
    ]) {
      const column = within(screen.getByTestId(`research-sites-${key}-column`));
      expect(column.getByText(title)).toBeInTheDocument();
      expect(column.getByText(subtitle)).toBeInTheDocument();
    }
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

  it('keeps the auto-add switch under Always use, disabled with its reason while the list is empty', () => {
    renderEditor();
    const column = screen.getByTestId('research-sites-trusted-column');
    expect(within(column).getByTestId('datalake-research-auto-admit-toggle')).toBeDisabled();
    expect(within(column).getByTestId('datalake-research-auto-admit-disabled-reason')).toBeInTheDocument();
  });
});
