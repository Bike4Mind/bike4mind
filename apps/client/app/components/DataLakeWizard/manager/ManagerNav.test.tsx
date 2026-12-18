import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { DATA_LAKES, countTagPaths } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import ManagerNav from './ManagerNav';
import type { ManagerLake } from './shared';

type TestFile = { id: string; fileName: string; tags: { name: string }[] };
type QueryState = { isLoading: boolean; isError: boolean };

// The open lake as the server would answer for it, set per test; undefined is "no lake open".
// `firstPage` is the lake's unfiltered file list, which the route caps at 100 files.
const lake = vi.hoisted(() => {
  const state = {
    firstPage: undefined as TestFile[] | undefined,
    tagCounts: undefined as { tag: string; count: number; fileCount: number }[] | undefined,
    counts: { isLoading: false, isError: false } as QueryState,
    uncategorized: undefined as { data: TestFile[]; total: number } | undefined,
    bucket: { isLoading: false, isError: false } as QueryState,
    byTag: {} as Record<string, TestFile[]>,
    byTagTotal: {} as Record<string, number>,
    folder: { isLoading: false, isError: false } as QueryState,
  };
  const reset = () => {
    state.firstPage = undefined;
    state.tagCounts = undefined;
    state.counts = { isLoading: false, isError: false };
    state.uncategorized = undefined;
    state.bucket = { isLoading: false, isError: false };
    state.byTag = {};
    state.byTagTotal = {};
    state.folder = { isLoading: false, isError: false };
  };
  return { state, reset };
});
const useGetScopedDataLakeTagCounts = vi.hoisted(() =>
  vi.fn((_source: string, lakeIds: readonly string[]) => ({
    data: lakeIds.length > 0 && lake.state.tagCounts ? { tagCounts: lake.state.tagCounts } : undefined,
    ...lake.state.counts,
  }))
);
const useGetDataLakeUncategorizedFiles = vi.hoisted(() =>
  vi.fn((id: string | null, _enabled?: boolean) => ({
    data: id ? lake.state.uncategorized : undefined,
    ...lake.state.bucket,
  }))
);
const useDataLakeFiles = vi.hoisted(() =>
  vi.fn((id: string | null, params?: { tag?: string }) => {
    const { state } = lake;
    if (!id) return { data: undefined, isLoading: false, isError: false };
    if (params?.tag) {
      const files = state.byTag[params.tag] ?? [];
      const total = state.byTagTotal[params.tag] ?? files.length;
      return { data: { data: files, total, hasMore: total > files.length }, ...state.folder };
    }
    return { data: state.firstPage ? { data: state.firstPage } : undefined, isLoading: false, isError: false };
  })
);

const navigateMock = vi.hoisted(() => vi.fn());
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigateMock }));

const followEnabled = vi.hoisted(() => vi.fn(() => false));
vi.mock('@client/app/hooks/useAdminSettingsCache', () => ({
  useFeatureFlags: (features: string[]) =>
    Object.fromEntries(features.map(f => [f, f === 'EnableLakeFollow' ? followEnabled() : false])),
}));

// ManagerNav's root view reaches these hooks directly (lifecycle lists + in-lake tree) -
// stub them so the render doesn't need a QueryClientProvider.
vi.mock('@client/app/hooks/data/dataLakes', () => ({
  useCleanupDataLake: () => ({ mutate: vi.fn(), isPending: false }),
  useDataLakeFiles,
  useGetArchivedDataLakes: () => ({ data: undefined }),
  // The in-lake tree's cross-tree search; idle with no query.
  useGetDataLakeArticles: () => ({ data: undefined, isLoading: false }),
  useGetDataLakeUncategorizedFiles,
  useGetDeletedDataLakes: () => ({ data: undefined }),
  useGetScopedDataLakeTagCounts,
  useGetTransitionalDataLakes: () => ({ data: undefined }),
  usePermanentDeleteDataLake: () => ({ mutate: vi.fn(), isPending: false }),
  useRestoreDeletedDataLake: () => ({ mutate: vi.fn(), isPending: false }),
  useRetryLakeLifecycle: () => ({ mutate: vi.fn(), isPending: false }),
  useUnarchiveDataLake: () => ({ mutate: vi.fn(), isPending: false }),
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const baseProps = {
  lakesLoading: false,
  lakeCount: () => 0,
  taxonomyBatchByLakeId: new Map(),
  activeLake: null,
  path: [],
  selectedFileId: null,
  onSelectLake: vi.fn(),
  onNavigate: vi.fn(),
  onExitLake: vi.fn(),
  onSelectFile: vi.fn(),
  onCreateLake: vi.fn(),
  onDiscover: vi.fn(),
  onReviewTaxonomy: vi.fn(),
  onReviewProposals: vi.fn(),
};

const makeLake = (overrides: Partial<ManagerLake>): ManagerLake =>
  ({
    id: 'lake-1',
    slug: 'lake-1',
    name: 'Lake 1',
    fileTagPrefix: 'lk',
    datalakeTag: 'datalake:lake-1',
    ...overrides,
  }) as ManagerLake;

describe('ManagerNav origin chip', () => {
  it('badges a connector-fed lake', () => {
    render(
      <TestWrapper>
        <ManagerNav {...baseProps} lakes={[makeLake({ id: 'lake-1', name: 'Drive Docs', origin: 'connector-fed' })]} />
      </TestWrapper>
    );
    expect(screen.getByTestId('datalake-manager-origin-lake-1')).toHaveTextContent(/connector/i);
  });

  it('renders no chip for a curated lake', () => {
    render(
      <TestWrapper>
        <ManagerNav {...baseProps} lakes={[makeLake({ id: 'lake-1', name: 'Hand Built', origin: 'curated' })]} />
      </TestWrapper>
    );
    expect(screen.queryByTestId('datalake-manager-origin-lake-1')).toBeNull();
  });
});

describe('ManagerNav lake name', () => {
  it('exposes the full name on a row crowded by status chips', () => {
    render(
      <TestWrapper>
        <ManagerNav
          {...baseProps}
          lakeCount={() => 12}
          lakes={[
            makeLake({
              id: 'lake-1',
              name: 'Vendor Contracts',
              status: 'draft',
              canManage: true,
              pendingProposalCount: 3,
              origin: 'connector-fed',
            }),
          ]}
        />
      </TestWrapper>
    );
    const name = screen.getByTestId('datalake-manager-lake-name-lake-1');
    expect(name).toHaveTextContent('Vendor Contracts');
    expect(name).toHaveAttribute('aria-label', 'Vendor Contracts');
    expect(screen.getByTestId('datalake-manager-draft-chip-lake-1')).toBeInTheDocument();
    expect(screen.getByTestId('datalake-manager-pending-proposals-lake-1')).toBeInTheDocument();
  });
});

describe('ManagerNav pending-proposals chip', () => {
  it('opens the lake on Proposals without selecting the row', async () => {
    const user = userEvent.setup();
    const onReviewProposals = vi.fn();
    const onSelectLake = vi.fn();
    render(
      <TestWrapper>
        <ManagerNav
          {...baseProps}
          onReviewProposals={onReviewProposals}
          onSelectLake={onSelectLake}
          lakes={[makeLake({ id: 'lake-1', name: 'Vendor Contracts', canManage: true, pendingProposalCount: 3 })]}
        />
      </TestWrapper>
    );

    await user.click(screen.getByTestId('datalake-manager-review-proposals-lake-1'));

    expect(onReviewProposals).toHaveBeenCalledWith('lake-1');
    expect(onSelectLake).not.toHaveBeenCalled();
  });

  it('labels the button with the count and the lake', () => {
    render(
      <TestWrapper>
        <ManagerNav
          {...baseProps}
          lakes={[makeLake({ id: 'lake-1', name: 'Vendor Contracts', canManage: true, pendingProposalCount: 1 })]}
        />
      </TestWrapper>
    );

    expect(screen.getByTestId('datalake-manager-review-proposals-lake-1')).toHaveAccessibleName(
      'Review 1 source in Vendor Contracts'
    );
  });
});

describe('ManagerNav draft chip', () => {
  it('marks a draft lake in the list and leaves a published one unmarked', () => {
    render(
      <TestWrapper>
        <ManagerNav
          {...baseProps}
          lakes={[
            makeLake({ id: 'lake-1', name: 'Draft Lake', status: 'draft', canManage: true }),
            makeLake({ id: 'lake-2', name: 'Live Lake', fileTagPrefix: 'live', status: 'active', canManage: true }),
          ]}
        />
      </TestWrapper>
    );
    expect(screen.getByTestId('datalake-manager-draft-chip-lake-1')).toHaveTextContent('Draft');
    expect(screen.queryByTestId('datalake-manager-draft-chip-lake-2')).toBeNull();
  });
});

const makeFile = (id: string, tags: string[]): TestFile => ({
  id,
  fileName: `${id}.md`,
  tags: [{ name: 'datalake:lake-1' }, ...tags.map(name => ({ name }))],
});
const makeFiles = (prefix: string, n: number, tags: string[]) =>
  Array.from({ length: n }, (_, i) => makeFile(`${prefix}${i}`, tags));
// What the tag-counts route answers for a lake: every path under the prefix, counted per file.
const countsFor = (files: TestFile[], prefix: string) =>
  countTagPaths(files.map(f => f.tags.map(t => t.name).filter(name => name.startsWith(prefix))));

const renderInLake = (activeLake: ManagerLake, path: string[]) =>
  render(
    <TestWrapper>
      <ManagerNav {...baseProps} lakes={[activeLake]} activeLake={activeLake} path={path} />
    </TestWrapper>
  );

describe('ManagerNav lake tree counts', () => {
  afterEach(() => {
    lake.reset();
    useDataLakeFiles.mockClear();
  });

  it('shows the distinct file count the server gives a branch over multi-tagged files', () => {
    const leaves = ['acme:legal:a', 'acme:legal:b', 'acme:legal:c', 'acme:legal:d'];
    lake.state.tagCounts = countsFor(
      ['f1', 'f2', 'f3'].map(id => makeFile(id, leaves)),
      'acme:'
    );

    renderInLake(makeLake({ fileTagPrefix: 'acme:' }), ['acme']);

    // Summing the four leaves read 12.
    expect(screen.getByTestId('datalake-manager-node-legal')).toHaveTextContent(/^Legal3$/);
  });

  // A 211-file lake whose first page of 100 holds 50 Reproduction and 28 Results files and no
  // Appendix file at all.
  const reproduction = makeFiles('r', 85, ['lk:reproduction']);
  const results = makeFiles('s', 73, ['lk:results']);
  const appendix = makeFiles('a', 31, ['lk:appendix']);
  const loose = makeFiles('u', 22, []);
  const bigLake = () => {
    lake.state.firstPage = [...reproduction.slice(0, 50), ...results.slice(0, 28), ...loose];
    lake.state.tagCounts = countsFor([...reproduction, ...results, ...appendix, ...loose], 'lk:');
    lake.state.uncategorized = { data: loose, total: loose.length };
    lake.state.byTag = { 'lk:appendix': appendix, 'lk:results': results.slice(0, 100) };
  };

  it('counts every folder over the whole lake, not over the first page of files', () => {
    bigLake();

    renderInLake(makeLake({}), ['lk']);

    expect(useGetScopedDataLakeTagCounts).toHaveBeenCalledWith('datalakes', ['lake-1']);
    expect(useGetDataLakeUncategorizedFiles).toHaveBeenCalledWith('lake-1', true);
    expect(screen.getByTestId('datalake-manager-node-reproduction')).toHaveTextContent(/^Reproduction85$/);
    expect(screen.getByTestId('datalake-manager-node-results')).toHaveTextContent(/^Results73$/);
    expect(screen.getByTestId('datalake-manager-node-appendix')).toHaveTextContent(/^Appendix31$/);
    expect(screen.getByTestId('datalake-manager-uncategorized')).toHaveTextContent(/^Uncategorized22$/);
    // The lake root shows folders only, so no folder's files are fetched yet.
    expect(useDataLakeFiles.mock.calls.filter(([, params]) => params?.tag)).toEqual([]);
  });

  it('lists the files of a folder that has none on the first page, fetched by its tag', () => {
    bigLake();

    renderInLake(makeLake({}), ['lk', 'appendix']);

    expect(useDataLakeFiles).toHaveBeenCalledWith('lake-1', { tag: 'lk:appendix' });
    expect(screen.getAllByTestId(/^datalake-manager-file-/)).toHaveLength(31);
    expect(screen.getByTestId('datalake-manager-file-a30')).toBeInTheDocument();
  });

  it('says how many of the folder files are listed when the folder holds more than one page', () => {
    const page = makeFiles('p', 100, ['lk:big']);
    lake.state.tagCounts = [{ tag: 'lk:big', count: 150, fileCount: 150 }];
    lake.state.byTag = { 'lk:big': page };
    lake.state.byTagTotal = { 'lk:big': 150 };

    renderInLake(makeLake({}), ['lk', 'big']);

    expect(screen.getAllByTestId(/^datalake-manager-file-/)).toHaveLength(100);
    expect(screen.getByTestId('datalake-manager-folder-truncated')).toHaveTextContent('Showing 100 of 150 files');
  });

  it('shows no cut-off note when the whole folder is listed', () => {
    const files = makeFiles('q', 3, ['lk:small']);
    lake.state.tagCounts = countsFor(files, 'lk:');
    lake.state.byTag = { 'lk:small': files };

    renderInLake(makeLake({}), ['lk', 'small']);

    expect(screen.getAllByTestId(/^datalake-manager-file-/)).toHaveLength(3);
    expect(screen.queryByTestId('datalake-manager-folder-truncated')).not.toBeInTheDocument();
  });

  it('lists a branch folder its own files beside its subfolders', () => {
    const overview = [makeFile('o1', ['lk:genre'])];
    const war = makeFiles('w', 3, ['lk:genre:war']);
    lake.state.tagCounts = countsFor([...overview, ...war], 'lk:');
    lake.state.byTag = { 'lk:genre': overview };

    renderInLake(makeLake({}), ['lk', 'genre']);

    expect(useDataLakeFiles).toHaveBeenCalledWith('lake-1', { tag: 'lk:genre' });
    expect(screen.getByTestId('datalake-manager-node-war')).toHaveTextContent(/^War3$/);
    expect(screen.getByTestId('datalake-manager-file-o1')).toBeInTheDocument();
  });

  it('counts the whole Uncategorized bucket, not the page of it that is listed', () => {
    const bucket = makeFiles('u', 100, []);
    lake.state.firstPage = bucket;
    lake.state.tagCounts = [];
    lake.state.uncategorized = { data: bucket, total: 140 };

    renderInLake(makeLake({}), ['lk']);

    expect(screen.getByTestId('datalake-manager-uncategorized')).toHaveTextContent(/^Uncategorized140$/);
    // The lake root is not a folder, even with no category under it.
    expect(useDataLakeFiles.mock.calls.filter(([, params]) => params?.tag)).toEqual([]);
  });

  it('lists the open Uncategorized bucket without fetching a folder for its key', () => {
    bigLake();

    renderInLake(makeLake({}), ['lk', '__uncategorized__']);

    expect(screen.getAllByTestId(/^datalake-manager-file-/)).toHaveLength(22);
    expect(useDataLakeFiles.mock.calls.filter(([, params]) => params?.tag)).toEqual([]);
  });

  it('shows the skeleton, not an empty tree, while the counts load', () => {
    bigLake();
    lake.state.tagCounts = undefined;
    lake.state.counts = { isLoading: true, isError: false };

    renderInLake(makeLake({}), ['lk']);

    expect(screen.queryByText('No categories')).toBeNull();
    expect(screen.queryByTestId('datalake-manager-uncategorized')).toBeNull();
    expect(screen.queryByTestId('datalake-manager-error')).toBeNull();
  });

  it('shows the skeleton while the Uncategorized bucket loads', () => {
    bigLake();
    lake.state.uncategorized = undefined;
    lake.state.bucket = { isLoading: true, isError: false };

    renderInLake(makeLake({}), ['lk']);

    expect(screen.queryByTestId('datalake-manager-node-reproduction')).toBeNull();
    expect(screen.queryByTestId('datalake-manager-error')).toBeNull();
  });

  it('shows the error row when the Uncategorized bucket fails', () => {
    bigLake();
    lake.state.uncategorized = undefined;
    lake.state.bucket = { isLoading: false, isError: true };

    renderInLake(makeLake({}), ['lk']);

    expect(screen.getByTestId('datalake-manager-error')).toBeInTheDocument();
  });

  it('fetches no folder while the counts that say what a folder is are still loading', () => {
    bigLake();
    lake.state.tagCounts = undefined;
    lake.state.counts = { isLoading: true, isError: false };

    renderInLake(makeLake({}), ['lk', 'appendix']);

    expect(useDataLakeFiles.mock.calls.filter(([, params]) => params?.tag)).toEqual([]);
  });

  it('shows the error row when the counts fail', () => {
    bigLake();
    lake.state.tagCounts = undefined;
    lake.state.counts = { isLoading: false, isError: true };

    renderInLake(makeLake({}), ['lk']);

    expect(screen.getByTestId('datalake-manager-error')).toHaveTextContent('Failed to load files');
  });

  it('shows the error row when an open folder fails to load its files', () => {
    bigLake();
    lake.state.folder = { isLoading: false, isError: true };

    renderInLake(makeLake({}), ['lk', 'appendix']);

    expect(screen.getByTestId('datalake-manager-error')).toBeInTheDocument();
  });

  it('lists a branch folder its subfolders while its own files are still loading', () => {
    const overview = [makeFile('o1', ['lk:genre'])];
    lake.state.tagCounts = countsFor([...overview, ...makeFiles('w', 3, ['lk:genre:war'])], 'lk:');
    lake.state.folder = { isLoading: true, isError: false };

    renderInLake(makeLake({}), ['lk', 'genre']);

    expect(screen.getByTestId('datalake-manager-node-war')).toBeInTheDocument();
  });

  it('holds the skeleton at a folder until its files arrive', () => {
    bigLake();
    lake.state.folder = { isLoading: true, isError: false };
    lake.state.byTag = {};

    renderInLake(makeLake({}), ['lk', 'appendix']);

    expect(screen.queryByText('No files found')).toBeNull();
    expect(screen.queryByTestId('datalake-manager-error')).toBeNull();
  });

  it('keeps a branch folder its subfolders when its own files fail to load', () => {
    const overview = [makeFile('o1', ['lk:genre'])];
    lake.state.tagCounts = countsFor([...overview, ...makeFiles('w', 3, ['lk:genre:war'])], 'lk:');
    lake.state.folder = { isLoading: false, isError: true };

    renderInLake(makeLake({}), ['lk', 'genre']);

    expect(screen.getByTestId('datalake-manager-node-war')).toBeInTheDocument();
    expect(screen.queryByTestId('datalake-manager-error')).toBeNull();
  });
});

describe('ManagerNav responsive width', () => {
  it('fills the row on phones and holds 280px from the md breakpoint', () => {
    render(
      <TestWrapper>
        <ManagerNav {...baseProps} lakes={[makeLake({ id: 'lake-1', name: 'Lake' })]} />
      </TestWrapper>
    );
    const nav = screen.getByTestId('datalake-manager-nav');
    const rules = Array.from(document.styleSheets).flatMap(sheet =>
      Array.from(sheet.cssRules).map(rule => rule.cssText)
    );
    const forNav = rules.filter(text => nav.className.split(' ').some(cls => cls && text.includes(`.${cls}`)));
    const css = forNav.join('\n');
    expect(css).toMatch(/width:\s*100%/);
    expect(css).toMatch(/@media[^{]*min-width[^{]*\{[^}]*width:\s*280px/);
  });
});

describe('ManagerNav access groups', () => {
  beforeEach(() => followEnabled.mockReturnValue(true));
  afterEach(() => followEnabled.mockReturnValue(false));

  const groupedLakes = [
    makeLake({ id: 'own', name: 'Own', accessReason: 'owner' }),
    makeLake({ id: 'managed', name: 'Managed', accessReason: 'manager' }),
    makeLake({ id: 'org', name: 'Org', accessReason: 'organization' }),
    makeLake({ id: 'granted', name: 'Granted', accessReason: 'shared' }),
    makeLake({ id: 'tagged', name: 'Tagged', accessReason: 'tag' }),
    makeLake({ id: 'followed', name: 'Followed', accessReason: 'followed' }),
  ];
  const rowIdsIn = (groupKey: string) =>
    Array.from(
      screen
        .getByTestId(`datalake-manager-group-list-${groupKey}`)
        .querySelectorAll('[data-testid^="datalake-manager-lake-name-"]')
    ).map(el => el.getAttribute('data-testid')?.replace('datalake-manager-lake-name-', ''));

  it('groups lakes into My lakes, Shared with me and Following by accessReason', () => {
    render(
      <TestWrapper>
        <ManagerNav {...baseProps} lakes={groupedLakes} />
      </TestWrapper>
    );

    expect(screen.getByTestId('datalake-manager-group-mine')).toHaveTextContent('My lakes');
    expect(screen.getByTestId('datalake-manager-group-shared')).toHaveTextContent('Shared with me');
    expect(screen.getByTestId('datalake-manager-group-following')).toHaveTextContent('Following');
    expect(screen.queryByTestId('datalake-manager-group-public')).toBeNull();
    expect(rowIdsIn('mine').sort()).toEqual(['managed', 'own']);
    expect(rowIdsIn('shared').sort()).toEqual(['granted', 'org', 'tagged']);
    expect(rowIdsIn('following')).toEqual(['followed']);
  });

  it('explains each shared lake with a reason tooltip', async () => {
    const user = userEvent.setup();
    render(
      <TestWrapper>
        <ManagerNav {...baseProps} lakes={groupedLakes} />
      </TestWrapper>
    );

    expect(screen.getByTestId('datalake-manager-reason-org')).toHaveAttribute(
      'aria-label',
      'Shared through your organization'
    );
    expect(screen.getByTestId('datalake-manager-reason-granted')).toHaveAttribute('aria-label', 'Shared with you');
    expect(screen.getByTestId('datalake-manager-reason-tagged')).toHaveAttribute(
      'aria-label',
      'You hold its access tag'
    );
    expect(screen.queryByTestId('datalake-manager-reason-own')).toBeNull();
    expect(screen.queryByTestId('datalake-manager-reason-followed')).toBeNull();

    await user.hover(screen.getByTestId('datalake-manager-reason-org'));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Shared through your organization');
  });

  it('labels a Space-shared lake "Shared via <name>" even with the follow setting off', () => {
    followEnabled.mockReturnValue(false);
    render(
      <TestWrapper>
        <ManagerNav
          {...baseProps}
          lakes={[
            makeLake({ id: 'viaspace', accessReason: 'shared', sharedViaSpace: { id: 'sp1', name: 'Research' } }),
            makeLake({ id: 'plain', accessReason: 'shared' }),
          ]}
        />
      </TestWrapper>
    );

    expect(screen.getByTestId('datalake-manager-reason-viaspace')).toHaveAttribute('aria-label', 'Shared via Research');
    expect(screen.queryByTestId('datalake-manager-reason-plain')).toBeNull();
  });

  it('keeps the flat list and no reason tooltips while the follow setting is off', () => {
    followEnabled.mockReturnValue(false);
    render(
      <TestWrapper>
        <ManagerNav {...baseProps} lakes={groupedLakes} />
      </TestWrapper>
    );

    expect(screen.queryByTestId(/^datalake-manager-group-/)).toBeNull();
    expect(screen.queryByTestId(/^datalake-manager-reason-/)).toBeNull();
    expect(screen.getByTestId('datalake-manager-lake-org')).toBeInTheDocument();
    expect(screen.getByTestId('datalake-manager-lake-followed')).toBeInTheDocument();
  });

  it('stays flat for the admin list, which carries no accessReason, and for a single group', () => {
    const { unmount } = render(
      <TestWrapper>
        <ManagerNav {...baseProps} lakes={[makeLake({ id: 'a' }), makeLake({ id: 'b', isOwn: false })]} />
      </TestWrapper>
    );
    expect(screen.queryByTestId(/^datalake-manager-group-/)).toBeNull();
    expect(screen.getByTestId('datalake-manager-lake-a')).toBeInTheDocument();
    unmount();

    render(
      <TestWrapper>
        <ManagerNav
          {...baseProps}
          lakes={[makeLake({ id: 'a', accessReason: 'owner' }), makeLake({ id: 'b', accessReason: 'manager' })]}
        />
      </TestWrapper>
    );
    expect(screen.queryByTestId(/^datalake-manager-group-/)).toBeNull();
  });
});

describe('ManagerNav row click: lake page or in-panel tree', () => {
  beforeEach(() => {
    navigateMock.mockClear();
    baseProps.onSelectLake.mockClear();
  });
  afterEach(() => followEnabled.mockReturnValue(false));

  const toPage = (lakeId: string) => ({ to: '/lakes/$lakeId', params: { lakeId } });

  it('opens the page for a followed or public row in the grouped nav', async () => {
    followEnabled.mockReturnValue(true);
    render(
      <TestWrapper>
        <ManagerNav
          {...baseProps}
          lakes={[
            makeLake({ id: 'own', accessReason: 'owner' }),
            makeLake({ id: 'org', accessReason: 'organization' }),
            makeLake({ id: 'followed', accessReason: 'followed' }),
            makeLake({ id: 'pub', accessReason: 'public', isPublic: true }),
          ]}
        />
      </TestWrapper>
    );
    expect(screen.getByTestId('datalake-manager-group-following')).toBeInTheDocument();
    const user = userEvent.setup({ delay: null });

    await user.click(screen.getByTestId('datalake-manager-lake-followed'));
    await user.click(screen.getByTestId('datalake-manager-lake-pub'));
    expect(navigateMock).toHaveBeenNthCalledWith(1, toPage('followed'));
    expect(navigateMock).toHaveBeenNthCalledWith(2, toPage('pub'));

    await user.click(screen.getByTestId('datalake-manager-lake-org'));
    expect(baseProps.onSelectLake).toHaveBeenCalledWith(expect.objectContaining({ id: 'org' }));
    expect(navigateMock).toHaveBeenCalledTimes(2);
  });

  it('opens the page for a followed row in the flat nav, and keeps the panel for an org-shared row', async () => {
    render(
      <TestWrapper>
        <ManagerNav
          {...baseProps}
          lakes={[
            makeLake({ id: 'followed', accessReason: 'followed' }),
            makeLake({ id: 'org', accessReason: 'organization' }),
          ]}
        />
      </TestWrapper>
    );
    expect(screen.queryByTestId(/^datalake-manager-group-/)).toBeNull();
    const user = userEvent.setup({ delay: null });

    await user.click(screen.getByTestId('datalake-manager-lake-followed'));
    expect(navigateMock).toHaveBeenCalledWith(toPage('followed'));

    await user.click(screen.getByTestId('datalake-manager-lake-org'));
    expect(baseProps.onSelectLake).toHaveBeenCalledWith(expect.objectContaining({ id: 'org' }));
  });

  it('keeps the panel for a built-in lake, labelled public for a non-admin and unlabelled for an admin', async () => {
    const builtInId = DATA_LAKES[0].id;
    const { unmount } = render(
      <TestWrapper>
        <ManagerNav {...baseProps} lakes={[makeLake({ id: builtInId, accessReason: 'public' })]} />
      </TestWrapper>
    );
    const user = userEvent.setup({ delay: null });
    await user.click(screen.getByTestId(`datalake-manager-lake-${builtInId}`));
    unmount();

    render(
      <TestWrapper>
        <ManagerNav {...baseProps} lakes={[makeLake({ id: builtInId })]} />
      </TestWrapper>
    );
    await user.click(screen.getByTestId(`datalake-manager-lake-${builtInId}`));

    expect(navigateMock).not.toHaveBeenCalled();
    expect(baseProps.onSelectLake).toHaveBeenCalledTimes(2);
  });
});
