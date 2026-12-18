// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { ExploreItem, ExploreRail, ExploreResponse } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import type { ExploreSearch } from './exploreSearch';

const h = vi.hoisted(() => ({ useExplorePages: vi.fn() }));

vi.mock('@client/app/hooks/data/explore', () => ({ useExplorePages: h.useExplorePages }));
vi.mock('@tanstack/react-router', async () => {
  const ReactModule = await import('react');
  return {
    Link: ReactModule.forwardRef<HTMLAnchorElement, { to: string } & Record<string, unknown>>(
      ({ to, ...rest }, ref) => <a ref={ref} href={to} {...rest} />
    ),
  };
});
vi.mock('@client/app/components/BottomScrollObserver', () => ({
  default: ({ onBottomReached }: { onBottomReached: () => void }) => (
    <button type="button" data-testid="bottom-scroll-observer" onClick={onBottomReached} />
  ),
}));

import { ExplorePage } from './ExplorePage';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const item = (publicId: string, overrides: Partial<ExploreItem> = {}): ExploreItem => ({
  publicId,
  url: `https://pages.example.test/p/${publicId}`,
  title: `Page ${publicId}`,
  description: `About ${publicId}`,
  tags: ['charts'],
  kind: 'page',
  publishedAt: new Date().toISOString(),
  viewCount: 1234,
  periodViews: 3100,
  dailyViews: [1, 2, 3, 4, 5, 6, 7],
  reactionCounts: { hot: 0, useful: 0, beautiful: 0, mindblown: 0 },
  myReactions: [],
  isOwn: false,
  publisher: { type: 'user', id: 'u1', displayName: 'Ada Lovelace', avatarUrl: null },
  ...overrides,
});

const RAIL: ExploreRail = {
  creators: [
    {
      publisher: { type: 'user', id: 'u1', displayName: 'Ada Lovelace', avatarUrl: null },
      pageCount: 2,
      periodViews: 5,
    },
  ],
  tags: [{ tag: 'charts', growthPercent: 38 }],
};

type QueryState = {
  data?: { pages: ExploreResponse[] };
  isError?: boolean;
  isFetchNextPageError?: boolean;
  isFetchingNextPage?: boolean;
  hasNextPage?: boolean;
};

const fetchNextPage = vi.fn();
const refetch = vi.fn();

function mockQuery(state: QueryState) {
  h.useExplorePages.mockReturnValue({
    data: undefined,
    isError: false,
    isFetchNextPageError: false,
    isFetchingNextPage: false,
    hasNextPage: false,
    isRefetching: false,
    isPlaceholderData: false,
    fetchNextPage,
    refetch,
    ...state,
  });
}

const pages = (...lists: ExploreItem[][]): { pages: ExploreResponse[] } => ({
  pages: lists.map((items, index) => ({ items, nextSkip: null, rail: index === 0 ? RAIL : undefined })),
});

function renderPage(search: ExploreSearch = {}, onSearchChange = vi.fn()) {
  render(<ExplorePage search={search} onSearchChange={onSearchChange} />, { wrapper: TestWrapper });
  return onSearchChange;
}

const ranks = () => screen.queryAllByTestId('explore-card-rank').map(badge => badge.textContent);

describe('ExplorePage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('states', () => {
    it('shows skeletons and no text while the first page loads', () => {
      mockQuery({});
      renderPage();
      const loading = screen.getByTestId('explore-loading');
      expect(within(loading).getAllByTestId('explore-card-skeleton')).toHaveLength(6);
      expect(loading.textContent).toBe('');
    });

    it('shows the empty state with a link to the artifacts page', () => {
      mockQuery({ data: pages([]) });
      renderPage();
      const empty = screen.getByTestId('explore-empty');
      expect(within(empty).getByText('Explore is just getting started')).toBeTruthy();
      expect(
        within(empty).getByText('Publish a page and turn on Show in Explore to be one of the first.')
      ).toBeTruthy();
      expect(screen.getByTestId('explore-empty-artifacts-btn').getAttribute('href')).toBe('/artifacts');
      expect(screen.getByTestId('explore-empty-artifacts-btn').textContent).toBe('Go to my artifacts');
    });

    it('names the search in the no-results state', () => {
      mockQuery({ data: pages([]) });
      renderPage({ q: 'orbit' });
      const noResults = screen.getByTestId('explore-no-results');
      expect(within(noResults).getByText('Nothing matches "orbit"')).toBeTruthy();
      expect(within(noResults).getByText('Try another word or clear the filters.')).toBeTruthy();
      expect(within(noResults).getByText('Clear filters')).toBeTruthy();
    });

    it('names the tag when only a tag filters', () => {
      mockQuery({ data: pages([]) });
      renderPage({ tag: 'charts' });
      expect(screen.getByText('Nothing matches "#charts"')).toBeTruthy();
    });

    it('names both the search and the tag when both filter', () => {
      mockQuery({ data: pages([]) });
      renderPage({ q: 'orbit', tag: 'charts' });
      expect(screen.getByText('Nothing matches "orbit #charts"')).toBeTruthy();
    });

    it('caps the search box at the length the API accepts', () => {
      mockQuery({ data: pages([item('a')]) });
      renderPage({});
      expect((screen.getByTestId('explore-search-input') as HTMLInputElement).maxLength).toBe(100);
    });

    it('shows the error state and retries the query', () => {
      mockQuery({ isError: true });
      renderPage();
      const error = screen.getByTestId('explore-error');
      expect(within(error).getByText("Couldn't load Explore")).toBeTruthy();
      expect(within(error).getByText('Check your connection and try again.')).toBeTruthy();
      fireEvent.click(screen.getByTestId('explore-retry-btn'));
      expect(refetch).toHaveBeenCalledTimes(1);
    });

    it('Clear filters keeps the tab and period and drops q, tag and lens', () => {
      mockQuery({ data: pages([]) });
      const onSearchChange = renderPage({ tab: 'views', period: 'week', q: 'orbit', tag: 'charts', lens: 'hot' });
      fireEvent.click(screen.getByTestId('explore-clear-filters-btn'));
      expect(onSearchChange).toHaveBeenCalledWith({ tab: 'views', period: 'week' });
    });
  });

  describe('header', () => {
    it('shows the brand in the subtitle', () => {
      mockQuery({ data: pages([]) });
      renderPage();
      expect(screen.getByText(/^See what people are building with .+\.$/)).toBeTruthy();
    });
  });

  describe('tabs and period', () => {
    it.each([
      ['trending', true],
      ['new', false],
      ['views', true],
    ] as const)('on %s the period segment shown is %s', (tab, shown) => {
      mockQuery({ data: pages([item('a')]) });
      renderPage({ tab });
      expect(screen.queryByTestId('explore-period') !== null).toBe(shown);
    });

    it('pushes a tab or period change', () => {
      mockQuery({ data: pages([item('a')]) });
      const onSearchChange = renderPage({ tab: 'trending' });
      fireEvent.click(screen.getByTestId('explore-period-week'));
      expect(onSearchChange).toHaveBeenLastCalledWith({ tab: 'trending', period: 'week' });
      fireEvent.click(screen.getByTestId('explore-tab-new'));
      expect(onSearchChange).toHaveBeenLastCalledWith({ tab: 'new' });
    });
  });

  describe('cards', () => {
    it('ranks cards on Most viewed from #1', () => {
      mockQuery({ data: pages([item('a'), item('b')]) });
      renderPage({ tab: 'views' });
      expect(screen.queryByTestId('explore-spotlight')).toBeNull();
      expect(ranks()).toEqual(['#1', '#2']);
    });

    it('does not rank cards on New', () => {
      mockQuery({ data: pages([item('a'), item('b')]) });
      renderPage({ tab: 'new' });
      expect(screen.queryByTestId('explore-spotlight')).toBeNull();
      expect(ranks()).toEqual([]);
    });

    it('puts #1 in the spotlight on Trending and starts the grid at #2', () => {
      mockQuery({ data: pages([item('a'), item('b'), item('c')]) });
      renderPage({ tab: 'trending' });
      const spotlight = screen.getByTestId('explore-spotlight');
      expect(within(spotlight).getByRole('heading', { level: 3, name: 'Page a' })).toBeTruthy();
      expect(within(spotlight).getByTestId('explore-spotlight-eyebrow').textContent).toBe('#1 today');
      expect(screen.getAllByTestId('explore-card')).toHaveLength(2);
      expect(ranks()).toEqual(['#2', '#3']);
    });

    it('makes the whole card one link to the page, in a new tab', () => {
      mockQuery({ data: pages([item('a')]) });
      renderPage({ tab: 'new' });
      const card = screen.getByTestId('explore-card');
      expect(card.tagName).toBe('A');
      expect(card.getAttribute('href')).toBe('https://pages.example.test/p/a');
      expect(card.getAttribute('target')).toBe('_blank');
      expect(card.getAttribute('rel')).toBe('noopener noreferrer');
      expect(screen.getByRole('link', { name: 'Page a' })).toBe(card);
    });

    it('renders a page repeated across two pages once', () => {
      mockQuery({ data: pages([item('a'), item('b')], [item('b'), item('c')]) });
      renderPage({ tab: 'new' });
      expect(screen.getAllByTestId('explore-card').map(card => card.getAttribute('aria-label'))).toEqual([
        'Page a',
        'Page b',
        'Page c',
      ]);
    });
  });

  describe('paging', () => {
    it('observes the bottom while there is a next page', () => {
      mockQuery({ data: pages([item('a'), item('b')]), hasNextPage: true });
      renderPage({ tab: 'new' });
      fireEvent.click(screen.getByTestId('bottom-scroll-observer'));
      expect(fetchNextPage).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('explore-load-more-btn')).toBeNull();
    });

    it('does not fetch again while the next page is already loading, and shows skeleton cards', () => {
      mockQuery({ data: pages([item('a')]), hasNextPage: true, isFetchingNextPage: true });
      renderPage({ tab: 'new' });
      fireEvent.click(screen.getByTestId('bottom-scroll-observer'));
      expect(fetchNextPage).not.toHaveBeenCalled();
      expect(screen.getAllByTestId('explore-card-skeleton')).toHaveLength(3);
    });

    it('after a next-page error, stops observing and offers Load more', () => {
      mockQuery({ data: pages([item('a')]), hasNextPage: true, isError: true, isFetchNextPageError: true });
      renderPage({ tab: 'new' });
      expect(screen.queryByTestId('bottom-scroll-observer')).toBeNull();
      expect(screen.queryByTestId('explore-error')).toBeNull();
      fireEvent.click(screen.getByTestId('explore-load-more-btn'));
      expect(fetchNextPage).toHaveBeenCalledTimes(1);
    });
  });

  describe('filters', () => {
    it('filters by a rail tag', () => {
      mockQuery({ data: pages([item('a')]) });
      const onSearchChange = renderPage({ tab: 'views', q: 'orbit' });
      fireEvent.click(screen.getByTestId('explore-rail-tag-btn'));
      expect(onSearchChange).toHaveBeenCalledWith({ tab: 'views', q: 'orbit', tag: 'charts' });
    });

    it('shows the active tag as a removable chip', () => {
      mockQuery({ data: pages([item('a')]) });
      const onSearchChange = renderPage({ tag: 'charts' });
      expect(screen.getByTestId('explore-tag-filter').textContent).toContain('#charts');
      fireEvent.click(screen.getByTestId('explore-tag-filter-clear'));
      expect(onSearchChange).toHaveBeenCalledWith({ tag: undefined });
    });
  });

  describe('search', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('writes the search to the URL, replacing history, once typing settles', () => {
      vi.useFakeTimers();
      mockQuery({ data: pages([item('a')]) });
      const onSearchChange = renderPage({ tab: 'views' });
      fireEvent.change(screen.getByTestId('explore-search-input'), { target: { value: 'orbit' } });
      act(() => {
        vi.advanceTimersByTime(299);
      });
      expect(onSearchChange).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(onSearchChange).toHaveBeenCalledWith({ tab: 'views', q: 'orbit' }, { replace: true });
    });

    it('follows the URL when q changes elsewhere', () => {
      mockQuery({ data: pages([item('a')]) });
      const onSearchChange = vi.fn();
      const { rerender } = render(<ExplorePage search={{ q: 'orbit' }} onSearchChange={onSearchChange} />, {
        wrapper: TestWrapper,
      });
      const input = screen.getByTestId('explore-search-input') as HTMLInputElement;
      expect(input.value).toBe('orbit');
      rerender(<ExplorePage search={{}} onSearchChange={onSearchChange} />);
      expect(input.value).toBe('');
      expect(onSearchChange).not.toHaveBeenCalled();
    });
  });
});
