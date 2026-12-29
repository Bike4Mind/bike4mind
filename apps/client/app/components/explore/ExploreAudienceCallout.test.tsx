import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, type InfiniteData } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { ExploreResponse } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import { useUser } from '@client/app/contexts/UserContext';
import { useExploreAudienceCallout } from '@client/app/stores/useExploreAudienceCallout';

const h = vi.hoisted(() => ({ post: vi.fn(), success: vi.fn(), error: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: vi.fn(), post: h.post } }));
vi.mock('sonner', () => ({ toast: { success: h.success, error: h.error } }));

import { ExploreAudienceCallout } from './ExploreAudienceCallout';

const appTheme = extendTheme({ ...getThemeConfig() });
const KEY = ['explore', { tab: 'trending' }];

function renderCallout(count: number) {
  const client = new QueryClient();
  client.setQueryData<InfiniteData<ExploreResponse>>(KEY, {
    pages: [{ items: [], nextSkip: null, membersOnlyCount: count }],
    pageParams: [0],
  });
  render(
    <QueryClientProvider client={client}>
      <CssVarsProvider theme={appTheme}>
        <ExploreAudienceCallout count={count} />
      </CssVarsProvider>
    </QueryClientProvider>
  );
  return () => client.getQueryData<InfiniteData<ExploreResponse>>(KEY)?.pages[0].membersOnlyCount;
}
const callout = () => screen.queryByTestId('explore-audience-callout');

describe('ExploreAudienceCallout', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.post.mockResolvedValue({ data: { count: 3 } });
    useUser.setState({ currentUser: { id: 'u1' } as never });
    useExploreAudienceCallout.setState({ dismissedBy: {} });
  });

  it.each([
    [
      3,
      '3 of your pages are only shown to people who are signed in. Show them to everyone, with your name and avatar?',
    ],
    [1, '1 of your pages is only shown to people who are signed in. Show it to everyone, with your name and avatar?'],
  ])('asks about %i page(s)', (count, body) => {
    renderCallout(count);
    expect(screen.getByText('Explore is now open to everyone')).toBeInTheDocument();
    expect(screen.getByText(body)).toBeInTheDocument();
    expect(h.post).not.toHaveBeenCalled();
  });

  it('is not drawn with nothing to ask about', () => {
    renderCallout(0);
    expect(callout()).toBeNull();
  });

  it('shows the pages to everyone, and clears the count', async () => {
    const cachedCount = renderCallout(3);
    fireEvent.click(screen.getByTestId('explore-audience-callout-confirm-btn'));
    await waitFor(() => expect(h.success).toHaveBeenCalledWith('Now shown to everyone'));
    expect(h.post.mock.calls).toEqual([['/api/explore/audience']]);
    expect(cachedCount()).toBe(0);
  });

  it('stays, with the count, when saving fails', async () => {
    h.post.mockRejectedValueOnce(new Error('nope'));
    const cachedCount = renderCallout(3);
    fireEvent.click(screen.getByTestId('explore-audience-callout-confirm-btn'));
    await waitFor(() => expect(h.error).toHaveBeenCalledWith("Couldn't update Explore. Try again."));
    expect(callout()).toBeInTheDocument();
    expect(cachedCount()).toBe(3);
  });

  it('"Not now" hides it for good, for that user only, and changes no page', () => {
    renderCallout(3);
    fireEvent.click(screen.getByTestId('explore-audience-callout-dismiss-btn'));
    expect(callout()).toBeNull();
    expect(h.post).not.toHaveBeenCalled();
    expect(localStorage.getItem('explore-audience-callout')).toContain('u1');
  });
});
