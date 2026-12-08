import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post: h.post, get: vi.fn() } }));

import { RESEARCH_DOMAIN_LIST_MAX } from '@bike4mind/common';

import { SiteListsEditor } from './SiteListsEditor';

const appTheme = extendTheme({ ...getThemeConfig() });

const renderEditor = (props: Partial<React.ComponentProps<typeof SiteListsEditor>> = {}) => {
  const handlers = {
    onListChange: vi.fn(),
    onUnlistedSourcesChange: vi.fn(),
    onAutoAdmitTrustedChange: vi.fn(),
  };
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { mutations: { retry: false } } })}>
      <CssVarsProvider theme={appTheme}>
        <SiteListsEditor
          lists={{ trusted: [], review: [], blocked: [] }}
          unlistedSources="review"
          autoAdmitTrusted={false}
          {...handlers}
          {...props}
        />
      </CssVarsProvider>
    </QueryClientProvider>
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

  describe('Suggest sites', () => {
    beforeEach(() => {
      h.post.mockReset();
    });

    const assist = { lakeName: 'Lake', query: 'topic' };
    const suggestions = [
      { host: 'one.com', reason: 'primary source' },
      { host: 'two.org', reason: 'good coverage' },
    ];

    it('is hidden without assist context and when read-only', () => {
      renderEditor();
      expect(screen.queryByTestId('research-sites-suggest-btn')).toBeNull();
    });

    it('adds nothing until a chip is clicked, then adds to Ask me first only', async () => {
      h.post.mockResolvedValue({ data: { sites: suggestions } });
      const handlers = renderEditor({ assist, lists: { trusted: ['t.com'], review: ['r.com'], blocked: [] } });

      fireEvent.click(screen.getByTestId('research-sites-suggest-btn'));
      await screen.findByTestId('research-sites-suggestion-one.com');
      expect(handlers.onListChange).not.toHaveBeenCalled();

      fireEvent.click(screen.getByTestId('research-sites-suggestion-one.com'));
      expect(handlers.onListChange).toHaveBeenCalledTimes(1);
      expect(handlers.onListChange).toHaveBeenCalledWith('review', ['r.com', 'one.com']);
      expect(screen.queryByTestId('research-sites-suggestion-one.com')).toBeNull();
      expect(screen.getByTestId('research-sites-suggestion-two.org')).toBeInTheDocument();
    });

    it('sends the current lists with the request', async () => {
      h.post.mockResolvedValue({ data: { sites: [] } });
      renderEditor({ assist, lists: { trusted: ['t.com'], review: [], blocked: ['b.com'] } });
      fireEvent.click(screen.getByTestId('research-sites-suggest-btn'));
      await waitFor(() => expect(h.post).toHaveBeenCalled());
      expect(h.post.mock.calls[0][1]).toMatchObject({
        op: 'suggest-sites',
        lists: { trusted: ['t.com'], review: [], blocked: ['b.com'] },
      });
    });

    it('shows the rate limit message inline on a 429', async () => {
      h.post.mockRejectedValue(
        Object.assign(new Error('x'), { isAxiosError: true, response: { status: 429, data: {} } })
      );
      renderEditor({ assist });
      fireEvent.click(screen.getByTestId('research-sites-suggest-btn'));
      await waitFor(() =>
        expect(screen.getByTestId('research-sites-suggest-error').textContent).toBe(
          'Too many requests. Try again in a while.'
        )
      );
    });

    it('says so when no sites come back', async () => {
      h.post.mockResolvedValue({ data: { sites: [] } });
      renderEditor({ assist });
      expect(screen.queryByTestId('research-sites-suggest-empty')).toBeNull();
      fireEvent.click(screen.getByTestId('research-sites-suggest-btn'));
      expect(await screen.findByTestId('research-sites-suggest-empty')).toHaveTextContent('No new sites to suggest.');
    });

    it('is disabled while the research query is blank', () => {
      renderEditor({ assist: { ...assist, query: '   ' } });
      expect(screen.getByTestId('research-sites-suggest-btn')).toBeDisabled();
    });

    it('offers no add action once Ask me first is at the cap', async () => {
      h.post.mockResolvedValue({ data: { sites: suggestions } });
      const full = Array.from({ length: RESEARCH_DOMAIN_LIST_MAX }, (_, i) => `site${i}.com`);
      renderEditor({ assist, lists: { trusted: [], review: full, blocked: [] } });
      fireEvent.click(screen.getByTestId('research-sites-suggest-btn'));
      expect(await screen.findByTestId('research-sites-suggest-full')).toBeInTheDocument();
      expect(screen.queryByTestId('research-sites-suggestion-one.com')).toBeNull();
    });
  });
});
