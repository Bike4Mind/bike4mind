import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { useAccessToken } from '@client/app/hooks/useAccessToken';
import { isDiscoverySkippedThisLoad, resetDiscoverySkipForTests } from '@client/lib/gears/discovery';
import LakePage from './LakePage';
import type { LakePageTab, LakeSettingsSheetTab } from './lakePageSearch';

const h = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  del: vi.fn(),
  flags: {} as Record<string, boolean>,
}));

vi.mock('@client/app/contexts/AdminSettingsContext', () => ({
  useAdminSettings: () => ({ getSetting: (_key: string, fallback = '') => fallback }),
}));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: h.get, post: h.post, delete: h.del } }));
vi.mock('@client/app/hooks/useAdminSettingsCache', () => ({
  useAdminSettingsCache: () => ({
    isLoading: false,
    authedSettingsLoaded: true,
    error: null,
    isFeatureEnabled: (name: string) => !!h.flags[name],
  }),
  useFeatureFlags: (names: string[]) => Object.fromEntries(names.map(n => [n, !!h.flags[n]])),
}));
// NotFound pulls next/image and the logo hook; the page only needs to render it.
vi.mock('@client/app/components/NotFound', () => ({ default: () => <div data-testid="notfound-page" /> }));
// The file browser and chat button have their own suites; here only their mounting matters.
vi.mock('../DataLakeViewer', () => ({
  default: ({ canManage, showHeader }: { canManage?: boolean; showHeader?: boolean }) => (
    <div data-testid="lake-page-viewer" data-can-manage={String(!!canManage)} data-show-header={String(showHeader)} />
  ),
}));
vi.mock('@client/app/components/datalake/StartLakeChatButton', () => ({
  default: ({ testId }: { testId: string }) => <button data-testid={testId}>Start chat</button>,
}));
vi.mock('@client/app/components/datalake/lakeVisibility', async importOriginal => ({
  ...(await importOriginal<typeof import('@client/app/components/datalake/lakeVisibility')>()),
  isBuiltInLake: (lake: { id?: string }) => lake.id === 'builtin1',
}));
// The sheet has its own suite; here only what the page hands it matters. Its Review proposals closes
// it and then calls the hand-off, which the stub mirrors.
vi.mock('./LakeSettingsSheet', () => ({
  default: ({
    lake,
    onClose,
    onReviewProposals,
    initialTab,
  }: {
    lake: { id: string } | null;
    onClose: () => void;
    onReviewProposals?: () => void;
    initialTab?: string;
  }) =>
    lake ? (
      <div data-testid="lake-page-settings-sheet" data-initial-tab={initialTab}>
        <button data-testid="lake-page-settings-sheet-close-btn" onClick={onClose} />
        {onReviewProposals && (
          <button
            data-testid="lake-page-settings-sheet-review-btn"
            onClick={() => {
              onClose();
              onReviewProposals();
            }}
          />
        )}
      </div>
    ) : (
      <div data-testid="lake-page-settings-sheet-closed" />
    ),
}));

const appTheme = extendTheme({ ...getThemeConfig() });

const LAKE = {
  id: 'lake1',
  slug: 'lake1',
  name: 'Harbour notes',
  description: 'Field notes from the harbour',
  fileTagPrefix: 'hn:',
  datalakeTag: 'datalake:lake1',
  createdByUserId: 'owner',
  status: 'active',
  isPublic: true,
};
const managerViewer = { canManage: true, canManageSettings: true, canRebuild: true, isOwn: true };
const readerViewer = { canManage: false, canManageSettings: false, canRebuild: false, isOwn: false };

const proposal = {
  id: 'prop-1',
  dataLakeId: 'lake1',
  status: 'pending',
  sourceUrl: 'https://example.com/report',
  canonicalSourceKey: 'https://example.com/report',
  title: 'Quarterly report',
  excerpt: 'a sample of the source text',
  proposedTags: ['finance'],
  provenance: { producer: 'research_run', query: 'quarterly filings', retrievedAt: '2026-08-01T00:00:00Z' },
};

let lakeResponse: () => unknown;
let runsResponse: () => unknown[];
let digestRows: { dataLakeId: string; name: string | null; subscribedAt: string; cadence: 'daily' | 'weekly' }[] = [];
let feedResponse: (config?: { params?: { before?: string } }) => Promise<unknown>;

const FEED_FILE = {
  kind: 'file_added',
  id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
  at: '2026-08-02T00:00:00.000Z',
  fabFileId: 'f1',
  fileName: 'Harbour tides.md',
};
const feedWith = (items: unknown[]) => () => Promise.resolve({ data: { items, hasMore: false } });

const routeGet = (url: string, config?: { params?: { before?: string } }) => {
  if (url === '/api/data-lakes/lake1') return Promise.resolve({ data: lakeResponse() });
  if (url === '/api/data-lakes/builtin1') return Promise.resolve({ data: { ...lakeResponse(), id: 'builtin1' } });
  if (url === '/api/lake-digest/subscriptions') return Promise.resolve({ data: { data: digestRows } });
  if (url === '/api/data-lakes/lake1/feed') return feedResponse(config);
  if (url === '/api/data-lakes')
    return Promise.resolve({ data: { data: [{ ...LAKE, canManage: true, isOwn: true }] } });
  if (url === '/api/data-lakes/lake1/proposals') return Promise.resolve({ data: { data: [proposal] } });
  if (url === '/api/data-lakes/lake1/proposals/host-counts') return Promise.resolve({ data: { data: {} } });
  if (url === '/api/data-lakes/lake1/research/configs')
    return Promise.resolve({ data: { data: [], pendingProposals: 0 } });
  if (url === '/api/data-lakes/lake1/research/runs') return Promise.resolve({ data: { data: runsResponse() } });
  return Promise.reject(Object.assign(new Error('not found'), { isAxiosError: true, response: { status: 404 } }));
};

const renderPage = (tab?: LakePageTab, lakeId = 'lake1', settings?: LakeSettingsSheetTab, digest?: 'on') => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onTabChange = vi.fn();
  const onSettingsClose = vi.fn();
  const onDigestHandled = vi.fn();
  const tree = (t?: LakePageTab) => (
    <QueryClientProvider client={client}>
      <CssVarsProvider theme={appTheme}>
        <LakePage
          lakeId={lakeId}
          tab={t}
          onTabChange={onTabChange}
          settings={settings}
          onSettingsClose={onSettingsClose}
          digest={digest}
          onDigestHandled={onDigestHandled}
        />
      </CssVarsProvider>
    </QueryClientProvider>
  );
  const view = render(tree(tab));
  return { onTabChange, onSettingsClose, onDigestHandled, setTab: (t: LakePageTab) => view.rerender(tree(t)) };
};

const feedPages = (pages: { items: unknown[]; hasMore: boolean }[]) => (config?: { params?: { before?: string } }) => {
  const index = config?.params?.before ? Number(config.params.before) : 0;
  const page = pages[index] ?? { items: [], hasMore: false };
  return Promise.resolve({ data: { ...page, nextCursor: String(index + 1) } });
};

const calledUrls = () => h.get.mock.calls.map(c => String(c[0]));

describe('LakePage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.flags = { EnableDataLakes: true, EnableLakeFollow: true };
    h.get.mockImplementation(routeGet);
    lakeResponse = () => ({ ...LAKE, viewer: { ...managerViewer, pendingProposalCount: 1 } });
    feedResponse = feedWith([]);
    runsResponse = () => [];
  });
  afterEach(() => vi.useRealTimers());

  it('renders a manager both tabs, Settings, and lands on Needs a decision while proposals wait', async () => {
    renderPage();

    expect(await screen.findByTestId('lake-page-title')).toHaveTextContent('Harbour notes');
    expect(screen.getByTestId('lake-page-status')).toHaveTextContent('Live');
    expect(screen.getByTestId('lake-page-visibility')).toHaveTextContent('Public');
    expect(screen.getByTestId('lake-page-tab-decisions')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('lake-page-tab-knows')).toBeInTheDocument();
    expect(await screen.findByTestId('lake-page-settings-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('lake-follow-btn-lake1')).toBeNull();
    expect(await screen.findByTestId('datalake-proposal-row')).toBeInTheDocument();
  });

  it('orders the tabs Needs a decision, What is new, What the lake knows', async () => {
    renderPage();
    const tablist = await screen.findByTestId('lake-page-tablist');
    await screen.findByTestId('lake-page-tab-decisions');
    expect(Array.from(tablist.querySelectorAll('[role="tab"]')).map(t => t.getAttribute('data-testid'))).toEqual([
      'lake-page-tab-decisions',
      'lake-page-tab-new',
      'lake-page-tab-knows',
    ]);
  });

  it('lands on What is new when nothing is pending and the first feed page has items', async () => {
    lakeResponse = () => ({ ...LAKE, viewer: readerViewer });
    feedResponse = feedWith([FEED_FILE]);
    renderPage();

    expect(await screen.findByTestId('lake-page-tab-new')).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByTestId('lake-feed-file-f1')).toHaveTextContent('Harbour tides.md');
  });

  it('lands on What the lake knows when the feed cannot be read', async () => {
    lakeResponse = () => ({ ...LAKE, viewer: managerViewer });
    feedResponse = () =>
      Promise.reject(Object.assign(new Error('boom'), { isAxiosError: true, response: { status: 500 } }));
    renderPage();

    expect(await screen.findByTestId('lake-page-tab-knows')).toHaveAttribute('aria-selected', 'true');
  });

  it('keeps What is new after the feed refetches empty', async () => {
    lakeResponse = () => ({ ...LAKE, viewer: managerViewer });
    feedResponse = feedWith([FEED_FILE]);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <CssVarsProvider theme={appTheme}>
          <LakePage lakeId="lake1" onTabChange={vi.fn()} />
        </CssVarsProvider>
      </QueryClientProvider>
    );
    expect(await screen.findByTestId('lake-page-tab-new')).toHaveAttribute('aria-selected', 'true');

    feedResponse = feedWith([]);
    await act(async () => {
      await client.invalidateQueries();
    });

    expect(await screen.findByTestId('lake-feed-empty')).toBeInTheDocument();
    expect(screen.getByTestId('lake-page-tab-new')).toHaveAttribute('aria-selected', 'true');
  });

  it('opens a built-in lake on What the lake knows with no feed tab and no feed read', async () => {
    lakeResponse = () => ({ ...LAKE, viewer: readerViewer });
    renderPage(undefined, 'builtin1');

    expect(await screen.findByTestId('lake-page-tab-knows')).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByTestId('lake-page-tab-new')).toBeNull();
    expect(calledUrls().filter(u => u.endsWith('/feed'))).toEqual([]);
  });

  it('lands a manager with nothing pending on What the lake knows', async () => {
    lakeResponse = () => ({ ...LAKE, viewer: managerViewer });
    renderPage();

    expect(await screen.findByTestId('lake-page-tab-knows')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('lake-page-tab-decisions')).toBeInTheDocument();
    expect(screen.getByTestId('lake-page-viewer')).toHaveAttribute('data-can-manage', 'true');
    expect(screen.getByTestId('lake-page-viewer')).toHaveAttribute('data-show-header', 'false');
  });

  it('keeps the decisions tab after the last pending proposal is decided and the lake refetches', async () => {
    let pending = 1;
    lakeResponse = () => ({ ...LAKE, viewer: { ...managerViewer, pendingProposalCount: pending } });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <CssVarsProvider theme={appTheme}>
          <LakePage lakeId="lake1" onTabChange={vi.fn()} />
        </CssVarsProvider>
      </QueryClientProvider>
    );
    expect(await screen.findByTestId('lake-page-tab-decisions')).toHaveAttribute('aria-selected', 'true');

    pending = 0;
    await act(async () => {
      await client.invalidateQueries();
    });

    await waitFor(() =>
      expect(h.get.mock.calls.filter(c => c[0] === '/api/data-lakes/lake1').length).toBeGreaterThan(1)
    );
    expect(screen.getByTestId('lake-page-tab-decisions')).toHaveAttribute('aria-selected', 'true');
  });

  it('lands on What is new when the first feed page is empty with more and the next page has an item', async () => {
    lakeResponse = () => ({ ...LAKE, viewer: readerViewer });
    feedResponse = feedPages([
      { items: [], hasMore: true },
      { items: [FEED_FILE], hasMore: false },
    ]);
    renderPage();

    expect(await screen.findByTestId('lake-page-tab-new')).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByTestId('lake-feed-file-f1')).toBeInTheDocument();
    expect(screen.queryByTestId('lake-feed-empty')).toBeNull();
    expect(calledUrls().filter(u => u.endsWith('/feed'))).toHaveLength(2);
  });

  it('shows no empty copy while it walks past an empty page, then renders the later item', async () => {
    lakeResponse = () => ({ ...LAKE, viewer: readerViewer });
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const pages = feedPages([
      { items: [], hasMore: true },
      { items: [FEED_FILE], hasMore: false },
    ]);
    feedResponse = config => (config?.params?.before ? gate.then(() => pages(config)) : pages(config));
    renderPage('new');

    expect(await screen.findByTestId('lake-feed-loading')).toBeInTheDocument();
    await waitFor(() => expect(calledUrls().filter(u => u.endsWith('/feed'))).toHaveLength(2));
    expect(screen.queryByTestId('lake-feed-empty')).toBeNull();
    expect(screen.queryByTestId('lake-feed-nothing-recent')).toBeNull();

    release();
    expect(await screen.findByTestId('lake-feed-file-f1')).toBeInTheDocument();
  });

  it('stops after five automatic fetches and offers Load more when the feed is still empty with more', async () => {
    lakeResponse = () => ({ ...LAKE, viewer: readerViewer });
    feedResponse = feedPages(Array.from({ length: 10 }, () => ({ items: [], hasMore: true })));
    renderPage('new');

    expect(await screen.findByTestId('lake-feed-nothing-recent')).toHaveTextContent('Nothing recent');
    expect(screen.getByTestId('lake-feed-load-more-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('lake-feed-empty')).toBeNull();
    // First page plus five automatic fetches.
    expect(calledUrls().filter(u => u.endsWith('/feed'))).toHaveLength(6);
  });

  it('makes no feed request when the tab is named in the URL', async () => {
    lakeResponse = () => ({ ...LAKE, viewer: readerViewer });
    renderPage('knows');

    expect(await screen.findByTestId('lake-page-tab-knows')).toHaveAttribute('aria-selected', 'true');
    expect(calledUrls().filter(u => u.endsWith('/feed'))).toEqual([]);
  });

  it('makes no feed request for a manager with pending decisions and lands on decisions', async () => {
    renderPage();

    expect(await screen.findByTestId('lake-page-tab-decisions')).toHaveAttribute('aria-selected', 'true');
    expect(calledUrls().filter(u => u.endsWith('/feed'))).toEqual([]);
  });

  it('selects the tab named in ?tab=', async () => {
    renderPage('knows');
    expect(await screen.findByTestId('lake-page-tab-knows')).toHaveAttribute('aria-selected', 'true');
  });

  it('shows a reader What the lake knows, Follow and Start chat, with no decisions tab, no Settings and no manage reads', async () => {
    lakeResponse = () => ({ ...LAKE, viewer: { ...readerViewer, accessReason: 'public', isFollowed: false } });
    renderPage('decisions');

    expect(await screen.findByTestId('lake-page-tab-knows')).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByTestId('lake-page-tab-decisions')).toBeNull();
    expect(screen.queryByTestId('lake-page-settings-btn')).toBeNull();
    expect(screen.getByTestId('lake-follow-btn-lake1')).toBeInTheDocument();
    expect(screen.getByTestId('lake-page-startchat-btn')).toBeInTheDocument();
    expect(screen.getByTestId('lake-page-viewer')).toHaveAttribute('data-can-manage', 'false');

    await waitFor(() => expect(calledUrls()).toContain('/api/data-lakes/lake1'));
    expect(calledUrls().filter(u => /proposals|research/.test(u))).toEqual([]);
    expect(calledUrls()).not.toContain('/api/data-lakes');
  });

  it('refreshes the header after Follow without a reload', async () => {
    let followed = false;
    lakeResponse = () => ({
      ...LAKE,
      viewer: { ...readerViewer, accessReason: followed ? 'followed' : 'public', isFollowed: followed },
    });
    h.post.mockImplementation(async () => {
      followed = true;
      return { data: {} };
    });
    renderPage();

    await userEvent.setup({ delay: null }).click(await screen.findByTestId('lake-follow-btn-lake1'));

    expect(h.post).toHaveBeenCalledWith('/api/data-lakes/lake1/follow');
    expect(await screen.findByTestId('lake-following-btn-lake1')).toBeInTheDocument();
  });

  it('shows not-found for a lake the caller cannot read', async () => {
    renderPage(undefined, 'missing');
    expect(await screen.findByTestId('notfound-page')).toBeInTheDocument();
  });

  it('shows not-found and reads no lake while EnableDataLakes is off', async () => {
    h.flags = { EnableDataLakes: false };
    renderPage();
    expect(await screen.findByTestId('notfound-page')).toBeInTheDocument();
    expect(h.get).not.toHaveBeenCalled();
  });

  it('does not send a skipped decline early when the tab changes', async () => {
    const { setTab, onTabChange } = renderPage();
    const user = userEvent.setup({ delay: null });
    await user.click(await screen.findByTestId('datalake-proposal-decline-btn'));

    await user.click(screen.getByTestId('lake-page-tab-knows'));
    expect(onTabChange).toHaveBeenCalledWith('knows');
    setTab('knows');
    await act(async () => {});

    expect(screen.getByTestId('lake-page-tab-knows')).toHaveAttribute('aria-selected', 'true');
    expect(h.post).not.toHaveBeenCalled();
  });

  it('opens the sheet on the tab named in ?settings= and clears the param on close', async () => {
    const { onSettingsClose } = renderPage('knows', 'lake1', 'research');
    const user = userEvent.setup({ delay: null });

    const sheet = await screen.findByTestId('lake-page-settings-sheet');
    expect(sheet).toHaveAttribute('data-initial-tab', 'research');

    await user.click(screen.getByTestId('lake-page-settings-sheet-close-btn'));
    expect(onSettingsClose).toHaveBeenCalledTimes(1);
  });

  it('hands a reader no lake for the sheet even when ?settings= is set', async () => {
    lakeResponse = () => ({ ...LAKE, viewer: readerViewer });
    renderPage('knows', 'lake1', 'research');

    expect(await screen.findByTestId('lake-page-settings-sheet-closed')).toBeInTheDocument();
    await screen.findByTestId('lake-page-title');
    expect(screen.queryByTestId('lake-page-settings-sheet')).toBeNull();
  });

  it('opens the sheet on Settings from the page button when no deep link is set', async () => {
    renderPage('knows');
    const user = userEvent.setup({ delay: null });

    await user.click(await screen.findByTestId('lake-page-settings-btn'));

    expect(screen.getByTestId('lake-page-settings-sheet')).toHaveAttribute('data-initial-tab', 'settings');
  });

  it('opens the settings sheet, and its Review proposals closes it and moves to Needs a decision', async () => {
    const { onTabChange } = renderPage('knows');
    const user = userEvent.setup({ delay: null });
    expect(screen.queryByTestId('lake-page-settings-sheet')).toBeNull();

    await user.click(await screen.findByTestId('lake-page-settings-btn'));
    await user.click(screen.getByTestId('lake-page-settings-sheet-review-btn'));

    expect(screen.queryByTestId('lake-page-settings-sheet')).toBeNull();
    expect(onTabChange).toHaveBeenCalledWith('decisions');
  });

  it('hides the inactive fill panels with display none and keeps the selected one flex', async () => {
    // jsdom lets the UA [hidden] rule beat an author display, so computed style cannot show the bug;
    // read the generated rule instead.
    const hiddenRuleDisplays = (el: HTMLElement) => {
      const classes = [...el.classList].filter(c => c.startsWith('css-'));
      return [...document.styleSheets]
        .flatMap(sheet => [...sheet.cssRules])
        .filter(rule => rule instanceof CSSStyleRule && classes.some(c => rule.selectorText === `.${c}[hidden]`))
        .map(rule => (rule as CSSStyleRule).style.display);
    };
    const { setTab } = renderPage('knows');
    await screen.findByTestId('lake-page-tab-knows');
    const panelNew = screen.getByTestId('lake-page-panel-new');
    const panelKnows = screen.getByTestId('lake-page-panel-knows');

    expect(panelNew).toHaveAttribute('hidden');
    expect(hiddenRuleDisplays(panelNew)).toEqual(['none']);
    expect(panelKnows).not.toHaveAttribute('hidden');
    expect(getComputedStyle(panelKnows).display).toBe('flex');

    setTab('new');
    await act(async () => {});

    expect(panelKnows).toHaveAttribute('hidden');
    expect(hiddenRuleDisplays(panelKnows)).toEqual(['none']);
    expect(panelNew).not.toHaveAttribute('hidden');
    expect(getComputedStyle(panelNew).display).toBe('flex');
  });

  describe('research running banner', () => {
    const queuedRun = { id: 'run-1', dataLakeId: 'lake1', status: 'queued', createdAt: new Date().toISOString() };
    const doneRun = { ...queuedRun, status: 'completed' };

    it('shows for a manager on What is new while the newest run is queued', async () => {
      lakeResponse = () => ({ ...LAKE, viewer: managerViewer });
      runsResponse = () => [queuedRun];
      renderPage('new');

      expect(await screen.findByTestId('lake-research-running-banner')).toHaveTextContent(
        'Research is running. New items show up here when it finishes, usually within a few minutes.'
      );
    });

    it('reads the runs on every tab for a manager, but the configs only on Needs a decision', async () => {
      lakeResponse = () => ({ ...LAKE, viewer: managerViewer });
      runsResponse = () => [queuedRun];
      renderPage('knows');

      expect(await screen.findByTestId('lake-research-running-banner')).toBeInTheDocument();
      expect(calledUrls()).toContain('/api/data-lakes/lake1/research/runs');
      expect(calledUrls()).not.toContain('/api/data-lakes/lake1/research/configs');
    });

    it('stays hidden once the newest run has finished', async () => {
      lakeResponse = () => ({ ...LAKE, viewer: managerViewer });
      runsResponse = () => [doneRun];
      renderPage('new');

      await waitFor(() => expect(calledUrls()).toContain('/api/data-lakes/lake1/research/runs'));
      await screen.findByTestId('lake-page-tab-new');
      expect(screen.queryByTestId('lake-research-running-banner')).toBeNull();
    });

    it('is not shown to a reader, who also never reads the runs', async () => {
      lakeResponse = () => ({ ...LAKE, viewer: readerViewer });
      runsResponse = () => [queuedRun];
      renderPage('new');

      await screen.findByTestId('lake-page-tab-new');
      expect(screen.queryByTestId('lake-research-running-banner')).toBeNull();
      expect(calledUrls().filter(u => u.includes('/research/'))).toEqual([]);
    });
  });
});

describe('LakePage digest menu', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.flags = { EnableDataLakes: true, EnableLakeDigest: true };
    h.get.mockImplementation(routeGet);
    lakeResponse = () => ({ ...LAKE, viewer: readerViewer });
    feedResponse = feedWith([]);
    runsResponse = () => [];
    digestRows = [];
  });

  const openMenu = async () => {
    const user = userEvent.setup({ delay: null });
    await user.click(await screen.findByTestId('lake-page-more-menu'));
    return { user, toggle: await screen.findByTestId('lake-page-digest-toggle') };
  };

  it('hides the menu and reads no subscriptions while EnableLakeDigest is off', async () => {
    h.flags = { EnableDataLakes: true };
    renderPage();
    await screen.findByTestId('lake-page-title');
    expect(screen.queryByTestId('lake-page-more-menu')).toBeNull();
    expect(calledUrls()).not.toContain('/api/lake-digest/subscriptions');
  });

  it('opens the cadence dialog with Daily preselected and subscribes with the choice', async () => {
    h.post.mockResolvedValue({ data: {} });
    renderPage();
    const { user, toggle } = await openMenu();
    expect(toggle).toHaveTextContent('Email me a digest');

    await user.click(toggle);
    const modal = await screen.findByTestId('lake-page-digest-confirm');
    expect(modal).toHaveTextContent('Turn on the digest email for Harbour notes?');
    expect(screen.getByTestId('lake-page-digest-cadence-daily')).toBeChecked();
    expect(screen.getByTestId('lake-page-digest-cadence-weekly')).not.toBeChecked();
    expect(h.post).not.toHaveBeenCalled();

    await user.click(screen.getByTestId('lake-page-digest-cadence-weekly'));
    await user.click(screen.getByTestId('lake-page-digest-confirm-on-btn'));
    await waitFor(() =>
      expect(h.post).toHaveBeenCalledWith('/api/lake-digest/subscriptions', { dataLakeId: 'lake1', cadence: 'weekly' })
    );
  });

  it('subscribes daily when the preselected choice is kept', async () => {
    h.post.mockResolvedValue({ data: {} });
    renderPage();
    const { user, toggle } = await openMenu();
    await user.click(toggle);
    await user.click(await screen.findByTestId('lake-page-digest-confirm-on-btn'));
    await waitFor(() =>
      expect(h.post).toHaveBeenCalledWith('/api/lake-digest/subscriptions', { dataLakeId: 'lake1', cadence: 'daily' })
    );
  });

  it('shows the current cadence, switches it, and turns the digest off', async () => {
    digestRows = [
      { dataLakeId: 'lake1', name: 'Harbour notes', subscribedAt: '2026-12-01T00:00:00.000Z', cadence: 'weekly' },
    ];
    h.post.mockResolvedValue({ data: {} });
    h.del.mockResolvedValue({ data: {} });
    renderPage();
    const user = userEvent.setup({ delay: null });
    await user.click(await screen.findByTestId('lake-page-more-menu'));
    await waitFor(() => expect(screen.getByTestId('lake-page-digest-current')).toHaveTextContent('weekly'));
    expect(screen.getByTestId('lake-page-digest-switch')).toHaveTextContent('Switch to daily');

    await user.click(screen.getByTestId('lake-page-digest-switch'));
    expect(h.post).toHaveBeenCalledWith('/api/lake-digest/subscriptions', { dataLakeId: 'lake1', cadence: 'daily' });

    await user.click(await screen.findByTestId('lake-page-more-menu'));
    await user.click(await screen.findByTestId('lake-page-digest-toggle'));
    expect(h.del).toHaveBeenCalledWith('/api/lake-digest/subscriptions/lake1');
  });
});

describe('LakePage digest deep link', () => {
  afterEach(() => resetDiscoverySkipForTests());

  beforeEach(() => {
    vi.clearAllMocks();
    h.flags = { EnableDataLakes: true, EnableLakeDigest: true };
    h.get.mockImplementation(routeGet);
    lakeResponse = () => ({ ...LAKE, viewer: readerViewer });
    feedResponse = feedWith([]);
    runsResponse = () => [];
    digestRows = [];
    h.post.mockResolvedValue({ data: {} });
  });

  it('skips the discovery promo only when entered with digest=on', async () => {
    renderPage('knows', 'lake1');
    await screen.findByTestId('lake-page-tablist');
    expect(isDiscoverySkippedThisLoad()).toBe(false);
    renderPage('knows', 'lake1', undefined, 'on');
    await screen.findByTestId('lake-page-digest-confirm');
    expect(isDiscoverySkippedThisLoad()).toBe(true);
  });

  it('asks before subscribing, and Turn on subscribes once and clears the param', async () => {
    const { onDigestHandled } = renderPage('knows', 'lake1', undefined, 'on');
    const modal = await screen.findByTestId('lake-page-digest-confirm');
    expect(modal).toHaveTextContent('Turn on the digest email for Harbour notes?');
    expect(h.post).not.toHaveBeenCalled();
    expect(onDigestHandled).not.toHaveBeenCalled();

    await userEvent.setup({ delay: null }).click(screen.getByTestId('lake-page-digest-confirm-on-btn'));
    await waitFor(() => expect(h.post).toHaveBeenCalledTimes(1));
    expect(h.post).toHaveBeenCalledWith('/api/lake-digest/subscriptions', { dataLakeId: 'lake1', cadence: 'daily' });
    expect(onDigestHandled).toHaveBeenCalledTimes(1);
  });

  it('Not now never subscribes and clears the param', async () => {
    const { onDigestHandled } = renderPage('knows', 'lake1', undefined, 'on');
    await screen.findByTestId('lake-page-digest-confirm');
    await userEvent.setup({ delay: null }).click(screen.getByTestId('lake-page-digest-confirm-cancel-btn'));
    expect(h.post).not.toHaveBeenCalled();
    expect(onDigestHandled).toHaveBeenCalledTimes(1);
  });

  it('an already subscribed user sees no modal and the param is cleared', async () => {
    digestRows = [
      { dataLakeId: 'lake1', name: 'Harbour notes', subscribedAt: '2026-12-01T00:00:00.000Z', cadence: 'daily' },
    ];
    const { onDigestHandled } = renderPage('knows', 'lake1', undefined, 'on');
    await waitFor(() => expect(onDigestHandled).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('lake-page-digest-confirm')).toBeNull();
    expect(h.post).not.toHaveBeenCalled();
  });

  it('with the flag off there is no modal, no subscription read, and the param is cleared', async () => {
    h.flags = { EnableDataLakes: true };
    const { onDigestHandled } = renderPage('knows', 'lake1', undefined, 'on');
    await waitFor(() => expect(onDigestHandled).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('lake-page-digest-confirm')).toBeNull();
    expect(calledUrls()).not.toContain('/api/lake-digest/subscriptions');
    expect(h.post).not.toHaveBeenCalled();
  });

  it('impersonation starting while the subscription read is in flight clears the param and never asks', async () => {
    // The lake and subscription reads are both disabled while impersonating, so the session can only flip mid-flight.
    let release: (value: unknown) => void = () => {};
    const pending = new Promise(resolve => {
      release = resolve;
    });
    h.get.mockImplementation((url: string, config?: { params?: { before?: string } }) =>
      url === '/api/lake-digest/subscriptions' ? pending : routeGet(url, config)
    );
    const { onDigestHandled } = renderPage('knows', 'lake1', undefined, 'on');
    await waitFor(() => expect(calledUrls()).toContain('/api/lake-digest/subscriptions'));
    try {
      act(() => useAccessToken.setState({ impersonating: true }));
      await waitFor(() => expect(onDigestHandled).toHaveBeenCalledTimes(1));
      await act(async () => release({ data: { data: [] } }));
      expect(screen.queryByTestId('lake-page-digest-confirm')).toBeNull();
      expect(h.post).not.toHaveBeenCalled();
    } finally {
      useAccessToken.setState({ impersonating: false });
    }
  });

  it('on a built-in lake there is no modal, no subscribe, and the param is cleared', async () => {
    const { onDigestHandled } = renderPage(undefined, 'builtin1', undefined, 'on');
    await waitFor(() => expect(onDigestHandled).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('lake-page-digest-confirm')).toBeNull();
    expect(h.post).not.toHaveBeenCalled();
  });
});
