import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post: h.post, get: vi.fn() } }));

import { ImproveQueryButton } from './ImproveQueryButton';

const appTheme = extendTheme({ ...getThemeConfig() });

const renderButton = (query = 'vague query') => {
  const onUse = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { mutations: { retry: false } } })}>
      <CssVarsProvider theme={appTheme}>
        <ImproveQueryButton testIdPrefix="topic-query" lakeName="Lake" query={query} onUse={onUse} />
      </CssVarsProvider>
    </QueryClientProvider>
  );
  return onUse;
};

afterEach(() => h.post.mockReset());

describe('ImproveQueryButton', () => {
  it('is disabled while the query is empty', () => {
    renderButton('   ');
    expect(screen.getByTestId('topic-query-improve-btn')).toBeDisabled();
  });

  it('shows the suggestion beside the reason and applies it only on Use', async () => {
    h.post.mockResolvedValue({ data: { query: 'sharper query', reason: 'named the subject' } });
    const onUse = renderButton();

    fireEvent.click(screen.getByTestId('topic-query-improve-btn'));
    await screen.findByTestId('topic-query-improve-result');

    expect(h.post).toHaveBeenCalledWith('/api/data-lakes/research-assist', {
      op: 'improve-query',
      name: 'Lake',
      description: undefined,
      query: 'vague query',
    });
    expect(screen.getByTestId('topic-query-improve-suggestion').textContent).toBe('sharper query');
    expect(screen.getByText('named the subject')).toBeInTheDocument();
    expect(onUse).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('topic-query-improve-use-btn'));
    expect(onUse).toHaveBeenCalledWith('sharper query');
    expect(screen.queryByTestId('topic-query-improve-result')).toBeNull();
  });

  it('discards the suggestion on Dismiss without applying it', async () => {
    h.post.mockResolvedValue({ data: { query: 'sharper query', reason: null } });
    const onUse = renderButton();

    fireEvent.click(screen.getByTestId('topic-query-improve-btn'));
    await screen.findByTestId('topic-query-improve-result');
    fireEvent.click(screen.getByTestId('topic-query-improve-dismiss-btn'));

    expect(screen.queryByTestId('topic-query-improve-result')).toBeNull();
    expect(onUse).not.toHaveBeenCalled();
  });

  it('says so when the model offers nothing', async () => {
    h.post.mockResolvedValue({ data: { query: null, reason: null } });
    renderButton();
    fireEvent.click(screen.getByTestId('topic-query-improve-btn'));
    await screen.findByTestId('topic-query-improve-empty');
  });

  it('shows the rate limit message inline on a 429', async () => {
    h.post.mockRejectedValue({ isAxiosError: true, response: { status: 429, data: {} } });
    renderButton();
    fireEvent.click(screen.getByTestId('topic-query-improve-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('topic-query-improve-error').textContent).toBe(
        'Too many requests. Try again in a while.'
      )
    );
  });

  it('shows a short generic message for other failures', async () => {
    h.post.mockRejectedValue(new Error('Request failed with status code 500'));
    renderButton();
    fireEvent.click(screen.getByTestId('topic-query-improve-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('topic-query-improve-error').textContent).toBe('Could not get a suggestion. Try again.')
    );
  });
});
