// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { ExploreItem, ExploreRail, ExploreResponse } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import { useUser } from '@client/app/contexts/UserContext';
import { compactExploreSearch, validateExploreSearch, type ExploreSearch } from './exploreSearch';

const h = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock('@/app/contexts/ApiContext', () => ({ api: { get: h.get, put: vi.fn(), delete: vi.fn(), post: vi.fn() } }));
vi.mock('@client/app/hooks/data/analytics', () => ({ useLogEvent: () => ({ mutate: vi.fn() }) }));
vi.mock('@client/app/hooks/data/settings', () => ({
  usePublicConfig: () => ({ data: { allowOpenRegistration: true }, isPending: false }),
}));
vi.mock('@tanstack/react-router', async () => {
  const ReactModule = await import('react');
  return {
    Link: ReactModule.forwardRef<HTMLAnchorElement, { to: string } & Record<string, unknown>>(
      ({ to, ...rest }, ref) => <a ref={ref} href={to} {...rest} />
    ),
    useNavigate: () => vi.fn(),
    useRouterState: () => '/explore',
    createLink: (component: unknown) => component,
  };
});
vi.mock('@client/app/components/BottomScrollObserver', () => ({ default: () => null }));

import { ExplorePage } from './ExplorePage';
import { ExploreVisitorProvider } from './exploreVisitor';

const theme = extendTheme({ ...getThemeConfig() });

const item = (publicId: string, overrides: Partial<ExploreItem> = {}): ExploreItem => ({
  publicId,
  url: `/p/${publicId}`,
  title: `Page ${publicId}`,
  tags: [],
  kind: 'page',
  publishedAt: '2026-01-01T00:00:00.000Z',
  viewCount: 1234,
  periodViews: 9,
  dailyViews: [],
  reactionCounts: { hot: 0, useful: 0, beautiful: 0, mindblown: 0 },
  myReactions: [],
  isOwn: false,
  publisher: { type: 'user', id: 'u2', displayName: 'Ada Lovelace', avatarUrl: null },
  ...overrides,
});
const items = (...ids: string[]) => ids.map(id => item(id));
const creator = (n: number, pageCount: number): ExploreRail['creators'][number] => ({
  publisher: { type: 'user', id: `c${n}`, displayName: `Creator ${n}`, avatarUrl: null },
  pageCount,
  periodViews: 1,
});

type Answer = Partial<ExploreResponse> | Promise<never> | Error;
let answers: { day: Answer; week: Answer };
/** The lists asked for. Suggestions are a question of their own (ExploreSuggestions.test.tsx). */
const requests = () =>
  h.get.mock.calls
    .map(([url]) => new URL(url, 'https://app.example.test'))
    .filter(url => !['/api/explore/suggestions', '/api/organizations'].includes(url.pathname));

let client: QueryClient;
type Wrapper = React.ComponentType<{ children: React.ReactNode }>;

/** Runs the page against a URL state that follows its own changes, the way the route does. */
function renderPage(Outer: Wrapper = React.Fragment) {
  const onSearchChange = vi.fn();
  function Route() {
    const [search, setSearch] = React.useState<ExploreSearch>({});
    onSearchChange.mockImplementation((next: ExploreSearch) =>
      setSearch(validateExploreSearch(compactExploreSearch(next)))
    );
    return <ExplorePage search={search} onSearchChange={onSearchChange} />;
  }
  render(
    <QueryClientProvider client={client}>
      <CssVarsProvider theme={theme}>
        <Outer>
          <Route />
        </Outer>
      </CssVarsProvider>
    </QueryClientProvider>
  );
  return onSearchChange;
}

const selectedTab = () => screen.getByRole('tab', { selected: true }).textContent;
const popularTitles = () =>
  within(screen.getByTestId('explore-popular'))
    .queryAllByTestId('explore-card')
    .map(card => card.getAttribute('aria-label'));
const stageTitle = () => within(screen.getByTestId('explore-stage')).getByRole('heading', { level: 2 }).textContent;

beforeEach(() => {
  vi.clearAllMocks();
  client = new QueryClient();
  answers = {
    day: { items: items('a', 'b', 'c', 'd') },
    week: { items: items('b', 'w1', 'a', 'w2'), rail: { creators: [creator(1, 1), creator(2, 3)], tags: [] } },
  };
  h.get.mockImplementation(async (url: string) => {
    const answer = await answers[url.includes('period=week') ? 'week' : 'day'];
    if (answer instanceof Error) throw answer;
    return { data: { items: [], nextSkip: null, ...answer } };
  });
  useUser.setState({ currentUser: { id: 'u1' } as never });
});
afterEach(() => {
  vi.useRealTimers();
  useUser.setState({ currentUser: null });
});

describe('Discover', () => {
  it('is the default tab, with its sections in order and one request for each list', async () => {
    renderPage();
    await screen.findByTestId('explore-creators');
    expect(selectedTab()).toBe('Discover');
    expect(screen.getAllByRole('heading', { level: 2 }).map(heading => heading.textContent)).toEqual([
      'Page a',
      'Popular this week',
      'What are you in the mood for?',
      'Rising creators',
    ]);
    expect(requests().map(url => Object.fromEntries(url.searchParams))).toEqual([
      expect.objectContaining({ tab: 'trending', period: 'day', limit: '4' }),
      expect.objectContaining({ tab: 'trending', period: 'week', limit: '12' }),
    ]);
    expect(screen.queryByTestId('explore-period')).toBeNull();
    expect(screen.queryByTestId('explore-lens-chips')).toBeNull();
    expect(screen.queryByTestId('explore-card-rank')).toBeNull();
  });

  it("leaves the stage's pages out of Popular, and shows eight at most", async () => {
    answers.week = { items: items('a', 'b', 'c', 'd', 'w1', 'w2', 'w3', 'w4', 'w5', 'w6', 'w7', 'w8') };
    renderPage();
    await waitFor(() => expect(popularTitles()).toHaveLength(8));
    expect(popularTitles()[0]).toBe('Page w1');
  });

  it('swaps the stage from the ranked list without opening the page', async () => {
    renderPage();
    const rows = await screen.findAllByTestId('explore-stage-item');
    expect(rows.map(row => row.getAttribute('aria-pressed'))).toEqual(['true', 'false', 'false', 'false']);
    fireEvent.click(rows[2]);
    expect(stageTitle()).toBe('Page c');
    expect(rows.map(row => row.getAttribute('aria-pressed'))).toEqual(['false', 'false', 'true', 'false']);
    expect(screen.queryByTestId('explore-quicklook')).toBeNull();
    fireEvent.click(screen.getByTestId('explore-stage-open-btn'));
    expect(screen.getByTestId('explore-quicklook-title').textContent).toBe('Page c');
  });

  it('shows the pages there are, and no list for a single one', async () => {
    answers.day = { items: items('a', 'b') };
    renderPage();
    expect(await screen.findAllByTestId('explore-stage-item')).toHaveLength(2);
    answers.day = { items: items('a') };
    await act(() => client.invalidateQueries({ queryKey: ['explore'] }));
    await waitFor(() => expect(screen.queryByTestId('explore-stage-item')).toBeNull());
    expect(stageTitle()).toBe('Page a');
  });

  it('keeps Quick look inside the section it was opened from', async () => {
    renderPage();
    await waitFor(() => expect(popularTitles()).toEqual(['Page w1', 'Page w2']));
    fireEvent.click(within(screen.getByTestId('explore-popular')).getAllByTestId('explore-card')[1]);
    expect(screen.getByTestId('explore-quicklook-title').textContent).toBe('Page w2');
    fireEvent.keyDown(screen.getByTestId('explore-quicklook'), { key: 'ArrowRight' });
    expect(screen.getByTestId('explore-quicklook-title').textContent).toBe('Page w2');
  });

  it('opens Trending for the week from See all, and by reaction from a mood tile', async () => {
    const onSearchChange = renderPage();
    fireEvent.click(await screen.findByTestId('explore-popular-see-all-btn'));
    expect(onSearchChange).toHaveBeenLastCalledWith({ tab: 'trending', period: 'week' });
    fireEvent.click(screen.getByTestId('explore-tab-discover'));
    const tiles = await screen.findAllByTestId('explore-mood-tile');
    expect(tiles.map(tile => tile.textContent)).toEqual([
      '\u{1F4A1}UsefulTools and guides',
      '\u{1F3A8}BeautifulMade to look at',
      '\u{1F92F}Mind-blowingHow did they do that?',
      '\u{1F525}HotEveryone is opening these',
    ]);
    fireEvent.click(tiles[2]);
    expect(onSearchChange).toHaveBeenLastCalledWith({ tab: 'trending', lens: 'mindblown' });
  });

  it('counts creators\u0027 pages in the singular and plural, five creators at most', async () => {
    answers.week = {
      items: items('w1'),
      rail: { creators: [1, 2, 3, 4, 5, 6].map(n => creator(n, n)), tags: [] },
    };
    renderPage();
    const rows = await screen.findAllByTestId('explore-creator');
    expect(rows).toHaveLength(5);
    expect(rows[0].textContent).toContain('1 page');
    expect(rows[0].textContent).not.toContain('pages');
    expect(rows[1].textContent).toContain('2 pages');
  });

  it('hides a section with nothing in it, with its heading', async () => {
    answers.day = { items: [] };
    answers.week = { items: items('w1'), rail: { creators: [], tags: [] } };
    renderPage();
    await waitFor(() => expect(popularTitles()).toEqual(['Page w1']));
    expect(screen.queryByTestId('explore-stage')).toBeNull();
    expect(screen.queryByText('Rising creators')).toBeNull();
    expect(screen.queryByTestId('explore-empty')).toBeNull();
  });

  it('hides Popular when the stage already has every page', async () => {
    answers.week = { items: items('a', 'b') };
    renderPage();
    await screen.findByTestId('explore-moods');
    await waitFor(() => expect(screen.queryByText('Popular this week')).toBeNull());
  });

  it('shows one empty state in place of every public section when nothing is listed', async () => {
    answers = { day: { items: [] }, week: { items: [] } };
    renderPage();
    expect(await screen.findByTestId('explore-empty')).toBeTruthy();
    for (const id of ['explore-stage', 'explore-popular', 'explore-moods', 'explore-creators']) {
      expect(screen.queryByTestId(id)).toBeNull();
    }
  });

  it('shows skeletons for each section while they load', () => {
    answers = { day: new Promise(() => undefined), week: new Promise(() => undefined) };
    renderPage();
    expect(screen.getByTestId('explore-stage-skeleton')).toBeTruthy();
    expect(within(screen.getByTestId('explore-popular')).getAllByTestId('explore-card-skeleton')).toHaveLength(4);
    expect(screen.queryByTestId('explore-moods')).toBeNull();
  });

  it('keeps what loaded beside one error, and retries only what failed', async () => {
    answers.week = new Error('offline');
    renderPage();
    await screen.findByTestId('explore-error');
    expect(stageTitle()).toBe('Page a');
    h.get.mockClear();
    answers.week = { items: items('w1') };
    fireEvent.click(screen.getByTestId('explore-retry-btn'));
    await waitFor(() => expect(popularTitles()).toEqual(['Page w1']));
    expect(requests().map(url => url.searchParams.get('period'))).toEqual(['week']);
    expect(screen.queryByTestId('explore-error')).toBeNull();
  });

  it('offers to open members-only pages to everyone, above the stage', async () => {
    answers.week = { ...(answers.week as Partial<ExploreResponse>), membersOnlyCount: 2 };
    renderPage();
    const callout = await screen.findByTestId('explore-audience-callout');
    const stage = await screen.findByTestId('explore-stage');
    expect(callout.compareDocumentPosition(stage) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('reads the public list signed out, and ends with the sign-up strip', async () => {
    renderPage(ExploreVisitorProvider);
    await screen.findByTestId('explore-public-join');
    expect(requests().map(url => url.pathname)).toEqual(['/api/explore/public', '/api/explore/public']);
    expect(screen.queryByTestId('explore-audience-callout')).toBeNull();
  });
});

describe('moving between Discover and the lists', () => {
  const type = (value: string) => {
    fireEvent.change(screen.getByTestId('explore-search-input'), { target: { value } });
    act(() => void vi.advanceTimersByTime(1000));
  };

  it('opens Trending when a search is typed, and stays there once it is cleared', () => {
    vi.useFakeTimers();
    const onSearchChange = renderPage();
    type('orbit');
    expect(onSearchChange).toHaveBeenCalledWith({ tab: 'trending', q: 'orbit' }, { replace: false });
    expect(selectedTab()).toBe('Trending');
    expect((screen.getByTestId('explore-search-input') as HTMLInputElement).value).toBe('orbit');
    type('');
    expect(selectedTab()).toBe('Trending');
  });

  it('drops every filter on the way to Discover, and is not sent back by the old search', () => {
    vi.useFakeTimers();
    renderPage();
    type('orbit');
    fireEvent.click(screen.getByTestId('explore-tab-discover'));
    act(() => void vi.advanceTimersByTime(1000));
    expect(selectedTab()).toBe('Discover');
    expect((screen.getByTestId('explore-search-input') as HTMLInputElement).value).toBe('');
  });

  it('keeps the search between list tabs', () => {
    vi.useFakeTimers();
    renderPage();
    type('orbit');
    fireEvent.click(screen.getByTestId('explore-tab-views'));
    act(() => void vi.advanceTimersByTime(1000));
    expect(selectedTab()).toBe('Most viewed');
    expect((screen.getByTestId('explore-search-input') as HTMLInputElement).value).toBe('orbit');
  });
});
