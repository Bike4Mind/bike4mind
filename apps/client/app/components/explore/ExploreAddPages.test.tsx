// @vitest-environment jsdom
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { ExploreAddablePage, ExploreAudience, ExploreItem } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import { useUser } from '@client/app/contexts/UserContext';
import { useExploreAddPagesCallout, useExploreAudienceCallout } from '@client/app/stores/useExploreAudienceCallout';
import type { ExploreSearch } from './exploreSearch';

type ToastOptions = { action: { label: string; onClick: () => void } };
const h = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  success: vi.fn<(message: string, options: ToastOptions) => void>(),
}));
vi.mock('@/app/contexts/ApiContext', () => ({ api: { get: h.get, post: h.post, put: vi.fn(), delete: vi.fn() } }));
vi.mock('sonner', () => ({ toast: { success: h.success, error: vi.fn() } }));
vi.mock('@client/app/hooks/data/analytics', () => ({ useLogEvent: () => ({ mutate: vi.fn() }) }));
vi.mock('@client/app/hooks/data/settings', () => ({
  usePublicConfig: () => ({ data: { allowOpenRegistration: true }, isPending: false }),
}));
vi.mock('@client/config/general', async importOriginal => ({
  ...(await importOriginal<object>()),
  getBrandName: () => 'Bike4Mind',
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
const LISTED: ExploreItem = {
  publicId: 'listed',
  url: '/p/listed',
  title: 'Listed page',
  tags: [],
  kind: 'page',
  publishedAt: '2026-01-01T00:00:00.000Z',
  viewCount: 1,
  periodViews: 1,
  dailyViews: [],
  reactionCounts: { hot: 0, useful: 0, beautiful: 0, mindblown: 0 },
  myReactions: [],
  isOwn: false,
  publisher: { type: 'user', id: 'u2', displayName: 'Ada Lovelace', avatarUrl: null },
};
const mine = (publicId: string, viewCount = 1400): ExploreAddablePage => ({
  publicId,
  url: `/p/${publicId}`,
  title: `Mine ${publicId}`,
  publishedAt: `${new Date().getFullYear()}-06-18T12:00:00.000Z`,
  viewCount,
});

let addable: ExploreAddablePage[];
let audience: ExploreAudience;
let listed: ExploreItem[];
let membersOnlyCount: number;

function renderPage(initial: ExploreSearch = {}, Outer: React.ComponentType<React.PropsWithChildren> = React.Fragment) {
  const onSearchChange = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CssVarsProvider theme={theme}>
        <Outer>
          <ExplorePage search={initial} onSearchChange={onSearchChange} />
        </Outer>
      </CssVarsProvider>
    </QueryClientProvider>
  );
  return onSearchChange;
}
const callout = () => screen.queryByTestId('explore-add-pages-callout');
const headerButton = () => screen.queryByTestId('explore-add-pages-btn');
const dialog = () => screen.queryByTestId('explore-add-pages-dialog');
const confirm = () => screen.getByTestId('explore-add-pages-confirm-btn');
const tick = (id: string) => fireEvent.click(screen.getByTestId(`explore-add-pages-checkbox-${id}`));
const ticked = () =>
  screen
    .getAllByTestId('explore-add-pages-row')
    .filter(row => within(row).getByRole<HTMLInputElement>('checkbox').checked);
async function openPicker() {
  fireEvent.click(await screen.findByTestId('explore-add-pages-btn'));
  await screen.findAllByTestId('explore-add-pages-row');
}
const audienceChanged = () =>
  Object.assign(new Error('409'), {
    isAxiosError: true,
    response: { status: 409, data: { code: 'explore_audience_changed' } },
  });

beforeEach(() => {
  vi.clearAllMocks();
  addable = [mine('a'), mine('b', 1), mine('c')];
  audience = 'members';
  listed = [LISTED];
  membersOnlyCount = 0;
  h.get.mockImplementation(async (url: string) => {
    if (url === '/api/explore/my-pages') return { data: { pages: addable, audience } };
    return { data: { items: listed, nextSkip: null, membersOnlyCount, addableCount: addable.length } };
  });
  h.post.mockImplementation(async (_url: string, { publicIds }: { publicIds: string[] }) => {
    addable = addable.filter(page => !publicIds.includes(page.publicId));
    return { data: { count: publicIds.length } };
  });
  useUser.setState({ currentUser: { id: 'u1' } as never });
  useExploreAudienceCallout.setState({ dismissedBy: {} });
  useExploreAddPagesCallout.setState({ dismissedBy: {} });
});

describe('offering an owner their pages', () => {
  it.each([
    [3, "You have 3 public pages that aren't here yet. Pick the ones you want people to find."],
    [1, "You have 1 public page that isn't here yet. Pick the ones you want people to find."],
  ])('says %i of their pages could be here, on Discover and the lists', async (count, body) => {
    addable = addable.slice(0, count);
    renderPage();
    expect(await screen.findByText(body)).toBeInTheDocument();
    expect(headerButton()).toBeInTheDocument();
    expect(h.get.mock.calls.flat()).not.toContain('/api/explore/my-pages');
  });

  it('shows the callout on a list too', async () => {
    renderPage({ tab: 'new' });
    expect(await screen.findByTestId('explore-add-pages-callout')).toBeInTheDocument();
  });

  it('offers nothing with no page to add', async () => {
    addable = [];
    renderPage();
    await screen.findByTestId('explore-moods');
    expect(callout()).toBeNull();
    expect(headerButton()).toBeNull();
  });

  it('never offers a signed-out visitor anything', async () => {
    renderPage({}, ExploreVisitorProvider);
    await screen.findByTestId('explore-moods');
    expect(callout()).toBeNull();
    expect(headerButton()).toBeNull();
  });

  it('gives way to the audience callout, and follows it once that is put away', async () => {
    membersOnlyCount = 2;
    renderPage();
    fireEvent.click(await screen.findByTestId('explore-audience-callout-dismiss-btn'));
    expect(screen.queryByTestId('explore-audience-callout')).toBeNull();
    expect(callout()).toBeInTheDocument();
  });

  it('"Not now" hides only the callout, and is remembered for that user', async () => {
    renderPage();
    fireEvent.click(await screen.findByTestId('explore-add-pages-callout-dismiss-btn'));
    expect(callout()).toBeNull();
    expect(headerButton()).toBeInTheDocument();
    expect(localStorage.getItem('explore-add-pages-callout')).toContain('u1');
  });

  it.each([{}, { tab: 'new' } as const])('makes the offer inside an empty Explore instead (%o)', async search => {
    listed = [];
    renderPage(search);
    const empty = await screen.findByTestId('explore-empty');
    expect(
      within(empty).getByText('Be one of the first. You have 3 public pages you can add now.')
    ).toBeInTheDocument();
    expect(callout()).toBeNull();
    fireEvent.click(within(empty).getByTestId('explore-empty-choose-pages-btn'));
    expect(dialog()).toBeInTheDocument();
  });
});

describe('the picker', () => {
  it('starts with nothing ticked and says who will find the pages', async () => {
    renderPage();
    await openPicker();
    expect(ticked()).toHaveLength(0);
    expect(confirm()).toBeDisabled();
    expect(confirm()).toHaveTextContent('Add pages');
    expect(screen.getByTestId('explore-add-pages-selected')).toHaveTextContent('0 of 3 selected');
    expect(screen.getByTestId('explore-add-pages-audience')).toHaveTextContent(
      'Anyone signed in to Bike4Mind can find the pages you pick. They show your name and avatar.'
    );
    const [first, second] = screen.getAllByTestId('explore-add-pages-row');
    expect(first).toHaveTextContent('Published Jun 18 \u00b7 1.4k views');
    expect(second).toHaveTextContent('1 view');
    expect(within(first).getByRole('link', { name: 'Open Mine a in a new tab' })).toHaveAttribute('target', '_blank');
  });

  it('names everyone while Explore is open to visitors', async () => {
    audience = 'everyone';
    renderPage();
    await openPicker();
    expect(screen.getByTestId('explore-add-pages-audience')).toHaveTextContent(
      'Anyone can find the pages you pick, even without signing in. They show your name and avatar.'
    );
  });

  it('ticks from the row or all at once', async () => {
    renderPage();
    await openPicker();
    fireEvent.click(screen.getByText('Mine a'));
    expect(confirm()).toHaveTextContent('Add 1 page');
    const all = screen.getByTestId<HTMLInputElement>('explore-add-pages-select-all');
    fireEvent.click(all);
    expect(ticked()).toHaveLength(3);
    expect(confirm()).toHaveTextContent('Add 3 pages');
    fireEvent.click(all);
    expect(ticked()).toHaveLength(0);
  });

  it('adds only what was ticked, for the audience it named, and can show them', async () => {
    const onSearchChange = renderPage();
    await openPicker();
    tick('a');
    tick('c');
    fireEvent.click(confirm());
    await waitFor(() => expect(dialog()).toBeNull());
    expect(h.post.mock.calls).toEqual([['/api/explore/my-pages', { publicIds: ['a', 'c'], audience: 'members' }]]);
    const [message, options] = h.success.mock.calls[0];
    expect(message).toBe('2 pages added to Explore');
    expect(options.action.label).toBe('See them');
    options.action.onClick();
    expect(onSearchChange).toHaveBeenCalledWith({ tab: 'new' });
    expect(callout()).toBeNull();
    expect(headerButton()).toHaveFocus();
  });

  it('takes the offer away once every page is in, leaving focus on the page', async () => {
    addable = [mine('a')];
    renderPage();
    await openPicker();
    tick('a');
    fireEvent.click(confirm());
    await waitFor(() => expect(headerButton()).toBeNull());
    expect(h.success).toHaveBeenCalledWith('1 page added to Explore', {
      action: expect.objectContaining({ label: 'See it' }),
    });
    expect(screen.getByRole('heading', { level: 1 })).toHaveFocus();
  });

  it('keeps the choice when saving fails', async () => {
    h.post.mockRejectedValueOnce(new Error('nope'));
    renderPage();
    await openPicker();
    tick('b');
    fireEvent.click(confirm());
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't add your pages. Try again.");
    expect(ticked()).toHaveLength(1);
    expect(confirm()).toBeEnabled();
    expect(confirm()).toHaveFocus();
  });

  it.each([403, 429])('passes on what a %i refusal says, since trying again would not help', async status => {
    h.post.mockRejectedValueOnce(
      Object.assign(new Error('no'), {
        isAxiosError: true,
        response: { status, data: { error: 'Wait until Friday.' } },
      })
    );
    renderPage();
    await openPicker();
    tick('b');
    fireEvent.click(confirm());
    expect(await screen.findByRole('alert')).toHaveTextContent('Wait until Friday.');
    expect(ticked()).toHaveLength(1);
  });

  it('names no audience and adds nothing when the reload after a change fails', async () => {
    renderPage();
    await openPicker();
    tick('b');
    h.post.mockRejectedValueOnce(audienceChanged());
    h.get.mockRejectedValue(new Error('offline'));
    fireEvent.click(confirm());
    expect(await screen.findByTestId('explore-add-pages-retry-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('explore-add-pages-audience')).toBeNull();
    expect(confirm()).toBeDisabled();
  });

  it('asks again, naming the new audience, when it changed since the picker opened', async () => {
    renderPage();
    await openPicker();
    tick('b');
    audience = 'everyone';
    h.post.mockRejectedValueOnce(audienceChanged());
    fireEvent.click(confirm());
    expect(await screen.findByText(/^Anyone can find the pages you pick/)).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Who can find pages in Explore has changed.');
    expect(h.post).toHaveBeenCalledOnce();
    await waitFor(() => expect(confirm()).toBeEnabled());
    fireEvent.click(confirm());
    await waitFor(() => expect(h.post).toHaveBeenCalledTimes(2));
    expect(h.post.mock.calls[1][1]).toEqual({ publicIds: ['b'], audience: 'everyone' });
  });

  it('reads the list again when nothing it picked could be added', async () => {
    h.post.mockResolvedValueOnce({ data: { count: 0 } });
    renderPage();
    await openPicker();
    tick('b');
    addable = [mine('a')];
    fireEvent.click(confirm());
    await waitFor(() => expect(screen.getAllByTestId('explore-add-pages-row')).toHaveLength(1));
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't add your pages. Try again.");
    expect(confirm()).toBeDisabled();
    expect(h.success).not.toHaveBeenCalled();
  });

  it('cannot be closed or changed while it saves', async () => {
    h.post.mockReturnValueOnce(new Promise(() => {}));
    renderPage();
    await openPicker();
    tick('a');
    fireEvent.click(confirm());
    await waitFor(() => expect(confirm()).toHaveTextContent('Adding...'));
    expect(confirm()).toBeDisabled();
    fireEvent.keyDown(dialog()!, { key: 'Escape' });
    expect(dialog()).toBeInTheDocument();
    expect(screen.getByTestId('explore-add-pages-checkbox-b')).toBeDisabled();
  });

  it('says when the list could not load, and loads it on request', async () => {
    const answer = h.get.getMockImplementation()!;
    let failing = true;
    h.get.mockImplementation(async (url: string) => {
      if (failing && url === '/api/explore/my-pages') throw new Error('offline');
      return answer(url);
    });
    renderPage();
    fireEvent.click(await screen.findByTestId('explore-add-pages-btn'));
    expect(screen.getByTestId('explore-add-pages-loading')).toBeInTheDocument();
    expect(
      await screen.findByText("Couldn't load your pages. Check your connection and try again.")
    ).toBeInTheDocument();
    expect(confirm()).toBeDisabled();
    failing = false;
    fireEvent.click(screen.getByTestId('explore-add-pages-retry-btn'));
    expect(await screen.findAllByTestId('explore-add-pages-row')).toHaveLength(3);
  });

  it('goes back to the button that opened it, with nothing ticked next time', async () => {
    renderPage();
    const opener = await screen.findByTestId('explore-add-pages-callout-choose-btn');
    fireEvent.click(opener);
    await screen.findAllByTestId('explore-add-pages-row');
    tick('a');
    fireEvent.click(screen.getByTestId('explore-add-pages-cancel-btn'));
    await waitFor(() => expect(dialog()).toBeNull());
    expect(opener).toHaveFocus();
    await openPicker();
    expect(ticked()).toHaveLength(0);
  });
});
