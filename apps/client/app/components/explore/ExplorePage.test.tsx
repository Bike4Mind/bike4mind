// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, createEvent, fireEvent, render, screen, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { ExploreItem, ExploreRail, ExploreResponse } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import { useUser } from '@client/app/contexts/UserContext';
import type { ExploreSearch } from './exploreSearch';

const h = vi.hoisted(() => ({ useExplorePages: vi.fn(), logEvent: vi.fn(), organizations: {} as object }));

vi.mock('@client/app/hooks/data/analytics', () => ({ useLogEvent: () => ({ mutate: h.logEvent }) }));

vi.mock('@client/app/hooks/data/explore', () => ({
  useAddablePagesCount: () => 0,
  useExplorePages: h.useExplorePages,
  useToggleReaction: () => ({ mutate: vi.fn() }),
  isExploreClosedError: () => false,
  useShowMyPagesToEveryone: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock('@tanstack/react-router', async () => {
  const ReactModule = await import('react');
  return {
    Link: ReactModule.forwardRef<HTMLAnchorElement, { to: string } & Record<string, unknown>>(
      ({ to, ...rest }, ref) => <a ref={ref} href={to} {...rest} />
    ),
    useNavigate: () => vi.fn(),
    createLink: (component: unknown) => component,
  };
});
vi.mock('@client/app/hooks/useWorkingOrganization', () => ({
  useWorkingOrganization: () => ({ organizations: [], isLoading: false, isError: false, ...h.organizations }),
}));
vi.mock('@client/app/components/BottomScrollObserver', () => ({
  default: ({ onBottomReached }: { onBottomReached: () => void }) => (
    <button type="button" data-testid="bottom-scroll-observer" onClick={onBottomReached} />
  ),
}));

import { coverColors } from './ExploreCard';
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

function renderPage(search: ExploreSearch = { tab: 'trending' }, onSearchChange = vi.fn()) {
  render(<ExplorePage search={search} onSearchChange={onSearchChange} />, { wrapper: TestWrapper });
  return onSearchChange;
}

const ranks = () => screen.queryAllByTestId('explore-card-rank').map(badge => badge.textContent);

describe('ExplorePage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.organizations = {};
  });

  describe('a Your team link before the teams are known', () => {
    it('waits on the team tab while they load', () => {
      h.organizations = { isLoading: true };
      renderPage({ tab: 'team' });
      expect(screen.getByTestId('explore-loading')).toBeTruthy();
      expect(h.useExplorePages).not.toHaveBeenCalled();
    });

    it('offers a retry when they cannot be loaded', () => {
      const retry = vi.fn();
      h.organizations = { isError: true, refetch: retry };
      renderPage({ tab: 'team' });
      fireEvent.click(within(screen.getByTestId('explore-error')).getByRole('button'));
      expect(retry).toHaveBeenCalledOnce();
    });
  });

  describe('states', () => {
    it('shows skeletons and no text while the first page loads', () => {
      mockQuery({});
      renderPage();
      const loading = screen.getByTestId('explore-loading');
      expect(within(loading).getAllByTestId('explore-card-skeleton')).toHaveLength(8);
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
      renderPage();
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

  describe('audience callout', () => {
    beforeEach(() => useUser.setState({ currentUser: { id: 'u1' } as never }));
    afterEach(() => useUser.setState({ currentUser: null }));
    const withCount = (membersOnlyCount: number) => {
      const data = pages([item('a')]);
      data.pages[0].membersOnlyCount = membersOnlyCount;
      return { data };
    };

    it('sits under the header while some of the pages are for signed-in people only', () => {
      mockQuery(withCount(2));
      renderPage();
      const callout = screen.getByTestId('explore-audience-callout');
      const follows = (a: Element, b: Element) =>
        Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
      expect(follows(screen.getByTestId('explore-search-input'), callout)).toBe(true);
      expect(follows(callout, screen.getByTestId('explore-grid'))).toBe(true);
    });

    it('is absent when none are', () => {
      mockQuery(withCount(0));
      renderPage();
      expect(screen.queryByTestId('explore-audience-callout')).toBeNull();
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
    it.each(['trending', 'views'] as const)('ranks cards on %s from #1', tab => {
      mockQuery({ data: pages([item('a'), item('b')]) });
      renderPage({ tab });
      expect(ranks()).toEqual(['#1', '#2']);
    });

    it('does not rank cards on New', () => {
      mockQuery({ data: pages([item('a'), item('b')]) });
      renderPage({ tab: 'new' });
      expect(ranks()).toEqual([]);
    });

    it('shows total views, not the period gain', () => {
      mockQuery({ data: pages([item('a')]) });
      renderPage();
      const stats = screen.getByTestId('explore-card-stats');
      expect(stats.textContent).toContain('1.2k');
      expect(stats.textContent).not.toContain('3.1k');
    });

    it('covers a page with no preview in its own colour, wherever it is listed', () => {
      mockQuery({ data: pages([item('a'), item('b', { thumbnailUrl: 'https://img.example.test/b.png' })]) });
      renderPage();
      const [first, second] = screen.getAllByTestId('explore-card');
      const cover = within(first).getByTestId('explore-cover');
      expect(cover.textContent).toBe('Page a');
      expect(within(second).queryByTestId('explore-cover')).toBeNull();
      const [background] = coverColors('a');
      const probe = document.createElement('i');
      probe.style.backgroundColor = background;
      expect(cover.style.backgroundColor).toBe(probe.style.backgroundColor);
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

    it('shows the top reaction as a pill, and none at zero', () => {
      mockQuery({
        data: pages([item('a', { reactionCounts: { hot: 1, useful: 4, beautiful: 0, mindblown: 0 } }), item('b')]),
      });
      renderPage({ tab: 'new' });
      const [first, second] = screen.getAllByTestId('explore-card');
      expect(within(first).getByTestId('explore-reaction-pill-useful')).toBeTruthy();
      expect(within(first).queryByTestId('explore-reaction-pill-hot')).toBeNull();
      expect(within(second).queryByTestId(/explore-reaction-pill-/)).toBeNull();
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
      expect(screen.getAllByTestId('explore-card-skeleton')).toHaveLength(4);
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
    it('filters by a trending tag', () => {
      mockQuery({ data: pages([item('a')]) });
      const onSearchChange = renderPage({ tab: 'views', q: 'orbit' });
      fireEvent.click(screen.getByTestId('explore-tag-btn'));
      expect(onSearchChange).toHaveBeenCalledWith({ tab: 'views', q: 'orbit', tag: 'charts' });
    });

    it('lists trending tags with their growth on ranked tabs only', () => {
      const data = pages([item('a')]);
      data.pages[0].rail = {
        creators: [],
        tags: [
          { tag: 'up', growthPercent: 38 },
          { tag: 'down', growthPercent: -12 },
          { tag: 'fresh', growthPercent: null },
        ],
      };
      mockQuery({ data });
      renderPage();
      expect(screen.getAllByTestId('explore-tag').map(chip => chip.textContent)).toEqual([
        '#up+38%',
        '#down-12%',
        '#fresh',
      ]);
      cleanup();
      renderPage({ tab: 'new' });
      expect(screen.queryByTestId('explore-tags')).toBeNull();
    });

    it('shows the active tag as a removable chip', () => {
      mockQuery({ data: pages([item('a')]) });
      const onSearchChange = renderPage({ tag: 'charts' });
      expect(screen.getByTestId('explore-tag-filter').textContent).toContain('#charts');
      fireEvent.click(screen.getByTestId('explore-tag-filter-clear'));
      expect(onSearchChange).toHaveBeenCalledWith({ tab: 'trending', tag: undefined });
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
      const { rerender } = render(<ExplorePage search={{ tab: 'new', q: 'orbit' }} onSearchChange={onSearchChange} />, {
        wrapper: TestWrapper,
      });
      const input = screen.getByTestId('explore-search-input') as HTMLInputElement;
      expect(input.value).toBe('orbit');
      rerender(<ExplorePage search={{ tab: 'new' }} onSearchChange={onSearchChange} />);
      expect(input.value).toBe('');
      expect(onSearchChange).not.toHaveBeenCalled();
    });
  });

  describe('lens chips', () => {
    it.each(['trending', 'new', 'views'] as const)('shows on %s with All selected by default', tab => {
      mockQuery({ data: pages([item('a')]) });
      renderPage({ tab });
      expect(screen.getByTestId('explore-lens-all-btn').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('explore-lens-useful-btn').textContent).toBe('\u{1F4A1} Most useful');
    });

    it('writes the lens to the URL and keeps the tab and period', () => {
      mockQuery({ data: pages([item('a')]) });
      const onSearchChange = renderPage({ tab: 'views', period: 'week' });
      fireEvent.click(screen.getByTestId('explore-lens-mindblown-btn'));
      expect(onSearchChange).toHaveBeenCalledWith({ tab: 'views', period: 'week', lens: 'mindblown' });
    });

    it('All drops the lens', () => {
      mockQuery({ data: pages([item('a')]) });
      const onSearchChange = renderPage({ tab: 'views', lens: 'hot' });
      expect(screen.getByTestId('explore-lens-hot-btn').getAttribute('aria-pressed')).toBe('true');
      fireEvent.click(screen.getByTestId('explore-lens-all-btn'));
      expect(onSearchChange).toHaveBeenCalledWith({ tab: 'views', lens: undefined });
    });
  });

  describe('quick look', () => {
    const quickLook = () => screen.queryByTestId('explore-quicklook');

    it('opens on a plain click of a card, and focus returns to that card on close', () => {
      mockQuery({ data: pages([item('a'), item('b')]) });
      renderPage({ tab: 'new' });
      const card = screen.getAllByTestId('explore-card')[1];
      const event = createEvent.click(card, { button: 0 });
      fireEvent(card, event);
      expect(event.defaultPrevented).toBe(true);
      expect(quickLook()?.getAttribute('aria-label')).toBe('Quick look: Page b');

      fireEvent.keyDown(quickLook() as HTMLElement, { key: 'Escape' });
      expect(quickLook()).toBeNull();
      expect(document.activeElement).toBe(card);
    });

    it.each([{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }])(
      'leaves a modified click (%o) to open the page in a new tab',
      modifier => {
        mockQuery({ data: pages([item('a')]) });
        renderPage({ tab: 'new' });
        const card = screen.getByTestId('explore-card');
        const event = createEvent.click(card, { button: 0, ...modifier });
        fireEvent(card, event);
        expect(event.defaultPrevented).toBe(false);
        expect(quickLook()).toBeNull();
      }
    );

    it('closes when the open page leaves the list, and stays closed when it comes back', () => {
      mockQuery({ data: pages([item('a'), item('b')]) });
      const onSearchChange = vi.fn();
      const view = render(<ExplorePage search={{ tab: 'new' }} onSearchChange={onSearchChange} />, {
        wrapper: TestWrapper,
      });
      const opener = screen.getAllByTestId('explore-card')[1];
      fireEvent.click(opener);
      expect(quickLook()?.getAttribute('aria-label')).toBe('Quick look: Page b');

      mockQuery({ data: pages([item('a')]) });
      view.rerender(<ExplorePage search={{ tab: 'new', lens: 'hot' }} onSearchChange={onSearchChange} />);
      expect(quickLook()).toBeNull();

      mockQuery({ data: pages([item('a'), item('b')]) });
      view.rerender(<ExplorePage search={{ tab: 'new' }} onSearchChange={onSearchChange} />);
      expect(quickLook()).toBeNull();
    });

    it('steps through the whole list with the arrow keys', () => {
      mockQuery({ data: pages([item('a'), item('b')]) });
      renderPage();
      fireEvent.click(screen.getAllByTestId('explore-card')[0]);
      expect(quickLook()?.getAttribute('aria-label')).toBe('Quick look: Page a');
      fireEvent.keyDown(quickLook() as HTMLElement, { key: 'ArrowLeft' });
      expect(quickLook()?.getAttribute('aria-label')).toBe('Quick look: Page a');
      fireEvent.keyDown(quickLook() as HTMLElement, { key: 'ArrowRight' });
      expect(quickLook()?.getAttribute('aria-label')).toBe('Quick look: Page b');
      fireEvent.keyDown(quickLook() as HTMLElement, { key: 'ArrowRight' });
      expect(quickLook()?.getAttribute('aria-label')).toBe('Quick look: Page b');
    });
  });
});
