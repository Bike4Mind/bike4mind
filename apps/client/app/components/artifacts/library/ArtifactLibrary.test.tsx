// @vitest-environment jsdom
import React, { useEffect, useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({
  post: vi.fn(),
  get: vi.fn(),
  getOrgArtifacts: async (_url: string): Promise<{ data: unknown }> => ({ data: null }),
  delete: vi.fn(),
  put: vi.fn(),
  publishAndShare: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

const exploreFlag = vi.hoisted(() => ({ enabled: true, available: true }));
vi.mock('@client/app/hooks/useExploreEnabled', () => ({
  useExploreEnabled: () => ({ ready: true, enabled: exploreFlag.enabled, available: exploreFlag.available }),
}));
vi.mock('@/app/contexts/ApiContext', () => ({
  api: {
    // The library also asks which organizations it can share with; that answer stays out of h.get's queue.
    get: (url: string, ...rest: unknown[]) =>
      url.startsWith('/api/org-artifacts') ? h.getOrgArtifacts(url) : h.get(url, ...rest),
    delete: h.delete,
    put: h.put,
    post: h.post,
  },
}));
vi.mock('@client/app/contexts/ApiContext', () => ({
  api: {
    // The library also asks which organizations it can share with; that answer stays out of h.get's queue.
    get: (url: string, ...rest: unknown[]) =>
      url.startsWith('/api/org-artifacts') ? h.getOrgArtifacts(url) : h.get(url, ...rest),
    delete: h.delete,
    put: h.put,
    post: h.post,
  },
}));
vi.mock('@tanstack/react-router', async () => {
  const ReactModule = await import('react');
  return {
    useNavigate: () => () => undefined,
    Link: ReactModule.forwardRef<HTMLAnchorElement, { to: string } & Record<string, unknown>>(
      ({ to, ...rest }, ref) => <a ref={ref} href={to} {...rest} />
    ),
  };
});
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (select: (state: { currentUser: { id: string } }) => unknown) => select({ currentUser: { id: 'user-1' } }),
}));
vi.mock('@client/app/components/Credits/AccountSelector', () => ({
  useSelectedAccount: (select: (state: { selectedAccount: null }) => unknown) => select({ selectedAccount: null }),
}));
vi.mock('@client/app/hooks/usePublishShare', () => ({
  usePublishShare: () => ({ publishAndShare: h.publishAndShare, modal: null }),
}));
vi.mock('@client/app/components/ProfileModal/PublishedArtifactSettings', () => ({
  PublishedArtifactSettings: () => <div data-testid="published-artifact-settings-stub" />,
}));
vi.mock('sonner', () => ({ toast: { success: h.toastSuccess, error: h.toastError } }));

import { ArtifactLibrary } from './ArtifactLibrary';
import { useArtifactLibraryView } from '@client/app/stores/useArtifactLibraryView';
import type { ArtifactLibrarySearch } from './artifactLibrarySearch';

const appTheme = extendTheme({ ...getThemeConfig() });

const LIVE = {
  publicId: 'pub-1',
  url: '/p/u/user-1/pricing',
  visibility: 'public',
  gateKind: 'passphrase',
  access: 'passphrase',
  viewCount: 42,
  viewsLast7Days: [0, 0, 0, 0, 0, 0, 0],
  lastViewedAt: null,
  thumbnailUrl: null,
  publishedAt: '2026-11-01T00:00:00.000Z',
  liveCount: 1,
};

const artifact = (index: number, extra: Record<string, unknown> = {}) => ({
  rowKind: 'artifact',
  id: `artifact_html_item-${index}_1700000000000_${index}`,
  type: 'html',
  title: `Artifact ${index}`,
  version: 3,
  updatedAt: '2026-11-01T00:00:00.000Z',
  live: null,
  sourceExists: null,
  sourceName: null,
  ...extra,
});

const FACETS = {
  all: 3,
  live: 1,
  notPublished: 2,
  byAccess: { public: 0, passphrase: 1, domain: 0, organization: 0, project: 0, private: 0 },
  byType: {},
};

const page = (artifacts: unknown[], offset: number, hasMore: boolean, facets: unknown = FACETS) => ({
  data: { artifacts, pagination: { total: 99, limit: 20, offset, hasMore }, ...(offset === 0 ? { facets } : {}) },
});

// Holds the filters the way the route does, and exposes the latest so tests can assert on the URL state.
let latestSearch: ArtifactLibrarySearch = {};
// Navigates the way the route does, so a test can change the search while the library stays mounted.
let navigate: (next: ArtifactLibrarySearch) => void = () => undefined;

const LibraryHarness = ({ initialSearch }: { initialSearch: ArtifactLibrarySearch }) => {
  const [search, setSearch] = useState<ArtifactLibrarySearch>(initialSearch);
  useEffect(() => {
    navigate = setSearch;
  }, []);
  useEffect(() => {
    latestSearch = search;
  }, [search]);
  return <ArtifactLibrary search={search} onSearchChange={setSearch} />;
};

const renderLibrary = (initialSearch: ArtifactLibrarySearch = { show: 'all' }) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <CssVarsProvider theme={appTheme}>
        <LibraryHarness initialSearch={initialSearch} />
      </CssVarsProvider>
    </QueryClientProvider>
  );

const openFilters = () => {
  if (!screen.queryByTestId('artifact-library-filter-popover'))
    fireEvent.click(screen.getByTestId('artifact-library-filter-btn'));
  return screen.getByTestId('artifact-library-filter-popover');
};

/** A menu item's label, without its shortcut hint. */
const menuLabel = (item: HTMLElement) => {
  const copy = item.cloneNode(true) as HTMLElement;
  copy.querySelectorAll('[data-shortcut]').forEach(node => node.remove());
  return copy.textContent;
};

const listCalls = () => h.get.mock.calls.filter(([url]) => String(url).startsWith('/api/artifacts?'));
const requestedParams = (callIndex: number) =>
  new URLSearchParams(String(listCalls()[callIndex][0]).split('?')[1] ?? '');

describe('ArtifactLibrary', () => {
  beforeEach(() => {
    h.get.mockReset();
    h.delete.mockReset().mockResolvedValue({ data: { success: true } });
    h.put.mockReset().mockResolvedValue({ data: {} });
    h.publishAndShare.mockReset();
    h.toastSuccess.mockReset();
    h.toastError.mockReset();
    useArtifactLibraryView.setState({ view: 'list' });
    latestSearch = {};
  });

  it('shows skeleton rows while the first page loads', () => {
    h.get.mockReturnValue(new Promise(() => {}));
    renderLibrary();

    expect(screen.getByTestId('artifact-library-loading').querySelectorAll('tbody tr')).toHaveLength(6);
  });

  it('shows the empty state with a New chat button when the user has no artifacts', async () => {
    h.get.mockResolvedValueOnce(page([], 0, false, { ...FACETS, all: 0, live: 0, notPublished: 0 }));
    renderLibrary();

    const empty = await screen.findByTestId('artifact-library-empty');
    expect(empty).toHaveTextContent('No artifacts yet');
    expect(within(empty).getByTestId('artifact-library-new-chat-btn')).toHaveAttribute('href', '/new');
    expect(screen.queryByTestId('artifact-library-load-more-btn')).toBeNull();
  });

  it('shows each row with its status, source, type, versions and views', async () => {
    h.get.mockResolvedValueOnce(
      page(
        [
          artifact(1, { sessionId: 'session-1', sourceExists: true, sourceName: 'Launch notes', live: LIVE }),
          artifact(2, { projectId: 'project-1', sourceExists: false }),
          artifact(3, { title: 'Desktop Mods', type: 'recharts' }),
        ],
        0,
        false
      )
    );
    renderLibrary();

    const live = await screen.findByTestId('artifact-library-row-artifact_html_item-1_1700000000000_1');
    expect(within(live).getByTestId('artifact-library-item-link')).toHaveAttribute(
      'href',
      '/artifacts/artifact_html_item-1_1700000000000_1'
    );
    expect(within(live).getByTestId('artifact-library-status-artifact_html_item-1_1700000000000_1')).toHaveAttribute(
      'data-access',
      'passphrase'
    );
    expect(within(live).getByTestId('artifact-source-link')).toHaveAttribute('href', '/notebooks/session-1');
    expect(live).toHaveTextContent('From Launch notes notebook');
    expect(live).toHaveTextContent('42');
    expect(within(live).getByLabelText('Copy live link for Artifact 1')).toBeInTheDocument();

    const deleted = screen.getByTestId('artifact-library-row-artifact_html_item-2_1700000000000_2');
    expect(deleted).toHaveTextContent('From a deleted project');
    expect(within(deleted).queryByTestId('artifact-source-link')).toBeNull();
    expect(deleted).toHaveTextContent('Not published');
    expect(deleted).toHaveTextContent('\u2013');
    expect(within(deleted).getByLabelText('Publish Artifact 2')).toBeInTheDocument();

    const standalone = screen.getByTestId('artifact-library-row-artifact_html_item-3_1700000000000_3');
    expect(standalone).toHaveTextContent('From API');
    expect(standalone).toHaveTextContent('Chart');

    const params = requestedParams(0);
    expect(params.get('sortBy')).toBe('updatedAt');
    expect(params.get('sortOrder')).toBe('desc');
    expect(params.get('facets')).toBe('true');
    expect(params.get('includePages')).toBe('true');
    expect(params.has('liveStatus')).toBe(false);
  });

  it('shows the status counts and sends the chosen filters from the Filter popover', async () => {
    h.get.mockResolvedValue(page([artifact(1, { live: LIVE })], 0, false));
    renderLibrary();

    await screen.findByTestId('artifact-filter-status-live');
    await waitFor(() => expect(screen.getByTestId('artifact-filter-status-live')).toHaveTextContent('Live 1'));
    expect(screen.getByTestId('artifact-filter-status-notPublished')).toHaveTextContent('Not published 2');
    // Access narrows live pages only, so its group waits for the Live view.
    expect(within(openFilters()).queryByTestId('artifact-filter-access-passphrase')).toBeNull();

    fireEvent.click(screen.getByTestId('artifact-filter-status-live'));
    await waitFor(() => expect(requestedParams(listCalls().length - 1).get('liveStatus')).toBe('live'));
    const access = await within(openFilters()).findByRole('group', { name: 'Access' });
    expect(access).toHaveTextContent('Passphrase1');

    fireEvent.click(screen.getByTestId('artifact-filter-access-passphrase'));
    fireEvent.click(screen.getByTestId('artifact-filter-access-public'));
    await waitFor(() =>
      expect(requestedParams(listCalls().length - 1).getAll('access')).toEqual(['passphrase', 'public'])
    );

    fireEvent.click(screen.getByTestId('artifact-filter-type-code'));
    await waitFor(() => expect(requestedParams(listCalls().length - 1).getAll('type')).toEqual(['code', 'python']));
    expect(screen.getByTestId('artifact-filter-type-code')).toBeChecked();
    expect(screen.getByTestId('artifact-library-filter-btn')).toHaveTextContent('Filter \u00b7 3');
    expect(screen.getByTestId('artifact-filter-pill-type-code')).toHaveTextContent('Code');
  });

  it('drops the access filters when the status goes back to All, and keeps them on Live', async () => {
    h.get.mockResolvedValue(page([artifact(1, { live: LIVE })], 0, false));
    renderLibrary();
    await screen.findByTestId('artifact-filter-status-live');

    fireEvent.click(screen.getByTestId('artifact-filter-status-live'));
    await within(openFilters()).findByRole('group', { name: 'Access' });
    fireEvent.click(screen.getByTestId('artifact-filter-access-passphrase'));
    await waitFor(() => expect(requestedParams(listCalls().length - 1).getAll('access')).toEqual(['passphrase']));

    fireEvent.click(screen.getByTestId('artifact-filter-status-live'));
    expect(screen.getByTestId('artifact-filter-access-passphrase')).toBeChecked();

    fireEvent.click(screen.getByTestId('artifact-filter-status-all'));
    await waitFor(() => expect(requestedParams(listCalls().length - 1).getAll('access')).toEqual([]));
    expect(requestedParams(listCalls().length - 1).get('liveStatus')).toBeNull();
    expect(latestSearch.access).toBeUndefined();
    expect(screen.queryByTestId('artifact-filter-access-passphrase')).toBeNull();
    expect(screen.queryByTestId('artifact-filter-pill-access-passphrase')).toBeNull();
  });

  it('offers no access filter when nothing is live', async () => {
    h.get.mockResolvedValueOnce(
      page([artifact(1)], 0, false, { ...FACETS, live: 0, byAccess: { ...FACETS.byAccess, passphrase: 0 } })
    );
    renderLibrary({ show: 'live' });

    await screen.findByTestId('artifact-filter-status-all');
    expect(within(openFilters()).queryByTestId('artifact-filter-access-passphrase')).toBeNull();
  });

  it('focuses the search with the / shortcut', async () => {
    h.get.mockResolvedValue(page([artifact(1)], 0, false));
    renderLibrary();
    await screen.findByTestId('artifact-library-table');

    fireEvent.keyDown(document.body, { key: '/' });
    expect(screen.getByTestId('artifact-library-search-input')).toHaveFocus();
  });

  it('says nothing matches the filters and clears them from the link', async () => {
    h.get.mockResolvedValueOnce(page([artifact(1)], 0, false)).mockResolvedValue(page([], 0, false));
    renderLibrary();

    await screen.findByTestId('artifact-library-table');
    fireEvent.click(within(openFilters()).getByTestId('artifact-filter-type-html'));
    const noMatches = await screen.findByTestId('artifact-library-no-matches');
    expect(noMatches).toHaveTextContent('No artifacts match these filters');

    h.get.mockResolvedValue(page([artifact(1)], 0, false));
    fireEvent.click(within(noMatches).getByTestId('artifact-library-clear-filters'));

    expect(await screen.findByTestId('artifact-library-row-artifact_html_item-1_1700000000000_1')).toBeInTheDocument();
    expect(screen.queryByTestId('artifact-filter-pill-type-html')).toBeNull();
    expect(latestSearch).toEqual({ show: 'all' });
  });

  it('names the search term when a search matches nothing', async () => {
    h.get.mockResolvedValue(page([], 0, false));
    renderLibrary();
    await screen.findByTestId('artifact-library-empty');

    // Skips the 300ms search debounce; shouldAdvanceTime keeps waitFor's own timers moving.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      fireEvent.change(screen.getByTestId('artifact-library-search-input'), { target: { value: 'mods' } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });

      await waitFor(() => expect(listCalls()).toHaveLength(2));
      expect(requestedParams(1).get('search')).toBe('mods');
      expect(await screen.findByTestId('artifact-library-no-matches')).toHaveTextContent('No artifacts match "mods"');
    } finally {
      vi.useRealTimers();
    }
  });

  it('follows a search the route changes while the library stays mounted', async () => {
    h.get.mockResolvedValue(page([], 0, false));
    renderLibrary({ show: 'all', q: 'first' });
    await screen.findByTestId('artifact-library-no-matches');
    expect(requestedParams(0).get('search')).toBe('first');

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      act(() => navigate({ show: 'all', q: 'second' }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });

      expect(screen.getByTestId('artifact-library-search-input')).toHaveValue('second');
      expect(latestSearch.q).toBe('second');
      await waitFor(() => expect(requestedParams(listCalls().length - 1).get('search')).toBe('second'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops a pending edit when the route changes the search', async () => {
    h.get.mockResolvedValue(page([], 0, false));
    renderLibrary({ show: 'all', q: 'first' });
    await screen.findByTestId('artifact-library-no-matches');

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      fireEvent.change(screen.getByTestId('artifact-library-search-input'), { target: { value: 'typed' } });
      act(() => navigate({ show: 'all', q: 'second' }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });

      expect(screen.getByTestId('artifact-library-search-input')).toHaveValue('second');
      expect(latestSearch.q).toBe('second');
      expect(listCalls().some((_, index) => requestedParams(index).get('search') === 'typed')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('loads the next page from the offset after the rows already shown', async () => {
    const firstPage = Array.from({ length: 20 }, (_, index) => artifact(index));
    h.get.mockResolvedValueOnce(page(firstPage, 0, true)).mockResolvedValueOnce(page([artifact(20)], 20, false));
    renderLibrary();

    expect(await screen.findByTestId('artifact-library-count')).toHaveTextContent('Showing 20 of 99');
    fireEvent.click(screen.getByTestId('artifact-library-load-more-btn'));

    await waitFor(() => expect(screen.getAllByTestId('artifact-library-item-link')).toHaveLength(21));
    expect(requestedParams(1).get('offset')).toBe('20');
    expect(requestedParams(1).has('facets')).toBe(false);
    expect(screen.queryByTestId('artifact-library-load-more-btn')).toBeNull();
  });

  it('keeps stale rows inert and offers no Load more while a filter change loads', async () => {
    const firstPage = Array.from({ length: 20 }, (_, index) => artifact(index));
    h.get.mockResolvedValueOnce(page(firstPage, 0, true)).mockReturnValue(new Promise(() => {}));
    renderLibrary();

    expect(await screen.findByTestId('artifact-library-load-more-btn')).toBeEnabled();
    fireEvent.click(within(openFilters()).getByTestId('artifact-filter-type-html'));

    await waitFor(() => expect(screen.queryByTestId('artifact-library-load-more-btn')).toBeNull());
    const staleRows = screen.getByTestId('artifact-library-table').closest('[aria-busy="true"]');
    expect(staleRows).toHaveStyle({ pointerEvents: 'none' });
  });

  it('shows a row once when it shifts onto the next page between loads', async () => {
    const firstPage = Array.from({ length: 20 }, (_, index) => artifact(index));
    h.get
      .mockResolvedValueOnce(page(firstPage, 0, true))
      .mockResolvedValueOnce(page([artifact(19), artifact(20)], 20, false));
    renderLibrary();

    fireEvent.click(await screen.findByTestId('artifact-library-load-more-btn'));

    await waitFor(() => expect(screen.getAllByTestId('artifact-library-item-link')).toHaveLength(21));
  });

  it('shows an error with a Retry button that reloads the list', async () => {
    h.get.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(page([artifact(1)], 0, false));
    renderLibrary();

    fireEvent.click(await screen.findByTestId('artifact-library-retry-btn'));

    expect(await screen.findByTestId('artifact-library-row-artifact_html_item-1_1700000000000_1')).toBeInTheDocument();
  });

  it('switches to the grid and remembers the choice under its own key', async () => {
    h.get.mockResolvedValue(page([artifact(1, { live: LIVE })], 0, false));
    renderLibrary();
    await screen.findByTestId('artifact-library-table');

    const toggle = screen.getByTestId('artifact-library-view-toggle');
    fireEvent.click(within(toggle).getByLabelText('Grid'));

    expect(await screen.findByTestId('artifact-library-grid')).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('artifact-library-view') ?? '{}').state.view).toBe('grid');
    expect(localStorage.getItem('published-artifacts-view')).toBeNull();
  });

  it('marks only the listed pages "In Explore" in the grid', async () => {
    useArtifactLibraryView.setState({ view: 'grid' });
    h.get.mockResolvedValue(
      page(
        [
          artifact(1, { live: { ...LIVE, listedInExplore: true } }),
          artifact(2, { live: { ...LIVE, publicId: 'pub-2', listedInExplore: false } }),
          artifact(3),
        ],
        0,
        false
      )
    );
    renderLibrary();
    await screen.findByTestId('artifact-library-grid');

    const chips = screen.getAllByTestId(/^artifact-library-explore-chip-/);
    expect(chips.map(chip => chip.getAttribute('data-testid'))).toEqual([
      'artifact-library-explore-chip-artifact_html_item-1_1700000000000_1',
    ]);
    expect(chips[0].textContent).toBe('In Explore');
  });

  it('marks a page its team can find in Explore', async () => {
    useArtifactLibraryView.setState({ view: 'grid' });
    h.get.mockResolvedValue(
      page(
        [
          artifact(1, { live: { ...LIVE, listedForTeam: true } }),
          artifact(2, { live: { ...LIVE, publicId: 'pub-2', listedForTeam: false } }),
        ],
        0,
        false
      )
    );
    renderLibrary();
    await screen.findByTestId('artifact-library-grid');

    const chips = screen.getAllByTestId(/^artifact-library-explore-chip-/);
    expect(chips.map(chip => chip.textContent)).toEqual(['In team Explore']);
  });

  it('shows no In Explore chip while Explore is switched off', async () => {
    Object.assign(exploreFlag, { enabled: false, available: false });
    try {
      useArtifactLibraryView.setState({ view: 'grid' });
      h.get.mockResolvedValue(page([artifact(1, { live: { ...LIVE, listedInExplore: true } })], 0, false));
      renderLibrary();
      await screen.findByTestId('artifact-library-grid');
      expect(screen.queryByTestId(/^artifact-library-explore-chip-/)).not.toBeInTheDocument();
    } finally {
      Object.assign(exploreFlag, { enabled: true, available: true });
    }
  });

  describe('delete', () => {
    const openDelete = async (row: ReturnType<typeof artifact>) => {
      h.get.mockResolvedValue(page([row], 0, false));
      renderLibrary();
      fireEvent.click(await screen.findByTestId(`artifact-row-menu-${row.id}`));
      fireEvent.click(await screen.findByText('Delete...'));
      return screen.findByTestId('artifact-delete-dialog');
    };

    it('takes the live page down by default', async () => {
      const row = artifact(1, { live: LIVE });
      const dialog = await openDelete(row);

      expect(dialog).toHaveTextContent('Delete "Artifact 1"?');
      expect(dialog).toHaveTextContent('All 3 versions are removed. Its live page has 42 views.');
      expect(within(dialog).getByTestId('artifact-delete-unpublish-checkbox')).toBeChecked();

      fireEvent.click(within(dialog).getByTestId('artifact-delete-confirm-btn'));

      await waitFor(() =>
        expect(h.delete).toHaveBeenCalledWith(`/api/artifacts/${row.id}`, { data: { unpublish: true } })
      );
      expect(h.toastSuccess).toHaveBeenCalledWith('Deleted "Artifact 1"');
    });

    it('sends one request when the confirm button is clicked twice', async () => {
      const row = artifact(1, { live: LIVE });
      const dialog = await openDelete(row);
      const confirm = within(dialog).getByTestId('artifact-delete-confirm-btn');

      fireEvent.click(confirm);
      fireEvent.click(confirm);

      await waitFor(() => expect(h.toastSuccess).toHaveBeenCalledWith('Deleted "Artifact 1"'));
      expect(h.delete).toHaveBeenCalledTimes(1);
    });

    it('allows a retry after the request fails', async () => {
      h.delete.mockRejectedValueOnce(new Error('boom'));
      const row = artifact(1, { live: LIVE });
      const dialog = await openDelete(row);
      const confirm = within(dialog).getByTestId('artifact-delete-confirm-btn');

      fireEvent.click(confirm);
      await waitFor(() => expect(h.toastError).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(confirm).not.toBeDisabled());

      fireEvent.click(confirm);
      await waitFor(() => expect(h.toastSuccess).toHaveBeenCalledWith('Deleted "Artifact 1"'));
      expect(h.delete).toHaveBeenCalledTimes(2);
      expect(h.toastError).toHaveBeenCalledTimes(1);
    });

    it('names every live page when there are several', async () => {
      const dialog = await openDelete(artifact(1, { live: { ...LIVE, liveCount: 3 } }));

      expect(dialog).toHaveTextContent('It has 3 live pages; the newest has 42 views.');
      expect(dialog).toHaveTextContent('Also take down all 3 of its live pages');
    });

    it('leaves the live page up when the box is unchecked', async () => {
      const row = artifact(1, { live: LIVE });
      const dialog = await openDelete(row);

      fireEvent.click(within(dialog).getByTestId('artifact-delete-unpublish-checkbox'));
      fireEvent.click(within(dialog).getByTestId('artifact-delete-confirm-btn'));

      await waitFor(() =>
        expect(h.delete).toHaveBeenCalledWith(`/api/artifacts/${row.id}`, { data: { unpublish: false } })
      );
    });

    it('offers no checkbox for an artifact that is not live', async () => {
      const dialog = await openDelete(artifact(2));

      expect(within(dialog).queryByTestId('artifact-delete-unpublish-checkbox')).toBeNull();
      expect(dialog).not.toHaveTextContent('live page');
    });
  });

  it('shows the live-only menu items only for a live artifact', async () => {
    const live = artifact(1, { live: LIVE, sessionId: 'session-1', sourceExists: true, sourceName: 'Notes' });
    const draft = artifact(2, { projectId: 'p1', sourceExists: false });
    h.get.mockResolvedValue(page([live, draft], 0, false));
    renderLibrary();

    fireEvent.click(await screen.findByTestId(`artifact-row-menu-${live.id}`));
    const liveMenu = await screen.findByTestId(`artifact-row-menu-${live.id}-list`);
    expect(within(liveMenu).getAllByRole('menuitem').map(menuLabel)).toEqual([
      'Open',
      'Copy link',
      'Rename',
      'Share...',
      'Page settings...',
      'Open in new tab',
      'Download.html',
      'Open source notebook',
      'Unpublish',
      'Delete...',
    ]);
    expect(within(liveMenu).getByText('Delete...').closest('[role="menuitem"]')).toHaveClass('MuiMenuItem-colorDanger');
    fireEvent.keyDown(liveMenu, { key: 'Escape' });

    fireEvent.click(screen.getByTestId(`artifact-row-menu-${draft.id}`));
    const draftMenu = await screen.findByTestId(`artifact-row-menu-${draft.id}-list`);
    const draftItems = within(draftMenu).getAllByRole('menuitem').map(menuLabel);
    expect(draftItems).toContain('Publish...');
    expect(draftItems).not.toContain('Unpublish');
    expect(draftItems).not.toContain('Copy link');
    expect(draftItems.some(item => item?.startsWith('Open source'))).toBe(false);
  });

  it('renames through the artifact update route', async () => {
    const row = artifact(1);
    h.get.mockResolvedValue(page([row], 0, false));
    renderLibrary();

    fireEvent.click(await screen.findByTestId(`artifact-row-menu-${row.id}`));
    fireEvent.click(await screen.findByText('Rename'));
    fireEvent.change(await screen.findByTestId('artifact-rename-input'), { target: { value: 'Pricing v2' } });
    fireEvent.click(screen.getByTestId('artifact-rename-save-btn'));

    await waitFor(() => expect(h.put).toHaveBeenCalledWith(`/api/artifacts/${row.id}`, { title: 'Pricing v2' }));
    expect(h.toastSuccess).toHaveBeenCalledWith('Renamed');
  });

  it('sends one rename request when the save button is clicked twice', async () => {
    const row = artifact(1);
    h.get.mockResolvedValue(page([row], 0, false));
    renderLibrary();

    fireEvent.click(await screen.findByTestId(`artifact-row-menu-${row.id}`));
    fireEvent.click(await screen.findByText('Rename'));
    fireEvent.change(await screen.findByTestId('artifact-rename-input'), { target: { value: 'Pricing v2' } });
    const save = screen.getByTestId('artifact-rename-save-btn');
    fireEvent.click(save);
    fireEvent.click(save);

    await waitFor(() => expect(h.toastSuccess).toHaveBeenCalledWith('Renamed'));
    expect(h.put).toHaveBeenCalledTimes(1);
  });

  it('sends one unpublish request when the confirm button is clicked twice', async () => {
    const row = artifact(1, { live: LIVE });
    h.get.mockResolvedValue(page([row], 0, false));
    renderLibrary();

    fireEvent.click(await screen.findByTestId(`artifact-row-menu-${row.id}`));
    fireEvent.click(await screen.findByText('Unpublish'));
    const confirm = within(await screen.findByTestId('artifact-unpublish-dialog')).getByTestId(
      'artifact-unpublish-confirm-btn'
    );
    fireEvent.click(confirm);
    fireEvent.click(confirm);

    await waitFor(() => expect(h.toastSuccess).toHaveBeenCalled());
    expect(h.delete).toHaveBeenCalledTimes(1);
  });

  it('opens Rename with the R shortcut from the row menu', async () => {
    const row = artifact(1);
    h.get.mockResolvedValue(page([row], 0, false));
    renderLibrary();

    fireEvent.click(await screen.findByTestId(`artifact-row-menu-${row.id}`));
    fireEvent.keyDown(await screen.findByTestId(`artifact-row-menu-${row.id}-list`), { key: 'r' });

    expect(await screen.findByTestId('artifact-rename-input')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId(`artifact-row-menu-${row.id}-list`)).toBeNull());
  });

  it('opens the existing publish dialog with the artifact publish wiring', async () => {
    const row = artifact(1);
    h.get.mockImplementation(async (url: string) =>
      url.startsWith('/api/artifacts?')
        ? page([row], 0, false)
        : { data: { artifact: row, content: { content: '<p>hi</p>' } } }
    );
    renderLibrary();

    fireEvent.click(await screen.findByLabelText('Publish Artifact 1'));

    await waitFor(() => expect(h.publishAndShare).toHaveBeenCalledTimes(1));
    expect(h.get).toHaveBeenCalledWith(`/api/artifacts/${row.id}?includeContent=true`);
    const options = h.publishAndShare.mock.calls[0][0];
    expect(options.title).toBe('Artifact 1');
    expect(options.policySource).toEqual({ artifactId: row.id });
    expect(typeof options.resolveExisting).toBe('function');
  });

  describe('organization artifacts', () => {
    const shared = {
      id: 'copy-1',
      title: 'Quarterly plan',
      organization: { id: 'org-1', name: 'Acme' },
      role: 'view',
      currentVersion: 1,
      updatedAt: '2026-11-01T00:00:00.000Z',
      updatedBy: null,
      deletedAt: null,
    };
    const hidden = h.getOrgArtifacts;
    beforeEach(() => {
      h.post.mockReset().mockReturnValue(new Promise(() => undefined));
      h.get.mockResolvedValue(page([artifact(1), artifact(2, { type: 'react' })], 0, false));
      h.getOrgArtifacts = async () => ({
        data: { organizations: [{ id: 'org-1', name: 'Acme' }], items: [shared], hasMore: false },
      });
    });
    afterEach(() => {
      h.getOrgArtifacts = hidden;
    });

    const openMenu = async (index: number) => {
      const menuButton = await screen.findByRole('button', { name: `More actions for Artifact ${index}` });
      fireEvent.click(menuButton);
    };

    it('lists the copies under their own segment, without the filters that do not apply', async () => {
      renderLibrary();
      fireEvent.click(await screen.findByTestId('artifact-filter-status-organization'));

      expect(await screen.findByTestId('org-artifact-row-copy-1')).toHaveTextContent('Quarterly plan');
      expect(latestSearch.show).toBe('organization');
      expect(screen.queryByTestId('artifact-library-filter-btn')).not.toBeInTheDocument();
      expect(screen.queryByTestId('artifact-library-count')).not.toBeInTheDocument();
    });

    it('never sends the segment to the artifacts API as a status', async () => {
      renderLibrary({ show: 'organization' });
      await screen.findByTestId('org-artifact-row-copy-1');
      expect(h.get.mock.calls.map(([url]) => String(url)).join()).not.toContain('organization');
    });

    it('offers sharing for HTML, and says why not for other types', async () => {
      renderLibrary();
      await screen.findByTestId('artifact-filter-status-organization');
      await openMenu(1);
      expect(await screen.findByTestId('artifact-menu-share-with-organization')).not.toHaveAttribute('aria-disabled');
      fireEvent.keyDown(screen.getByTestId('artifact-menu-share-with-organization'), { key: 'Escape' });
      await openMenu(2);
      await waitFor(() =>
        expect(screen.getByTestId('artifact-menu-share-with-organization')).toHaveAttribute('aria-disabled', 'true')
      );
    });

    it('opens the share dialog for the chosen artifact', async () => {
      renderLibrary();
      await screen.findByTestId('artifact-filter-status-organization');
      await openMenu(1);
      fireEvent.click(await screen.findByTestId('artifact-menu-share-with-organization'));
      expect(await screen.findByTestId('org-artifact-share-dialog')).toBeInTheDocument();
      await waitFor(() =>
        expect(h.post).toHaveBeenCalledWith(
          '/api/org-artifacts/preview',
          expect.objectContaining({ artifactId: artifact(1).id, organizationId: 'org-1' })
        )
      );
    });

    it('shows nothing about organizations while the feature is hidden, even from a link', async () => {
      h.getOrgArtifacts = async () => {
        throw Object.assign(new Error('Not found'), { isAxiosError: true, response: { status: 404 } });
      };
      renderLibrary({ show: 'organization' });
      await screen.findByTestId('artifact-library-row-artifact_html_item-1_1700000000000_1');
      expect(screen.queryByTestId('artifact-filter-status-organization')).not.toBeInTheDocument();
      await openMenu(1);
      expect(await screen.findByText('Rename')).toBeInTheDocument();
      expect(screen.queryByTestId('artifact-menu-share-with-organization')).not.toBeInTheDocument();
    });
  });
});
