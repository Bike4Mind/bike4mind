// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { ExploreEvents, type ExploreItem, type ExploreResponse } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import { useSelectedAccount } from '@client/app/components/Credits/selectedAccountStore';
import { useUser } from '@client/app/contexts/UserContext';
import type { ExploreSearch } from './exploreSearch';

const h = vi.hoisted(() => ({ get: vi.fn(), logEvent: vi.fn() }));

vi.mock('@/app/contexts/ApiContext', () => ({ api: { get: h.get, put: vi.fn(), delete: vi.fn(), post: vi.fn() } }));
vi.mock('@client/app/hooks/data/analytics', () => ({ useLogEvent: () => ({ mutate: h.logEvent }) }));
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
const HOUR_MS = 60 * 60 * 1000;

const item = (publicId: string, overrides: Partial<ExploreItem> = {}): ExploreItem => ({
  publicId,
  url: `/p/${publicId}`,
  title: `Page ${publicId}`,
  tags: [],
  kind: 'page',
  publishedAt: new Date(Date.now() - 48 * HOUR_MS).toISOString(),
  viewCount: 1234,
  periodViews: 9,
  dailyViews: [1, 2, 3, 4, 5, 6, 7],
  reactionCounts: { hot: 0, useful: 0, beautiful: 0, mindblown: 0 },
  myReactions: [],
  isOwn: false,
  publisher: { type: 'user', id: 'u2', displayName: 'Ada Lovelace', avatarUrl: null },
  ...overrides,
});

type Answer = ExploreResponse | Promise<ExploreResponse> | Error;
let answers: { team: Answer; public: Answer };

const teamPages = (teamId: string | undefined, ...items: ExploreItem[]): ExploreResponse => ({
  items,
  nextSkip: null,
  teamIds: teamId ? [teamId] : [],
});
const publicPages = (...items: ExploreItem[]): ExploreResponse => ({ items, nextSkip: null });
const requests = () => h.get.mock.calls.map(([url]) => new URL(url, 'https://app.example.test'));
const teamRequests = () => requests().filter(url => url.searchParams.get('tab') === 'team');

let client: QueryClient;
/** Personal stays selected and nothing is saved as the payer: neither decides whose pages are listed. */
const joinTeams = (...teams: { id: string; name: string }[]) =>
  act(() => {
    useUser.setState({ currentUser: { id: 'u1', organizationId: null } as never });
    useSelectedAccount.setState({ selectedAccount: { id: 'u1', name: 'Me', personal: true, credits: 0 } });
    client.setQueryData(['organizations', 'user', 'u1'], teams);
  });
const joinTeam = (id: string | null, name = 'Acme') => joinTeams(...(id ? [{ id, name }] : []));
function renderPage(
  search: ExploreSearch = {},
  Wrapper: React.ComponentType<{ children: React.ReactNode }> = React.Fragment
) {
  const onSearchChange = vi.fn();
  const ui = (next: ExploreSearch) => (
    <QueryClientProvider client={client}>
      <CssVarsProvider theme={theme}>
        <Wrapper>
          <ExplorePage search={next} onSearchChange={onSearchChange} />
        </Wrapper>
      </CssVarsProvider>
    </QueryClientProvider>
  );
  const { rerender } = render(ui(search));
  return { onSearchChange, show: (next: ExploreSearch) => rerender(ui(next)) };
}

const pageTitles = (root: HTMLElement) =>
  within(root)
    .queryAllByTestId('explore-card')
    .map(card => card.getAttribute('aria-label'));

beforeEach(() => {
  vi.clearAllMocks();
  client = new QueryClient();
  answers = {
    team: teamPages('team-1', item('t1'), item('t2')),
    public: publicPages(item('p1'), item('p2')),
  };
  h.get.mockImplementation(async (url: string) => {
    const answer = await answers[url.includes('tab=team') ? 'team' : 'public'];
    if (answer instanceof Error) throw answer;
    return { data: answer };
  });
  joinTeam('team-1');
});
afterEach(() =>
  act(() => {
    useUser.setState({ currentUser: null });
    useSelectedAccount.setState({ selectedAccount: null });
  })
);

describe('From {team} on Discover', () => {
  it("shows the team's four newest pages in their own section, between the stage and the week's pages", async () => {
    renderPage();
    const shelf = await screen.findByRole('region', { name: 'From Acme' });
    await waitFor(() => expect(pageTitles(shelf)).toEqual(['Page t1', 'Page t2']));
    expect(teamRequests()[0].searchParams.get('limit')).toBe('4');
    expect(shelf.dataset.testid).toBe('explore-team-shelf');
    const stage = await screen.findByTestId('explore-stage');
    expect(shelf.compareDocumentPosition(stage) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    const note = within(shelf).getByTestId('explore-team-note');
    expect(note.textContent).toBe('Only your team sees this');
    expect(note.title).toBe('Only members of Acme see this');
    expect(within(shelf).queryByTestId('explore-card-rank')).toBeNull();
    expect(within(shelf).getByRole('group', { name: 'Pages from Acme' }).tabIndex).toBe(0);
  });

  it('opens Your team from See all', async () => {
    const { onSearchChange } = renderPage();
    fireEvent.click(await screen.findByTestId('explore-team-see-all-btn'));
    expect(onSearchChange).toHaveBeenCalledWith({ tab: 'team' });
  });

  it('marks pages published in the last day as new', async () => {
    answers.team = teamPages(
      'team-1',
      item('fresh', { publishedAt: new Date(Date.now() - 23 * HOUR_MS).toISOString() }),
      item('older', { publishedAt: new Date(Date.now() - 25 * HOUR_MS).toISOString() })
    );
    renderPage();
    const shelf = await screen.findByTestId('explore-team-shelf');
    await waitFor(() => expect(pageTitles(shelf)).toHaveLength(2));
    const [fresh, older] = within(shelf).getAllByTestId('explore-card');
    expect(within(fresh).getByTestId('explore-card-new').textContent).toBe('New');
    expect(within(older).queryByTestId('explore-card-new')).toBeNull();
  });

  it('invites a team with nothing shared to share a page', async () => {
    answers.team = teamPages('team-1');
    renderPage();
    const empty = await screen.findByTestId('explore-team-empty');
    expect(within(empty).getByText('Nothing from Acme yet')).toBeTruthy();
    expect(
      within(empty).getByText('Share a page with your team and it shows up here. Only members of Acme will see it.')
    ).toBeTruthy();
    expect(within(empty).getByRole('link', { name: 'Go to my artifacts' }).getAttribute('href')).toBe('/artifacts');
    // The theme colors icons through --Icon-color, which would leave this one dark on the solid badge.
    const badge = within(empty).getByTestId('GroupIcon').parentElement!;
    expect(getComputedStyle(badge).getPropertyValue('--Icon-color')).toBe('currentColor');
    expect(screen.queryByTestId('explore-team-shelf')).toBeNull();
  });

  it('shows skeletons while it loads', () => {
    answers.team = new Promise(() => undefined);
    renderPage();
    expect(within(screen.getByTestId('explore-team-shelf')).getAllByTestId('explore-card-skeleton')).toHaveLength(4);
  });

  it('is left out when it fails to load, with the rest of the page still there', async () => {
    answers.team = new Error('offline');
    renderPage();
    await screen.findByTestId('explore-stage');
    await waitFor(() => expect(screen.queryByTestId('explore-team-shelf')).toBeNull());
    expect(teamRequests()).toHaveLength(1);
    expect(screen.queryByTestId('explore-error')).toBeNull();
  });

  it('is not on the list tabs', async () => {
    const { show } = renderPage({ q: 'maps' });
    for (const search of [{ q: 'maps' }, { tab: 'trending' }, { tab: 'new' }, { tab: 'views' }] as const) {
      show(search);
      await waitFor(() => expect(screen.queryAllByTestId('explore-card').length).toBeGreaterThan(0));
      expect(screen.queryByTestId('explore-team-shelf')).toBeNull();
    }
    expect(teamRequests()).toEqual([]);
  });

  it('steps Quick look through the section only, and counts its opens as the section\u0027s', async () => {
    renderPage();
    const shelf = await screen.findByTestId('explore-team-shelf');
    await waitFor(() => expect(pageTitles(shelf)).toHaveLength(2));
    const [first] = within(shelf).getAllByTestId('explore-card');
    fireEvent.click(first, { metaKey: true });
    expect(h.logEvent).toHaveBeenCalledWith({
      type: ExploreEvents.EXPLORE_PAGE_OPENED,
      metadata: { publicId: 't1', tab: 'discover', source: 'team_shelf' },
    });

    fireEvent.click(first);
    expect(screen.getByTestId('explore-quicklook-title').textContent).toBe('Page t1');
    expect(screen.getByTestId('explore-quicklook-access').getAttribute('aria-label')).toBe('Team');
    fireEvent.keyDown(screen.getByTestId('explore-quicklook'), { key: 'ArrowRight' });
    expect(screen.getByTestId('explore-quicklook-title').textContent).toBe('Page t2');
    fireEvent.keyDown(screen.getByTestId('explore-quicklook'), { key: 'ArrowRight' });
    expect(screen.getByTestId('explore-quicklook-title').textContent).toBe('Page t2');
  });

  it('keeps the Team chip off a public page', async () => {
    renderPage({ tab: 'new' });
    fireEvent.click((await screen.findAllByTestId('explore-card'))[0]);
    expect(screen.getByTestId('explore-quicklook-title').textContent).toBe('Page p1');
    expect(screen.queryByTestId('explore-quicklook-access')).toBeNull();
  });
});

describe('Your team tab', () => {
  it('sits after Discover and lists the team with total views, no ranks and no period', async () => {
    renderPage({ tab: 'team' });
    expect(screen.getAllByRole('tab').map(tab => tab.textContent)).toEqual([
      'Discover',
      'Your team',
      'Trending',
      'New',
      'Most viewed',
    ]);
    const list = await screen.findByRole('region', { name: 'From Acme' });
    await waitFor(() => expect(pageTitles(list)).toEqual(['Page t1', 'Page t2']));
    expect(within(list).getByTestId('explore-lens-chips')).toBeTruthy();
    expect(within(list).getAllByTestId('explore-card-stats')[0].textContent).toContain('1.2k');
    expect(screen.queryByTestId('explore-period')).toBeNull();
    expect(screen.queryByTestId('explore-card-rank')).toBeNull();
    expect(requests().map(url => url.searchParams.get('tab'))).toEqual(['team']);
  });

  it('applies search, tag and lens', async () => {
    renderPage({ tab: 'team', q: 'maps', tag: 'city', lens: 'useful' });
    await screen.findAllByTestId('explore-card');
    expect(Object.fromEntries(teamRequests()[0].searchParams)).toMatchObject({
      q: 'maps',
      tag: 'city',
      lens: 'useful',
    });
  });

  it('tells an empty team apart from a search with no results', async () => {
    answers.team = teamPages('team-1');
    const { show } = renderPage({ tab: 'team' });
    expect(await screen.findByTestId('explore-team-empty')).toBeTruthy();
    show({ tab: 'team', q: 'maps' });
    expect(await screen.findByTestId('explore-no-results')).toBeTruthy();
    expect(screen.queryByTestId('explore-team-empty')).toBeNull();
  });

  it('does not leave public pages under the team heading while the team list loads, or the reverse', async () => {
    const { show } = renderPage({ tab: 'new' });
    await screen.findAllByTestId('explore-card');
    answers.team = new Promise(() => undefined);
    show({ tab: 'team' });
    expect(pageTitles(document.body)).toEqual([]);

    answers.team = teamPages('team-1', item('t1'));
    client.removeQueries({ queryKey: ['explore'] });
    show({ tab: 'team', q: 'x' });
    await waitFor(() => expect(pageTitles(document.body)).toEqual(['Page t1']));
    answers.public = new Promise(() => undefined);
    show({ tab: 'views', q: 'x' });
    expect(pageTitles(document.body)).toEqual([]);
  });
});

describe('when the team changes', () => {
  it.each([{}, { tab: 'team' }] as const)('never shows the old pages under the new name (%o)', async search => {
    renderPage(search);
    const before = await screen.findByRole('region', { name: 'From Acme' });
    await waitFor(() => expect(pageTitles(before)).toEqual(['Page t1', 'Page t2']));

    let answer: (pages: ExploreResponse) => void = () => undefined;
    answers.team = new Promise(resolve => (answer = resolve));
    joinTeam('team-2', 'Globex');
    const after = await screen.findByRole('region', { name: 'From Globex' });
    expect(pageTitles(after)).toEqual([]);

    await act(async () => answer(teamPages('team-2', item('g1'))));
    await waitFor(() => expect(pageTitles(screen.getByRole('region', { name: 'From Globex' }))).toEqual(['Page g1']));
  });

  it.each([
    ['another team', 'team-2'],
    ['no team', undefined],
  ])('drops an answer for %s and checks who the viewer is and what they belong to, once', async (_case, teamId) => {
    answers.team = teamPages(teamId, item('other'));
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    renderPage({ tab: 'team' });
    await screen.findByTestId('explore-error');
    expect(pageTitles(document.body)).toEqual([]);
    expect(invalidate.mock.calls).toEqual([[{ queryKey: ['identify'] }], [{ queryKey: ['organizations', 'user'] }]]);
    expect(teamRequests()).toHaveLength(1);
  });

  it('drops pages already on screen once the server answers for another team', async () => {
    renderPage();
    const shelf = await screen.findByTestId('explore-team-shelf');
    await waitFor(() => expect(pageTitles(shelf)).toHaveLength(2));
    answers.team = teamPages(undefined);
    await act(() => client.invalidateQueries({ queryKey: ['explore'] }));
    await waitFor(() => expect(screen.queryByText('Page t1')).toBeNull());
    expect(screen.queryByTestId('explore-team-empty')).toBeNull();
  });
});

describe('in several organizations', () => {
  const inBoth = (): ExploreResponse => ({
    items: [
      item('a1', { organization: { id: 'team-1', name: 'Acme' } }),
      item('g1', { organization: { id: 'team-2', name: 'Globex' } }),
    ],
    nextSkip: null,
    teamIds: ['team-1', 'team-2'],
  });
  beforeEach(() => {
    joinTeams({ id: 'team-1', name: 'Acme' }, { id: 'team-2', name: 'Globex' });
    answers.team = inBoth();
  });

  it('lists every organization on one tab and names the one each page is from', async () => {
    renderPage({ tab: 'team' });
    const list = await screen.findByRole('region', { name: 'From your organizations' });
    await waitFor(() => expect(pageTitles(list)).toEqual(['Page a1', 'Page g1']));
    expect(
      within(list)
        .getAllByTestId('explore-card-organization')
        .map(node => node.textContent)
    ).toEqual(['Acme', 'Globex']);
  });

  it('keeps showing pages when the server lists fewer organizations than the browser knows', async () => {
    answers.team = { ...inBoth(), items: [item('a1')], teamIds: ['team-1'] };
    renderPage({ tab: 'team' });
    expect(await screen.findAllByTestId('explore-card')).toHaveLength(1);
  });

  it('drops pages from an organization the browser does not know', async () => {
    answers.team = { ...inBoth(), teamIds: ['team-1', 'team-3'] };
    renderPage({ tab: 'team' });
    await screen.findByTestId('explore-error');
    expect(pageTitles(document.body)).toEqual([]);
  });
});

describe('without a team', () => {
  const expectNoTeam = async () => {
    await screen.findByTestId('explore-stage');
    expect(screen.queryByTestId('explore-tab-team')).toBeNull();
    expect(screen.queryByTestId('explore-team-shelf')).toBeNull();
    expect(screen.queryByTestId('explore-team-empty')).toBeNull();
    expect(teamRequests()).toEqual([]);
  };

  it.each([{}, { tab: 'team' }] as const)('has no tab, section or team request (%o)', async search => {
    joinTeam(null);
    renderPage(search);
    await expectNoTeam();
    expect(screen.getByTestId('explore-tab-discover').getAttribute('aria-selected')).toBe('true');
  });

  it('is the same signed out, even with a team left in the browser', async () => {
    renderPage({ tab: 'team' }, ExploreVisitorProvider);
    await expectNoTeam();
    expect(requests().every(url => url.pathname === '/api/explore/public')).toBe(true);
  });
});
