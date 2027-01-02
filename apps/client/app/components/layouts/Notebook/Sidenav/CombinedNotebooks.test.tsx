import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { useCallback, useMemo, useState } from 'react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';
import CombinedNotebooks from './CombinedNotebooks';
import { useBulkActions } from './useBulkActions';

// Module mocks
vi.mock('zustand/react/shallow', () => ({ useShallow: (sel: unknown) => sel }));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useLocation: () => ({ pathname: '/' }),
}));

// Object options go through a real i18next instance so its interpolation (and HTML escaping) is exercised.
vi.mock('react-i18next', async () => {
  const i18n = (await import('i18next')).default.createInstance();
  await i18n.init({ lng: 'en', resources: {} });
  return {
    useTranslation: () => ({
      t: (_k: string, opts?: string | Record<string, unknown>) =>
        typeof opts === 'object' ? i18n.t(_k, opts) : (opts ?? _k),
    }),
    initReactI18next: { type: '3rdParty', init: vi.fn() },
  };
});

vi.mock('@client/config/general', () => ({ APP_NAME: 'TestApp' }));

// Parent layout store (selector-aware)
const mockSetOpenSideNav = vi.fn();
const mockSetShowMessageCounts = vi.fn();
const mockListFilters = vi.hoisted(() => ({ contentFilter: 'all', originFilter: 'all' }));
vi.mock('..', () => ({
  useNotebookLayout: vi.fn((sel: unknown) => {
    const state = {
      showMessageCounts: false,
      setShowMessageCounts: mockSetShowMessageCounts,
      setOpenSideNav: mockSetOpenSideNav,
      contentFilter: mockListFilters.contentFilter,
      setContentFilter: vi.fn(),
      originFilter: mockListFilters.originFilter,
      setOriginFilter: vi.fn(),
    };
    return typeof sel === 'function' ? (sel as (s: typeof state) => unknown)(state) : state;
  }),
}));

// Data hooks
const mockUseGetOwnSessions = vi.fn();
const mockUseGetSharedSessions = vi.fn();
const mockUseGetFavoriteSessions = vi.fn();
vi.mock('@client/app/hooks/data/sessions', () => ({
  useGetOwnSessions: (...args: unknown[]) => mockUseGetOwnSessions(...args),
  useGetSharedSessions: (...args: unknown[]) => mockUseGetSharedSessions(...args),
  useGetFavoriteSessions: () => mockUseGetFavoriteSessions(),
}));

const mockUseSearchProjects = vi.fn();
vi.mock('@client/app/hooks/data/projects', () => ({
  useSearchProjects: (...args: unknown[]) => mockUseSearchProjects(...args),
}));

const mockUseGetAgents = vi.fn();
vi.mock('@client/app/hooks/data/agents', () => ({
  useGetAgents: (...args: unknown[]) => mockUseGetAgents(...args),
}));

vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: () => ({ currentUser: { id: 'user-1', createdAt: '2020-01-01T00:00:00Z' } }),
}));

let mockAgentsEnabled = false;
vi.mock('@client/app/hooks/useFeatureEnabled', () => ({
  useFeatureEnabled: () => ({ isFeatureEnabled: () => mockAgentsEnabled }),
}));

vi.mock('@client/app/hooks/useIsMobile', () => ({
  useIsMobile: () => false,
}));

vi.mock('@client/app/hooks/useAdvancedSearch', () => ({
  useAdvancedSearch: () => ({
    openDrawer: vi.fn(),
    hasActiveFilters: () => false,
    getActiveFilterCount: () => 0,
  }),
}));

// useBulkActions - mocked so we can inspect the selectableSessions argument
vi.mock('./useBulkActions', () => ({
  useBulkActions: vi.fn(() => ({
    selectedItems: new Set<string>(),
    visibleSelectedIds: new Set<string>(),
    setSelectedItems: vi.fn(),
    isEditMode: false,
    bulkActionsOpen: false,
    setBulkActionsOpen: vi.fn(),
    bulkActionsPos: { top: 0, left: 0 },
    bulkPanelRef: { current: null },
    showDeleteConfirm: false,
    setShowDeleteConfirm: vi.fn(),
    deleteSessions: { isPending: false },
    handleToggleItemSelection: vi.fn(),
    handleToggleSelectAll: vi.fn(),
    handleFavoriteSelected: vi.fn(),
    handleDownloadSelected: vi.fn(),
    handleDeleteSelected: vi.fn(),
    handleDeleteConfirm: vi.fn(),
    openBulkActions: vi.fn(),
    closeBulkActions: vi.fn(),
  })),
}));

// Child-component stubs
vi.mock('./SidenavNav', () => ({ default: () => null }));
const bulkPanelProps = vi.hoisted(() => vi.fn());
vi.mock('./BulkActionsPanel', () => ({
  default: (props: unknown) => {
    bulkPanelProps(props);
    return null;
  },
}));
vi.mock('./NotebookRow', () => ({ default: () => null }));

// NotebookGroupList renders each item id so tests can assert membership
vi.mock('./NotebookGroupList', () => ({
  default: ({ items }: { items: Array<{ id: string }> }) => (
    <ul data-testid="notebook-group-list">
      {items.map(item => (
        <li key={item.id} data-testid={`loose-item-${item.id}`} />
      ))}
    </ul>
  ),
}));

// FiltersPanel stub exposes filter buttons via the real data-testid convention
vi.mock('./FiltersPanel', () => ({
  default: ({
    setTypeFilter,
    typeOptions,
  }: {
    setTypeFilter: (v: string) => void;
    typeOptions: Array<{ value: string; label: string }>;
    [key: string]: unknown;
  }) => (
    <div data-testid="filters-panel-stub">
      {typeOptions.map(opt => (
        <button key={opt.value} data-testid={`sidenav-filter-${opt.value}`} onClick={() => setTypeFilter(opt.value)} />
      ))}
    </div>
  ),
}));

vi.mock('@client/app/components/Project/SidenavItem', () => ({
  default: ({ project }: { project: { id: string; name: string } }) => (
    <div data-testid={`project-item-${project.id}`}>{project.name}</div>
  ),
}));

vi.mock('./ProjectSessionList', () => ({
  default: ({ project }: { project: { id: string } }) => <div data-testid={`project-sessions-${project.id}`} />,
}));

vi.mock('./ProjectModal', () => ({ default: () => null }));
vi.mock('./TagModal', () => ({ default: () => null }));
vi.mock('@client/app/components/common/ShareModal', () => ({ default: () => null }));
vi.mock('@client/app/components/ConfirmActionModal', () => ({
  default: ({ open, description }: { open: boolean; description: string }) =>
    open ? <div data-testid="confirm-description">{description}</div> : null,
}));
vi.mock('@client/app/components/Session/SearchBar', () => ({
  default: ({ handleChange }: { handleChange: (v: string) => void }) => (
    <input data-testid="search-stub" onChange={e => handleChange(e.target.value)} />
  ),
}));
vi.mock('@client/app/components/Notebook/Search/AdvancedSearchDrawer', () => ({ default: () => null }));

// Test wrapper
const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

// Test data factories
const makeSession = (id: string) => ({
  id,
  userId: 'user-1',
  name: `Session ${id}`,
  title: `Session ${id}`,
  type: 'session',
  lastUpdated: new Date('2024-01-01').toISOString(),
  updatedAt: new Date('2024-01-01').toISOString(),
  createdAt: new Date('2024-01-01').toISOString(),
  ownerId: 'user-1',
});

const makeProject = (id: string, sessionIds: string[]) => ({
  id,
  name: `Project ${id}`,
  description: '',
  sessionIds,
  createdAt: new Date('2024-01-01').toISOString(),
  updatedAt: new Date('2024-01-01').toISOString(),
  ownerId: 'user-1',
});

const emptyInfiniteQuery = {
  data: undefined,
  fetchNextPage: vi.fn(),
  hasNextPage: false,
  isFetching: false,
};

// Setup
beforeEach(() => {
  vi.clearAllMocks();
  mockAgentsEnabled = false;
  mockUseGetSharedSessions.mockReturnValue(emptyInfiniteQuery);
  mockUseGetFavoriteSessions.mockReturnValue({ data: undefined, isFetching: false });
  mockUseGetAgents.mockReturnValue({ data: undefined, isLoading: false });
  mockUseSearchProjects.mockReturnValue({ data: undefined, isLoading: false });
  mockUseGetOwnSessions.mockReturnValue(emptyInfiniteQuery);
});

const renderComponent = () => render(<CombinedNotebooks />, { wrapper: TestWrapper });

const openFiltersPanel = async () => {
  fireEvent.click(screen.getByTestId('sidenav-filters-btn'));
  await waitFor(() => screen.getByTestId('filters-panel-stub'));
};

// Tests
describe('CombinedNotebooks — project-session deduplication', () => {
  const projectSession = makeSession('session-p1');
  const looseSession = makeSession('session-loose');
  const project = makeProject('project-1', ['session-p1']);

  beforeEach(() => {
    mockUseGetOwnSessions.mockReturnValue({
      data: { pages: [{ data: [projectSession, looseSession], hasMore: false }] },
      fetchNextPage: vi.fn(),
      hasNextPage: false,
      isFetching: false,
    });
    mockUseSearchProjects.mockReturnValue({
      data: { pages: [{ data: [project], hasMore: false }] },
      isLoading: false,
    });
  });

  it('excludes project-member sessions from the loose list when typeFilter is all', () => {
    renderComponent();

    expect(screen.queryByTestId('loose-item-session-p1')).toBeNull();
    expect(screen.getByTestId('loose-item-session-loose')).toBeInTheDocument();
  });

  it('includes project-member sessions in the loose list when typeFilter is notebooks', async () => {
    renderComponent();

    await openFiltersPanel();
    fireEvent.click(screen.getByTestId('sidenav-filter-notebooks'));

    await waitFor(() => {
      expect(screen.getByTestId('loose-item-session-p1')).toBeInTheDocument();
    });
    expect(screen.getByTestId('loose-item-session-loose')).toBeInTheDocument();
  });

  it('excludes project-member sessions from selectableSessions passed to useBulkActions', () => {
    renderComponent();

    const calls = vi.mocked(useBulkActions).mock.calls;
    const lastArgs = calls[calls.length - 1][0];
    const selectableIds = lastArgs.selectableSessions.map((s: { id: string }) => s.id);

    expect(selectableIds).not.toContain('session-p1');
    expect(selectableIds).toContain('session-loose');
  });
});

describe('CombinedNotebooks - search empty state', () => {
  const search = (value: string) => fireEvent.change(screen.getByTestId('search-stub'), { target: { value } });

  it('shows an empty state when a query matches nothing', async () => {
    mockUseGetOwnSessions.mockReturnValue({
      data: { pages: [{ data: [], hasMore: false }] },
      fetchNextPage: vi.fn(),
      hasNextPage: false,
      isFetching: false,
    });
    renderComponent();
    expect(screen.queryByTestId('notebook-search-empty-state')).toBeNull();

    search('zzqx');

    expect(await screen.findByTestId('notebook-search-empty-state')).toHaveTextContent('No results for "zzqx"');
  });

  it('shows the query as typed, without HTML escapes', async () => {
    mockUseGetOwnSessions.mockReturnValue({
      data: { pages: [{ data: [], hasMore: false }] },
      fetchNextPage: vi.fn(),
      hasNextPage: false,
      isFetching: false,
    });
    renderComponent();

    search(`it's Q&A "a/b"`);

    expect(await screen.findByTestId('notebook-search-empty-state')).toHaveTextContent(
      `No results for "it's Q&A "a/b""`
    );
  });

  it('treats a whitespace-only query as an empty box', async () => {
    renderComponent();
    search('Chain');
    await waitFor(() => expect(mockUseGetOwnSessions).toHaveBeenLastCalledWith('Chain', undefined, undefined));

    search('   ');

    await waitFor(() => expect(mockUseGetOwnSessions).toHaveBeenLastCalledWith('', undefined, undefined));
    expect(mockUseGetSharedSessions).toHaveBeenLastCalledWith('', undefined);
    expect(screen.queryByTestId('notebook-search-empty-state')).toBeNull();
  });

  it('sends the query to the server lists without surrounding whitespace', async () => {
    renderComponent();

    search('  Chain  ');

    await waitFor(() => expect(mockUseGetOwnSessions).toHaveBeenLastCalledWith('Chain', undefined, undefined));
    expect(mockUseGetSharedSessions).toHaveBeenLastCalledWith('Chain', undefined);
  });

  it('does not show it when the query has results', () => {
    mockUseGetOwnSessions.mockReturnValue({
      data: { pages: [{ data: [makeSession('s1')], hasMore: false }] },
      fetchNextPage: vi.fn(),
      hasNextPage: false,
      isFetching: false,
    });
    renderComponent();
    search('Session');
    expect(screen.queryByTestId('notebook-search-empty-state')).toBeNull();
  });

  it.each([
    [
      'a favorite',
      () => mockUseGetFavoriteSessions.mockReturnValue({ data: [makeSession('fav-1')], isFetching: false }),
    ],
    [
      'a project',
      () =>
        mockUseSearchProjects.mockReturnValue({
          data: { pages: [{ data: [makeProject('project-1', [])], hasMore: false }] },
          isLoading: false,
        }),
    ],
    [
      'an agent',
      () => {
        mockAgentsEnabled = true;
        mockUseGetAgents.mockReturnValue({
          data: [{ id: 'agent-1', name: 'Agent agent-1', triggerWords: [] }],
          isLoading: false,
        });
      },
    ],
  ])('does not show it when only %s matches', (_label, arrange) => {
    arrange();
    renderComponent();
    search('1');
    expect(screen.queryByTestId('notebook-search-empty-state')).toBeNull();
  });

  it('shows it when the notebooks filter hides the only match, a project', async () => {
    mockUseSearchProjects.mockReturnValue({
      data: { pages: [{ data: [makeProject('project-1', [])], hasMore: false }] },
      isLoading: false,
    });
    renderComponent();
    await openFiltersPanel();
    fireEvent.click(screen.getByTestId('sidenav-filter-notebooks'));
    search('project');
    expect(await screen.findByTestId('notebook-search-empty-state')).toBeInTheDocument();
  });

  it('does not show it when a session query failed', () => {
    mockUseGetOwnSessions.mockReturnValue({ ...emptyInfiniteQuery, isError: true });
    renderComponent();
    search('zzqx');
    expect(screen.queryByTestId('notebook-search-empty-state')).toBeNull();
  });

  it('does not show it while the list is still fetching', () => {
    mockUseGetOwnSessions.mockReturnValue({ ...emptyInfiniteQuery, isFetching: true });
    renderComponent();
    search('zzqx');
    expect(screen.queryByTestId('notebook-search-empty-state')).toBeNull();
  });
});

describe('CombinedNotebooks - content and origin filters', () => {
  const projectSession = makeSession('session-p1');
  const project = makeProject('project-1', ['session-p1']);

  beforeEach(() => {
    mockUseGetOwnSessions.mockReturnValue({
      data: { pages: [{ data: [projectSession], hasMore: false }] },
      fetchNextPage: vi.fn(),
      hasNextPage: false,
      isFetching: false,
    });
    mockUseSearchProjects.mockReturnValue({
      data: { pages: [{ data: [project], hasMore: false }] },
      isLoading: false,
    });
  });

  afterEach(() => {
    mockListFilters.contentFilter = 'all';
    mockListFilters.originFilter = 'all';
  });

  it('requests the default lists with no server filters', () => {
    renderComponent();
    expect(mockUseGetOwnSessions).toHaveBeenLastCalledWith('', undefined, undefined);
    expect(mockUseGetSharedSessions).toHaveBeenLastCalledWith('', undefined);
  });

  it('passes the chosen filters to both server-paginated lists', () => {
    mockListFilters.contentFilter = 'images';
    mockListFilters.originFilter = 'hideApi';
    renderComponent();
    const filters = { hasImages: true, excludeOrigin: 'api' };
    expect(mockUseGetOwnSessions).toHaveBeenLastCalledWith('', undefined, filters);
    expect(mockUseGetSharedSessions).toHaveBeenLastCalledWith('', filters);
  });

  it('hides the Projects section and keeps its sessions in the list under a narrowing filter', () => {
    mockListFilters.originFilter = 'onlyApi';
    renderComponent();
    expect(screen.queryByTestId('project-item-project-1')).toBeNull();
    expect(screen.getByTestId('loose-item-session-p1')).toBeInTheDocument();
  });
});

describe('CombinedNotebooks - projects past the first page', () => {
  // 10 projects, newest first, served 8 per page like the real hook: page 1 has 8, page 2 has 2.
  const PAGE_SIZE = 8;
  const allProjects = Array.from({ length: 10 }, (_, i) => ({
    ...makeProject(`proj-${i + 1}`, []),
    updatedAt: new Date(Date.UTC(2024, 0, 10 - i)).toISOString(),
  }));
  const fetchNextProjects = vi.fn();

  // Stands in for useSearchProjects: matches the term on the server and pages the matches, with
  // a fresh query (back to page 1) per term.
  const useServerProjects = (search: string) => {
    const [pagesByTerm, setPagesByTerm] = useState<Record<string, number>>({});
    const pageCount = pagesByTerm[search] ?? 1;
    const pages = useMemo(() => {
      const matches = allProjects.filter(p => p.name.toLowerCase().includes(search.toLowerCase()));
      return Array.from({ length: pageCount }, (_, i) => ({
        data: matches.slice(i * PAGE_SIZE, (i + 1) * PAGE_SIZE),
        hasMore: matches.length > (i + 1) * PAGE_SIZE,
      }));
    }, [pageCount, search]);
    const fetchNextPage = useCallback(() => {
      fetchNextProjects();
      setPagesByTerm(prev => ({ ...prev, [search]: (prev[search] ?? 1) + 1 }));
    }, [search]);
    return {
      data: { pages },
      isLoading: false,
      isFetching: false,
      hasNextPage: pages[pages.length - 1].hasMore,
      fetchNextPage,
    };
  };

  const shownProjectIds = () =>
    screen.queryAllByTestId(/^project-item-/).map(el => el.getAttribute('data-testid')?.replace('project-item-', ''));

  // jsdom lays nothing out (every height is 0, so the list always "has room"); these make the
  // list overflow a 500px sidebar, scrolled to the top until a test scrolls it.
  let scrollHeight = 1000;
  let scrollTop = 0;
  const fillSidebar = () => {
    scrollHeight = 1000;
    scrollTop = 0;
    return [
      vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(() => scrollHeight),
      vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(500),
      vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(() => scrollTop),
    ];
  };
  const scrollToBottom = () => {
    scrollTop = 500;
    fireEvent.scroll(screen.getByTestId('combined-notebooks-scroll-region'));
  };
  let spies: Array<{ mockRestore: () => void }> = [];

  beforeEach(() => {
    mockUseSearchProjects.mockImplementation(useServerProjects);
  });

  afterEach(() => {
    spies.forEach(spy => spy.mockRestore());
    spies = [];
    mockListFilters.originFilter = 'all';
  });

  it('lists all 10 projects, newest first, when the Projects filter leaves room for more', async () => {
    spies = fillSidebar();
    renderComponent();
    await openFiltersPanel();
    expect(shownProjectIds()).toHaveLength(8);
    expect(fetchNextProjects).not.toHaveBeenCalled();

    scrollHeight = 450;
    fireEvent.click(screen.getByTestId('sidenav-filter-projects'));

    expect(await screen.findByTestId('project-item-proj-10')).toBeInTheDocument();
    expect(shownProjectIds()).toEqual(allProjects.map(p => p.id));
    expect(fetchNextProjects).toHaveBeenCalledTimes(1);
  });

  it('loads the next page of projects on scrolling to the bottom of a full sidebar', async () => {
    spies = fillSidebar();
    renderComponent();
    expect(shownProjectIds()).toHaveLength(8);
    expect(fetchNextProjects).not.toHaveBeenCalled();

    scrollToBottom();

    expect(await screen.findByTestId('project-item-proj-10', {}, { timeout: 2000 })).toBeInTheDocument();
    expect(shownProjectIds()).toEqual(allProjects.map(p => p.id));
    expect(fetchNextProjects).toHaveBeenCalledTimes(1);
  });

  it('finds the oldest project, which is on page 2, by searching', async () => {
    spies = fillSidebar();
    renderComponent();
    expect(screen.queryByTestId('project-item-proj-10')).toBeNull();

    fireEvent.change(screen.getByTestId('search-stub'), { target: { value: 'proj-10' } });

    expect(await screen.findByTestId('project-item-proj-10')).toBeInTheDocument();
    expect(shownProjectIds()).toEqual(['proj-10']);
    expect(mockUseSearchProjects).toHaveBeenLastCalledWith(
      'proj-10',
      { favorite: false },
      { by: 'updatedAt', direction: 'desc' },
      { enabled: true, propagateErrors: true }
    );
    expect(fetchNextProjects).not.toHaveBeenCalled();
    expect(screen.queryByTestId('notebook-search-empty-state')).toBeNull();
  });

  it('still hides a cached project that does not match the term', async () => {
    // A create or rename writes into every cached search, matching or not.
    mockUseSearchProjects.mockReturnValue({
      data: { pages: [{ data: [allProjects[0]], hasMore: false }] },
      isLoading: false,
    });
    renderComponent();
    expect(screen.getByTestId('project-item-proj-1')).toBeInTheDocument();

    fireEvent.change(screen.getByTestId('search-stub'), { target: { value: 'zzqx' } });

    await waitFor(() => expect(screen.queryByTestId('project-item-proj-1')).toBeNull());
  });

  const firstPageInFlight = (overrides: { isFetching: boolean }) => {
    const fetchNextPage = vi.fn();
    mockUseSearchProjects.mockReturnValue({
      data: { pages: [{ data: allProjects.slice(0, PAGE_SIZE), hasMore: true }] },
      isLoading: false,
      hasNextPage: true,
      fetchNextPage,
      ...overrides,
    });
    return fetchNextPage;
  };

  it('does not ask for another page while a projects request is in flight', () => {
    const fetchNextPage = firstPageInFlight({ isFetching: true });
    renderComponent();
    expect(fetchNextPage).not.toHaveBeenCalled();
  });

  it('waits for the session lists before topping up projects', () => {
    const fetchNextPage = firstPageInFlight({ isFetching: false });
    mockUseGetOwnSessions.mockReturnValue({ ...emptyInfiniteQuery, isFetching: true });
    renderComponent();
    expect(fetchNextPage).not.toHaveBeenCalled();
  });

  it('does not search or page projects while a narrowing filter hides them', () => {
    const fetchNextPage = firstPageInFlight({ isFetching: false });
    mockListFilters.originFilter = 'onlyApi';
    renderComponent();

    fireEvent.change(screen.getByTestId('search-stub'), { target: { value: 'proj' } });

    expect(mockUseSearchProjects).toHaveBeenLastCalledWith(
      'proj',
      { favorite: false },
      { by: 'updatedAt', direction: 'desc' },
      { enabled: false, propagateErrors: true }
    );
    expect(fetchNextPage).not.toHaveBeenCalled();
  });

  it('does not page projects on scroll while the notebooks filter hides them', async () => {
    spies = fillSidebar();
    renderComponent();
    await openFiltersPanel();
    fireEvent.click(screen.getByTestId('sidenav-filter-notebooks'));

    vi.useFakeTimers();
    try {
      scrollToBottom();
      act(() => vi.advanceTimersByTime(500));
    } finally {
      vi.useRealTimers();
    }
    expect(fetchNextProjects).not.toHaveBeenCalled();
  });

  it('cancels pending scroll pagination when a filter hides the projects', async () => {
    spies = fillSidebar();
    renderComponent();
    await openFiltersPanel();

    vi.useFakeTimers();
    try {
      scrollToBottom();
      fireEvent.click(screen.getByTestId('sidenav-filter-notebooks'));
      act(() => vi.advanceTimersByTime(500));
    } finally {
      vi.useRealTimers();
    }
    expect(fetchNextProjects).not.toHaveBeenCalled();
  });

  it('offers a load-more button for projects without scrolling', async () => {
    spies = fillSidebar();
    renderComponent();
    expect(shownProjectIds()).toHaveLength(8);

    fireEvent.click(screen.getByRole('button', { name: 'Load more projects' }));

    expect(await screen.findByTestId('project-item-proj-10')).toBeInTheDocument();
    expect(fetchNextProjects).toHaveBeenCalledTimes(1);
  });

  it('offers a retry instead of an empty search result when the first page fails', () => {
    const refetch = vi.fn();
    mockUseSearchProjects.mockReturnValue({ isError: true, refetch });
    renderComponent();

    fireEvent.change(screen.getByTestId('search-stub'), { target: { value: 'proj-10' } });

    expect(screen.getByRole('status')).toHaveTextContent('Could not load projects.');
    expect(screen.queryByTestId('notebook-search-empty-state')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading projects' }));
    expect(refetch).toHaveBeenCalledOnce();
  });

  it('keeps loaded projects and retries the failed page only when requested', () => {
    const fetchNextPage = vi.fn();
    mockUseSearchProjects.mockReturnValue({
      data: { pages: [{ data: allProjects.slice(0, PAGE_SIZE), hasMore: true }] },
      hasNextPage: true,
      isError: true,
      isFetchNextPageError: true,
      fetchNextPage,
    });
    renderComponent();

    expect(shownProjectIds()).toHaveLength(8);
    expect(fetchNextPage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading projects' }));
    expect(fetchNextPage).toHaveBeenCalledOnce();
  });
});

describe('CombinedNotebooks - bulk selection gate', () => {
  it('gates and counts only the visible selection, not a ghost one', () => {
    const own = makeSession('session-own');
    const ghost = { ...makeSession('session-ghost'), userId: 'someone-else' };
    const page = (session: typeof own) => ({
      data: { pages: [{ data: [session], hasMore: false }] },
      fetchNextPage: vi.fn(),
      hasNextPage: false,
      isFetching: false,
    });
    mockUseGetOwnSessions.mockReturnValue(page(own));
    mockUseGetSharedSessions.mockReturnValue(page(ghost));
    const base = vi.mocked(useBulkActions).getMockImplementation()!;
    vi.mocked(useBulkActions).mockImplementation(args => ({
      ...base(args),
      selectedItems: new Set([own.id, ghost.id]),
      visibleSelectedIds: new Set([own.id]),
      bulkActionsOpen: true,
      showDeleteConfirm: true,
    }));

    renderComponent();

    const props = bulkPanelProps.mock.lastCall![0] as { selectedCount: number; hiddenActions: string[] };
    expect(props.selectedCount).toBe(1);
    expect(props.hiddenActions).not.toContain('delete');
    expect(screen.getByTestId('confirm-description')).toHaveTextContent('delete 1 selected item?');
    vi.mocked(useBulkActions).mockImplementation(base);
  });
});
