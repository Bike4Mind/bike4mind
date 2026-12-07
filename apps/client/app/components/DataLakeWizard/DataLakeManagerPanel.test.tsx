import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
// The link needs a router context these tests do not mount; lakePage/OpenLakePageLink.test.tsx covers it.
vi.mock('@client/app/contexts/AdminSettingsContext', () => ({
  useAdminSettings: () => ({ getSetting: (_key: string, fallback = '') => fallback }),
}));
vi.mock('@client/app/components/DataLakeWizard/lakePage/OpenLakePageLink', () => ({
  default: ({ testId }: { testId: string }) => <a data-testid={testId}>Open page</a>,
}));
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { IDataLakeBatchSummary } from '@bike4mind/common';
import { countTagPaths, satisfiesTagPrefix } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import { useDataLakeWizardStore } from '@client/app/stores/useDataLakeWizardStore';
import DataLakeManagerPanel from './DataLakeManagerPanel';

// The purge gate reads BOTH lake ownership and FILE ownership, so the viewer's identity has to be
// real here: unmocked, `currentUser` is null and an untagged fixture's `userId` is undefined, and
// the file-ownership conjunct passes on `undefined === undefined` - pinning nothing.
const userState = vi.hoisted(() => ({
  isAdmin: false,
  currentUser: { id: 'u-owner' } as { id: string } | null,
}));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (selector?: (state: typeof userState) => unknown) => (selector ? selector(userState) : userState),
}));

// Archive resolves synchronously so the onSuccess (exit-to-root) wiring is exercised.
const archiveMutate = vi.fn((_id: string, opts?: { onSuccess?: () => void }) => opts?.onSuccess?.());
// Same for the active-lake delete button, so its onSuccess (exit-to-root) wiring is exercised too.
const deleteMutate = vi.fn((_id: string, opts?: { onSuccess?: () => void }) => opts?.onSuccess?.());
// Same for purge, so the confirm dialog's close-on-success wiring is exercised.
const cleanupMutate = vi.fn((_id: string, opts?: { onSuccess?: () => void }) => opts?.onSuccess?.());
const useActiveDataLakeBatches = vi.fn(() => ({ data: [] as unknown[] }));
// Stable spy (not the shared `mutation` stub, which mints a fresh vi.fn per call) so the tests
// below can assert WHAT the convergence action sent - specifically that `confirm: true` only ever
// leaves the dialog.
const convergeMutate = vi.fn((_vars?: { limit?: number; confirm?: boolean }, opts?: { onSuccess?: () => void }) =>
  opts?.onSuccess?.()
);
// Lifecycle lists default to in-flight (undefined); a test can resolve them to drive the
// empty-section rendering.
const useGetArchivedDataLakes = vi.fn(() => ({ data: undefined as unknown[] | undefined }));
const useGetDeletedDataLakes = vi.fn(() => ({ data: undefined as unknown[] | undefined }));
// The needs-attention list defaults to EMPTY, not in-flight: its section renders only when
// non-empty, so an empty default is what keeps every other case in this file unaffected.
const useGetTransitionalDataLakes = vi.fn(() => ({ data: [] as unknown[] | undefined }));
const retryMutate = vi.fn();
// LakeInfoPanel's Drive chip and the purge dialog's warning both read the connection. Default to
// "no connection" so existing cases are unaffected; the Drive-specific cases override it.
const useLakeDriveConnection = vi.fn(() => ({ data: null as unknown, isError: false, isLoading: false }));
vi.mock('@client/app/hooks/data/googleDrive', () => ({
  useLakeDriveConnection: () => useLakeDriveConnection(),
}));
// The GitHub chip reads the flag cache and its own query; it has its own suite (LakeGitHubStatusChip.test.tsx).
vi.mock('@client/app/components/datalake/LakeGitHubStatusChip', () => ({ default: () => null }));
// The sync-time line has its own suite (LakeSyncStatus.test.tsx).
vi.mock('@client/app/components/datalake/LakeSyncStatus', () => ({ default: () => null }));
// The not-ingested chip has its own suite (LakeSkippedFilesChip.test.tsx).
vi.mock('@client/app/components/datalake/LakeSkippedFilesChip', () => ({ default: () => null }));
vi.mock('./manager/FinishSourceConnectBanner', () => ({ default: () => null }));
// The source card has its own suite (LakeSourceConnectActions.test.tsx) and reads react-query hooks.
vi.mock('./steps/LakeSourceConnectActions', () => ({ default: () => null }));
// The repository picker has its own suite (GitHubRepositoryPickerModal.test.tsx) and reaches
// react-query hooks this suite does not mock; here it is only mounted-once wiring, not behavior.
vi.mock('./manager/GitHubRepositoryPickerModal', () => ({ default: () => null }));
// Its own suite (DriveLakeResyncResume.test.tsx); it reads the user store this suite mocks as a hook.
vi.mock('./manager/DriveLakeResyncResume', () => ({ default: () => null }));
vi.mock('@client/app/hooks/data/dataLakes', () => {
  const mutation = () => ({ mutate: vi.fn(), isPending: false });
  return {
    // LakeInfoPanel's "Add existing files" picker submits through this door. Stubbed so mounting
    // it (the affordance test below) needs no QueryClientProvider.
    useAddFilesToLake: mutation,
    // The picker also imports this key directly to gate on useIsMutating - keep it in the mock or
    // the import resolves to undefined and every render throws (see the missing-export trap above).
    addFilesToLakeMutationKey: ['addFilesToLake'],
    // The recipient's pending-offer banner renders at the top of the panel. Default: no offers, so
    // it renders nothing; a test that wants one overrides these.
    useOwnLakeOwnershipOffers: () => ({ data: [] }),
    useAcceptLakeOwnershipOffer: mutation,
    useDeclineLakeOwnershipOffer: mutation,
    useOwnLakeGrantOffers: () => ({ data: { offers: [], notices: [] } }),
    useAcceptLakeGrantOffer: mutation,
    useDeclineLakeGrantOffer: mutation,
    useAnswerLakeGrantNotice: mutation,
    useArchiveDataLake: () => ({ mutate: archiveMutate, isPending: false }),
    useUnarchiveDataLake: mutation,
    useRestoreDeletedDataLake: mutation,
    usePromoteDataLake: mutation,
    useDemoteDataLake: mutation,
    usePermanentDeleteDataLake: () => ({ mutate: deleteMutate, isPending: false }),
    useCleanupDataLake: () => ({ mutate: cleanupMutate, isPending: false }),
    useGetArchivedDataLakes: () => useGetArchivedDataLakes(),
    useGetDeletedDataLakes: () => useGetDeletedDataLakes(),
    useGetTransitionalDataLakes: () => useGetTransitionalDataLakes(),
    useRetryLakeLifecycle: () => ({ mutate: retryMutate, isPending: false }),
    useActiveDataLakeBatches: () => useActiveDataLakeBatches(),
    useGetDataLakes: () => useGetDataLakes(),
    // LakeInfoPanel renders <LakeHealthBadge> unconditionally; the badge renders null on no data.
    useGetDataLakeHealth: () => ({ data: undefined, isLoading: false }),
    useGetLakeMemoryHealth: () => ({ data: undefined, isLoading: false }),
    useBuildLakeMemory: mutation,
    usePurgeLakeMemory: mutation,
    // The duplicates chip in the info panel reads this. A factory mock replaces the whole module,
    // so an unlisted export is `undefined` and every render here throws - not a missing assertion
    // but 41 broken tests.
    useGetLakeMembershipDuplicates: () => ({ data: undefined, isLoading: false }),
    // Same for LakeFindingsChip: it renders a neutral chip either way, so no findings just means
    // no open-count badge.
    useDataLakeFindings: () => ({ data: undefined, isLoading: false, error: null, isForbidden: false }),
    useScanDataLakeFindings: mutation,
    // Default: no rebuild backlog, so the "Rebuild passages" button/chips stay hidden. A test that
    // needs a backlog overrides via useUnderChunkedCount.mockReturnValue(...).
    useUnderChunkedCount: (...args: unknown[]) => useUnderChunkedCount(...(args as [string, boolean])),
    useRechunkDataLake: mutation,
    // Default: no convergence plan, so the "Converge to policy" button stays hidden (it needs an
    // explicit lake policy AND something off it). A test that wants it overrides via
    // useLakeConvergencePlan.mockReturnValue(...).
    useLakeConvergencePlan: (...args: unknown[]) => useLakeConvergencePlan(...(args as [string, boolean])),
    useConvergeDataLake: () => ({ mutate: convergeMutate, isPending: false }),
    // The open lake's tree, its Uncategorized bucket and one folder's files, each answered from
    // `lakeFiles` the way the routes would (only the selected lake queries, id != null).
    useDataLakeFiles: (id: string | null, params?: { tag?: string }) => ({
      data: id
        ? { data: params?.tag ? lakeFiles.filter(f => f.tags.some(t => t.name === params.tag)) : lakeFiles }
        : undefined,
      isLoading: false,
      isError: false,
    }),
    useGetScopedDataLakeTagCounts: (_source: string, lakeIds: readonly string[]) => ({
      data:
        lakeIds.length > 0
          ? { tagCounts: countTagPaths(lakeFiles.map(f => f.tags.map(t => t.name).filter(n => n.startsWith('lk:')))) }
          : undefined,
      isLoading: false,
      isError: false,
    }),
    useGetDataLakeUncategorizedFiles: (id: string | null) => {
      const bucket = lakeFiles.filter(
        f =>
          !satisfiesTagPrefix(
            f.tags.map(t => t.name),
            'lk:'
          )
      );
      return { data: id ? { data: bucket, total: bucket.length } : undefined, isLoading: false, isError: false };
    },
    // Per-lake counts come from lakeFileCounts (membership), NOT from the per-prefix tag counts.
    // The two disagree here on purpose: `theirs` has taxonomy tags but only 2 member files, and
    // `mine` has member files with NO taxonomy tag at all - the shape that used to display 0.
    useGetDataLakeTagCounts: () => ({
      data: {
        tagCounts: [],
        uniqueArticleCounts: { total: 4, byPrefix: { 'lk:': 0, 'th:': 9 } },
        lakeFileCounts: { 'datalake:mine': 3, 'datalake:theirs': 2 },
      },
    }),
    // The nav's in-lake tree is DataLakeTreeView, which calls this even with no `source` (the
    // manager passes none, so cross-tree search stays off) - it still has to exist on the mock.
    useGetDataLakeArticles: () => ({ data: undefined, isLoading: false }),
    // The access modal (mounted by the panel) pulls these from this module; the modal itself is
    // covered by its own suite, so a quiet stub keeps this mock complete (see the missing-export trap).
    useLakeAccessView: () => ({ data: undefined, isLoading: false, isError: false }),
    downloadLakeAccessCsv: vi.fn(),
  };
});

// The existing-files picker's list query reaches react-query; stub it so clicking the entry point
// mounts the real dialog without a QueryClientProvider.
vi.mock('@client/app/hooks/data/fabFiles', () => ({
  useGetFabFiles: () => ({
    data: { pages: [{ data: [] }] },
    fetchNextPage: vi.fn(),
    hasNextPage: false,
    isFetchingNextPage: false,
    isFetching: false,
  }),
  useGetFabFile: () => ({ data: undefined }),
}));

// The picker also calls useIsMutating directly, which needs a QueryClientProvider this suite
// does not set up (every other react-query-backed hook here is mocked too).
vi.mock('@tanstack/react-query', async importOriginal => ({
  ...(await importOriginal<typeof import('@tanstack/react-query')>()),
  useIsMutating: () => 0,
}));

// TaxonomyReviewPanel has its own suite; here we only assert the manager opens it with the
// right batch (asserted via a data attribute mirroring the real component's props).
vi.mock('./TaxonomyReviewPanel', () => ({
  default: ({
    batch,
    prefix,
    onClose,
  }: {
    batch: { id: string; taxonomyStatus: string };
    prefix: string;
    onClose: () => void;
  }) => (
    <div
      data-testid="mock-taxonomy-review-panel"
      data-batch-id={batch.id}
      data-batch-status={batch.taxonomyStatus}
      data-prefix={prefix}
    >
      <button data-testid="mock-taxonomy-review-close" onClick={onClose}>
        Close
      </button>
    </div>
  ),
}));

const lakeFiles = [
  { id: 'f1', fileName: 'war.md', userId: 'u-owner', tags: [{ name: 'lk:genre:war' }] },
  // Uploaded by someone else: a lake owner may remove it, but never destroy it.
  { id: 'f2', fileName: 'peace.md', userId: 'u-contributor', tags: [{ name: 'lk:genre:peace' }] },
  // No prefix-matching tag -> must surface under the Uncategorized bucket.
  { id: 'f3', fileName: 'loose.md', tags: [{ name: 'datalake:mine' }] },
  // A BARE prefix is not a category anyone can navigate to, so the server counts this file as
  // uncategorized and the backfill stamps it. This bucket has to agree, or the file is reachable
  // from neither the tree nor here.
  { id: 'f4', fileName: 'bare.md', tags: [{ name: 'datalake:mine' }, { name: 'lk:' }] },
  // Tagged with "genre" itself, not a deeper child - "genre" is ALSO the parent of war/peace
  // above, so this file must stay reachable once genre has subfolders.
  { id: 'f5', fileName: 'genre-overview.md', tags: [{ name: 'lk:genre' }] },
  // Bracket-prefixed source names, all under one leaf - group by category then title, not the
  // raw leading "[" (which would put every one of these in the same "no signal" bucket).
  { id: 'f6', fileName: '[Marketing] Zebra Plan.md', tags: [{ name: 'lk:briefs:x' }] },
  { id: 'f7', fileName: '[Marketing] Apple Plan.md', tags: [{ name: 'lk:briefs:x' }] },
  { id: 'f8', fileName: '[Sales] Intro.md', tags: [{ name: 'lk:briefs:x' }] },
];

const useGetDataLakes = vi.fn(() => ({ data: [] as unknown[], isLoading: false }));
const toastError = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { error: toastError, success: vi.fn(), info: vi.fn(), warning: vi.fn() } }));
// Controllable per-test so a canRebuild-gating test can put a backlog on the lake, while the
// default (below, in beforeEach) keeps every other test's Rebuild button/chip hidden as before.
const useUnderChunkedCount = vi.fn(() => ({
  data: undefined as { underChunkedCount: number; failedCount: number } | undefined,
}));
const useLakeConvergencePlan = vi.fn(() => ({
  data: undefined as
    | { refusal: 'policyInherited' | null; convergeableCount: number; waveSize: number; requiresConfirmation: boolean }
    | undefined,
}));

// Default (flag on) is established per-describe; tests override per-case.
const isFeatureEnabled = vi.fn();
vi.mock('@client/app/hooks/useAdminSettingsCache', () => ({
  useAdminSettingsCache: () => ({ isFeatureEnabled }),
  useFeatureFlags: (features: string[]) => Object.fromEntries(features.map(f => [f, false])),
}));

// The right-pane reader and the settings editor have their own suites - stub them so this
// one exercises only the manager's navigation/affordance wiring.
vi.mock('./DataLakeArticlePanel', () => ({
  default: ({
    file,
    canManage,
    canPurge,
  }: {
    file: { fileName: string } | null;
    canManage?: boolean;
    canPurge?: boolean;
  }) => (
    <div data-testid="mock-article" data-can-manage={String(!!canManage)} data-can-purge={String(!!canPurge)}>
      {file?.fileName}
    </div>
  ),
}));
vi.mock('./DataLakeSettingsModal', () => ({
  // data-origin exposes editingLake's origin so a test can pin that DataLakeManagerPanel
  // actually threads the lake's real origin through, rather than always seeding 'curated'.
  DataLakeSettingsModal: ({
    lake,
    initialTab,
  }: {
    lake: { name: string; origin?: string } | null;
    initialTab?: string;
  }) =>
    lake ? (
      <div data-testid="mock-settings" data-origin={lake.origin} data-initial-tab={initialTab}>
        {lake.name}
      </div>
    ) : null,
}));
vi.mock('./FallbackLakeSettingsModal', () => ({
  FallbackLakeSettingsModal: ({ lake }: { lake: { name: string } | null }) =>
    lake ? <div data-testid="mock-fallback-settings">{lake.name}</div> : null,
}));
// The public catalog has its own suite; here we only assert the manager routes to it.
vi.mock('./DataLakeDiscoverPanel', () => ({
  default: () => <div data-testid="mock-discover" />,
}));
// LakeInfoPanel's "Start chat with this lake" button pulls in this hook, which reaches
// SessionsContext, react-router and react-query. This suite exercises the manager's navigation
// and affordance wiring, not the create-and-navigate flow, so stub the hook to a no-op.
vi.mock('@client/app/hooks/useStartChatWithLake', () => ({
  default: () => vi.fn(),
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const Wrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

// No fileCount on the list entry - the count chip must come from the tag-counts fallback.
const mineLake = {
  id: 'mine',
  name: 'Mine',
  slug: 'mine',
  fileTagPrefix: 'lk',
  datalakeTag: 'datalake:mine',
  description: 'my lake',
  canManage: true,
  canRebuild: true,
  isOwn: true,
};

const theirsLake = {
  id: 'theirs',
  name: 'Theirs',
  slug: 'theirs',
  fileTagPrefix: 'th',
  datalakeTag: 'datalake:theirs',
  fileCount: 1,
  isPublic: true,
  canManage: false,
  canRebuild: false,
  isOwn: false,
  ownerDisplayName: 'Ada Owner',
};

// A fallback (built-in) lake as an admin would see it: canManage is ALWAYS false for these (no
// document to manage), but canRebuild can still be true - the structural split this test file
// pins in the "canRebuild is narrower than canManage" describe block below.
const fallbackLakeAsAdmin = {
  id: 'opti-knowledge',
  name: 'Optimization Knowledge Base',
  slug: 'opti-knowledge',
  fileTagPrefix: 'opti:',
  datalakeTag: 'datalake:opti-knowledge',
  canManage: false,
  canRebuild: true,
  isOwn: false,
};

const renderPanel = () =>
  render(
    <Wrapper>
      <DataLakeManagerPanel />
    </Wrapper>
  );

const rerenderPanel = (rerender: (ui: ReactNode) => void) =>
  rerender(
    <Wrapper>
      <DataLakeManagerPanel />
    </Wrapper>
  );

// Lifecycle and maintenance actions live in the lake panel's More menu, mounted only while open.
const openMore = async (user: ReturnType<typeof userEvent.setup>, lakeId: string) => {
  await user.click(screen.getByTestId(`datalake-more-btn-${lakeId}`));
};

beforeEach(() => {
  userState.isAdmin = false;
  userState.currentUser = { id: 'u-owner' };
  isFeatureEnabled.mockReset();
  isFeatureEnabled.mockReturnValue(true);
  useGetDataLakes.mockReset();
  useGetDataLakes.mockReturnValue({ data: [mineLake, theirsLake], isLoading: false });
  useUnderChunkedCount.mockReset();
  useUnderChunkedCount.mockReturnValue({ data: undefined });
  useLakeConvergencePlan.mockReset();
  useLakeConvergencePlan.mockReturnValue({ data: undefined });
  convergeMutate.mockClear();
  archiveMutate.mockClear();
  deleteMutate.mockClear();
  cleanupMutate.mockClear();
  useGetDeletedDataLakes.mockReset();
  useGetDeletedDataLakes.mockReturnValue({ data: undefined });
  useActiveDataLakeBatches.mockReset();
  useActiveDataLakeBatches.mockReturnValue({ data: [] });
  // Reset here as well as at the point of use: the purge cases below set this persistently, and
  // without a reset the next test added after them would silently inherit a connected/erroring
  // Drive mock.
  useLakeDriveConnection.mockReset();
  useLakeDriveConnection.mockReturnValue({ data: null, isError: false, isLoading: false });
  useGetArchivedDataLakes.mockReset();
  useGetArchivedDataLakes.mockReturnValue({ data: undefined });
  useGetDeletedDataLakes.mockReset();
  useGetDeletedDataLakes.mockReturnValue({ data: undefined });
  useGetTransitionalDataLakes.mockReset();
  useGetTransitionalDataLakes.mockReturnValue({ data: [] });
  retryMutate.mockClear();
  // managerTab is module state in the real store, so a test left in Discover would otherwise
  // decide what the next one renders.
  useDataLakeWizardStore.setState({ managerTab: 'mine', managerLakeId: null, gitHubConnectFailure: null });
  toastError.mockClear();
});

describe('DataLakeManagerPanel - EnableDataLakes gating', () => {
  it('renders the panel when the feature is on', () => {
    renderPanel();
    expect(screen.getByTestId('datalake-manager-panel')).toBeInTheDocument();
  });

  it('renders nothing when the feature is off (shared choke point for every manager entry)', () => {
    isFeatureEnabled.mockImplementation((key: string) => key !== 'EnableDataLakes');
    renderPanel();
    // The panel's lakes queries 403 when the feature is off, and its empty state is a
    // dead end - so the panel must not render at all, mirroring SendToDataLakeModal.
    expect(screen.queryByTestId('datalake-manager-panel')).not.toBeInTheDocument();
  });
});

describe('DataLakeManagerPanel - root view', () => {
  it('lists the lakes in the sidebar with file counts and shows the overview on the right', () => {
    renderPanel();
    expect(screen.getByTestId('datalake-manager-lake-mine')).toHaveTextContent('Mine');
    // 3, not the 0 its `lk:` prefix count reports: the chip sizes the lake by membership, so
    // files that carry only the lake meta-tag are still counted.
    expect(screen.getByTestId('datalake-manager-lake-mine')).toHaveTextContent('3');
    // 2, not the 9 tag occurrences under `th:` - a multi-tagged file counts once.
    expect(screen.getByTestId('datalake-manager-lake-theirs')).toHaveTextContent('2');
    // Sidebar accordions: lakes + the lifecycle sections; right pane shows the hint,
    // footer keeps Create.
    expect(screen.getByTestId('datalake-manager-lakes-section')).toBeInTheDocument();
    expect(screen.getByTestId('datalake-archived-section')).toBeInTheDocument();
    expect(screen.getByTestId('datalake-deleted-section')).toBeInTheDocument();
    expect(screen.getByTestId('datalake-manager-overview')).toBeInTheDocument();
    expect(screen.getByTestId('datalake-manager-create-btn')).toBeInTheDocument();
  });

  it('states an empty lifecycle section on its header instead of offering an accordion', async () => {
    const user = userEvent.setup();
    useGetArchivedDataLakes.mockReturnValue({ data: [] });
    useGetDeletedDataLakes.mockReturnValue({ data: [] });
    renderPanel();

    const archived = screen.getByTestId('datalake-archived-section-toggle');
    expect(archived).toHaveTextContent('Archived');
    expect(archived).toHaveTextContent('No files');
    expect(screen.getByTestId('datalake-deleted-section-toggle')).toHaveTextContent('No files');
    // Not a control: nothing to expand, so no button semantics and no chevron.
    expect(archived).not.toHaveAttribute('role', 'button');

    // Clicking it does nothing rather than toggling an empty body open.
    await user.click(archived);
    expect(archived).toHaveTextContent('No files');
  });

  it('opens the public Discover catalog from the footer and returns to it via the store tab', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByTestId('datalake-manager-discover-btn'));
    expect(screen.getByTestId('mock-discover')).toBeInTheDocument();
    expect(screen.queryByTestId('datalake-manager-overview')).not.toBeInTheDocument();
    // Opening one of your own lakes leaves the catalog...
    await user.click(screen.getByTestId('datalake-manager-lake-mine'));
    expect(screen.queryByTestId('mock-discover')).not.toBeInTheDocument();
    // ...so backing out lands on the overview, not back in Discover.
    await user.click(screen.getByTestId('datalake-manager-back'));
    expect(screen.getByTestId('datalake-manager-overview')).toBeInTheDocument();
  });

  it('exits the open lake when Discover is clicked, rather than arming the tab invisibly', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByTestId('datalake-manager-lake-mine'));
    expect(screen.queryByTestId('datalake-manager-overview')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('datalake-manager-discover-btn'));
    // The catalog shows on THIS click: the activeLake branch used to outrank the tab and swallow it.
    expect(screen.getByTestId('mock-discover')).toBeInTheDocument();
    // The lake is really closed, so no in-lake Back row survives into the catalog.
    expect(screen.queryByTestId('datalake-manager-back')).not.toBeInTheDocument();
  });

  it('reads as a plain destination, never as a pressed mode', async () => {
    const user = userEvent.setup();
    renderPanel();
    const discover = screen.getByTestId('datalake-manager-discover-btn');
    expect(discover).not.toHaveAttribute('aria-pressed');

    await user.click(discover);

    expect(screen.getByTestId('mock-discover')).toBeInTheDocument();
    // Same button, same look: it navigated rather than latching a mode on.
    expect(discover).not.toHaveAttribute('aria-pressed');
    expect(discover.className).toMatch(/MuiButton-variantOutlined/);
  });

  it('leaves the catalog by opening one of your own lakes', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByTestId('datalake-manager-discover-btn'));
    expect(screen.getByTestId('mock-discover')).toBeInTheDocument();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));

    expect(screen.queryByTestId('mock-discover')).not.toBeInTheDocument();
  });

  it('collapses the Data Lakes accordion, hiding the lake rows', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByTestId('datalake-manager-lakes-section-toggle'));
    expect(screen.queryByTestId('datalake-manager-lake-mine')).not.toBeInTheDocument();
    // The lifecycle accordions are unaffected.
    expect(screen.getByTestId('datalake-archived-section')).toBeInTheDocument();
  });

  // A-Z names itself with the alphabet glyph, so the mode is readable from the button and not
  // only from the tooltip; count keeps the neutral swap glyph.
  it('swaps the sort icon to the alphabet glyph when toggled to A-Z', async () => {
    const user = userEvent.setup();
    renderPanel();
    const toggle = screen.getByTestId('datalake-manager-sort-toggle');
    expect(toggle).toHaveAttribute('data-sort', 'count');
    expect(screen.getByTestId('SwapVertIcon')).toBeInTheDocument();

    await user.click(toggle);
    expect(toggle).toHaveAttribute('data-sort', 'alpha');
    expect(screen.getByTestId('SortByAlphaIcon')).toBeInTheDocument();
    expect(screen.queryByTestId('SwapVertIcon')).not.toBeInTheDocument();
  });

  it('shows a persistent info icon next to the Data Lakes header that reveals the RAG explanation on hover', async () => {
    const user = userEvent.setup();
    renderPanel();

    // Always present next to the header - not a one-time dismissable callout.
    const trigger = screen.getByTestId('field-tooltip-data-lake-panel');
    expect(trigger).toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-label', 'Help: Data Lakes');

    await user.hover(trigger);
    expect(
      await screen.findByText(/curated knowledge base the AI grounds its answers in \(RAG\)/i)
    ).toBeInTheDocument();
  });

  it('clicking the info icon does not also collapse the Data Lakes accordion', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByTestId('field-tooltip-data-lake-panel'));
    expect(screen.getByTestId('datalake-manager-lake-mine')).toBeInTheDocument();
  });
});

describe('DataLakeManagerPanel - pending-proposal chip', () => {
  it('advertises the waiting review count on the lake row', () => {
    useGetDataLakes.mockReturnValue({ data: [{ ...mineLake, pendingProposalCount: 4 }, theirsLake], isLoading: false });
    renderPanel();
    expect(screen.getByTestId('datalake-manager-pending-proposals-mine')).toHaveTextContent('4 sources to review');
  });

  it('names the noun in the singular for one waiting source', () => {
    useGetDataLakes.mockReturnValue({ data: [{ ...mineLake, pendingProposalCount: 1 }, theirsLake], isLoading: false });
    renderPanel();
    expect(screen.getByTestId('datalake-manager-pending-proposals-mine')).toHaveTextContent('1 source to review');
    expect(screen.getByTestId('datalake-manager-pending-proposals-mine')).not.toHaveTextContent('1 sources');
  });

  it('omits the chip at zero, so a row with nothing waiting is unchanged', () => {
    // The guard is truthiness, not presence: a `!== undefined` check would render "0 sources to review"
    // and invent a queue for every lake that has ever been reviewed clean.
    useGetDataLakes.mockReturnValue({ data: [{ ...mineLake, pendingProposalCount: 0 }, theirsLake], isLoading: false });
    renderPanel();
    expect(screen.queryByTestId('datalake-manager-pending-proposals-mine')).not.toBeInTheDocument();
    // The row still renders its ordinary content - the chip's absence costs nothing else.
    expect(screen.getByTestId('datalake-manager-lake-mine')).toHaveTextContent('Mine');
  });

  it('omits the chip when the server sends no count at all', () => {
    // The server omits the field for a lake the caller cannot manage, so a reader must see nothing.
    renderPanel();
    expect(screen.queryByTestId('datalake-manager-pending-proposals-mine')).not.toBeInTheDocument();
    expect(screen.queryByTestId('datalake-manager-pending-proposals-theirs')).not.toBeInTheDocument();
  });

  it('says "source is" for one and "sources are" for many', async () => {
    const user = userEvent.setup();
    useGetDataLakes.mockReturnValue({ data: [{ ...mineLake, pendingProposalCount: 1 }], isLoading: false });
    const { rerender } = renderPanel();
    await user.hover(screen.getByTestId('datalake-manager-pending-proposals-mine'));
    expect(await screen.findByText('1 source is waiting for your review')).toBeInTheDocument();

    useGetDataLakes.mockReturnValue({ data: [{ ...mineLake, pendingProposalCount: 3 }], isLoading: false });
    rerenderPanel(rerender);
    await user.hover(screen.getByTestId('datalake-manager-pending-proposals-mine'));
    expect(await screen.findByText('3 sources are waiting for your review')).toBeInTheDocument();
  });
});

describe('DataLakeManagerPanel - research entry points', () => {
  it('opens settings on Proposals from the row chip without selecting the lake', async () => {
    const user = userEvent.setup();
    useGetDataLakes.mockReturnValue({ data: [{ ...mineLake, pendingProposalCount: 2 }, theirsLake], isLoading: false });
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-review-proposals-mine'));

    expect(screen.getByTestId('mock-settings')).toHaveAttribute('data-initial-tab', 'proposals');
    expect(screen.queryByTestId('datalake-settings-btn-mine')).toBeNull();
  });

  it('opens settings on Research from the lake page', async () => {
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));
    await openMore(user, 'mine');
    await user.click(screen.getByTestId('datalake-research-btn-mine'));

    expect(screen.getByTestId('mock-settings')).toHaveAttribute('data-initial-tab', 'research');
  });

  it('opens settings on Proposals from the lake page link', async () => {
    const user = userEvent.setup();
    useGetDataLakes.mockReturnValue({ data: [{ ...mineLake, pendingProposalCount: 2 }, theirsLake], isLoading: false });
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));
    await user.click(screen.getByTestId('datalake-review-proposals-btn-mine'));

    expect(screen.getByTestId('mock-settings')).toHaveAttribute('data-initial-tab', 'proposals');
  });

  it('keeps the plain Settings button on the Settings tab', async () => {
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));
    await user.click(screen.getByTestId('datalake-settings-btn-mine'));

    expect(screen.getByTestId('mock-settings')).toHaveAttribute('data-initial-tab', 'settings');
  });
});

describe('DataLakeManagerPanel - lake navigation', () => {
  it('opens a lake on its categories (prefix root skipped) with the lake info on the right', async () => {
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));

    // Path is seeded past the 'lk' prefix, so categories show immediately.
    expect(screen.getByTestId('datalake-manager-node-genre')).toBeInTheDocument();
    // Untagged file is reachable through the fallback bucket.
    expect(screen.getByTestId('datalake-manager-uncategorized')).toBeInTheDocument();
    expect(screen.getByTestId('datalake-manager-lakeinfo')).toHaveTextContent('my lake');
  });

  it('drills to a leaf, opens a file on the right, and walks back up to the lakes root', async () => {
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));
    await user.click(screen.getByTestId('datalake-manager-node-genre'));
    await user.click(screen.getByTestId('datalake-manager-node-war'));
    await user.click(screen.getByTestId('datalake-manager-file-f1'));
    expect(screen.getByTestId('mock-article')).toHaveTextContent('war.md');

    // Back: war files -> genre -> lake root -> all lakes.
    await user.click(screen.getByTestId('datalake-manager-back'));
    // Leaving a level clears the open file so the right pane matches the nav.
    expect(screen.queryByTestId('mock-article')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('datalake-manager-back'));
    await user.click(screen.getByTestId('datalake-manager-back'));
    expect(screen.getByTestId('datalake-manager-lake-mine')).toBeInTheDocument();
    expect(screen.getByTestId('datalake-manager-overview')).toBeInTheDocument();
  });

  it('lists a category-tagged file alongside its own subfolders, not just inside them', async () => {
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));
    await user.click(screen.getByTestId('datalake-manager-node-genre'));

    // war/peace are genre's children; f5 is tagged "lk:genre" itself - all three must be
    // reachable from this one folder, or f5 has no path to it anywhere in the tree.
    expect(screen.getByTestId('datalake-manager-node-war')).toBeInTheDocument();
    expect(screen.getByTestId('datalake-manager-node-peace')).toBeInTheDocument();
    expect(screen.getByTestId('datalake-manager-file-f5')).toHaveTextContent('genre-overview');

    // Selecting it opens the file directly - no extra navigation hop.
    await user.click(screen.getByTestId('datalake-manager-file-f5'));
    expect(screen.getByTestId('mock-article')).toHaveTextContent('genre-overview.md');
  });

  it('sorts bracket-prefixed file names by category then title, not the raw leading "["', async () => {
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));
    await user.click(screen.getByTestId('datalake-manager-node-briefs'));
    await user.click(screen.getByTestId('datalake-manager-node-x'));

    // Marketing group (Apple before Zebra within it) sorts before Sales - a raw-name sort would
    // instead tiebreak on the shared "[" and give a different, meaningless order.
    const fileRows = screen.getAllByTestId(/^datalake-manager-file-/).map(el => el.getAttribute('data-testid'));
    expect(fileRows).toEqual(['datalake-manager-file-f7', 'datalake-manager-file-f6', 'datalake-manager-file-f8']);
  });

  it('opens the Uncategorized bucket and lists the untagged file', async () => {
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));
    await user.click(screen.getByTestId('datalake-manager-uncategorized'));

    // The synthetic bucket is a leaf: f3 (tagged only datalake:mine) must be reachable here.
    expect(screen.getByTestId('datalake-manager-file-f3')).toHaveTextContent('loose');
    expect(screen.queryByTestId('datalake-manager-file-f1')).not.toBeInTheDocument();
    // f4 carries `lk:` and nothing else under the prefix. A `startsWith`-only check counts that
    // as categorized and drops it from the bucket, which is the drift this shares the server's
    // predicate to avoid.
    expect(screen.getByTestId('datalake-manager-file-f4')).toHaveTextContent('bare');
  });

  it('clears the search when entering a lake, so a root query cannot filter its categories', async () => {
    const user = userEvent.setup();
    renderPanel();

    // Type a lake-name query at root, then open the match.
    await user.type(screen.getByTestId('datalake-manager-search').querySelector('input')!, 'Mine');
    await user.click(screen.getByTestId('datalake-manager-lake-mine'));

    // Search reset -> the lake's categories show (a stale 'Mine' query would hide them all).
    expect(screen.getByTestId('datalake-manager-search').querySelector('input')).toHaveValue('');
    expect(screen.getByTestId('datalake-manager-node-genre')).toBeInTheDocument();
  });

  it('falls back to the root overview when the active lake vanishes from the list', () => {
    // Deriving activeLake from the live list (no effect) means an archived/deleted lake that
    // leaves the list drops the panel back to root on its own.
    const { rerender } = renderPanel();
    fireEvent.click(screen.getByTestId('datalake-manager-lake-mine'));
    expect(screen.getByTestId('datalake-manager-lakeinfo')).toBeInTheDocument();

    useGetDataLakes.mockReturnValue({ data: [theirsLake], isLoading: false });
    rerender(
      <Wrapper>
        <DataLakeManagerPanel />
      </Wrapper>
    );
    expect(screen.queryByTestId('datalake-manager-lakeinfo')).not.toBeInTheDocument();
    expect(screen.getByTestId('datalake-manager-overview')).toBeInTheDocument();
  });

  it('opens a deep-linked lake on its categories, not on a folder named after its prefix', () => {
    useDataLakeWizardStore.setState({ managerLakeId: 'mine' });
    renderPanel();

    expect(screen.getByTestId('datalake-manager-node-genre')).toBeInTheDocument();
    expect(screen.queryByTestId('datalake-manager-node-lk')).not.toBeInTheDocument();
  });

  it('seeds past the prefix once a deep-linked lake appears in the list (GitHub connect lands before the refetch)', () => {
    useGetDataLakes.mockReturnValue({ data: [theirsLake], isLoading: false });
    useDataLakeWizardStore.setState({ managerLakeId: 'mine' });
    const { rerender } = renderPanel();
    expect(screen.queryByTestId('datalake-manager-lakeinfo')).not.toBeInTheDocument();

    useGetDataLakes.mockReturnValue({ data: [mineLake, theirsLake], isLoading: false });
    rerenderPanel(rerender);

    expect(screen.getByTestId('datalake-manager-node-genre')).toBeInTheDocument();
    expect(screen.queryByTestId('datalake-manager-node-lk')).not.toBeInTheDocument();
  });

  it('seeds a deep-linked lake once, so a refetch does not pull the user back out of a folder', () => {
    useDataLakeWizardStore.setState({ managerLakeId: 'mine' });
    const { rerender } = renderPanel();
    fireEvent.click(screen.getByTestId('datalake-manager-node-genre'));
    expect(screen.getByTestId('datalake-manager-node-war')).toBeInTheDocument();

    // Fresh objects, as a refetch returns, so activeLake changes identity and the seed effect reruns.
    useGetDataLakes.mockReturnValue({ data: [{ ...mineLake }, { ...theirsLake }], isLoading: false });
    rerenderPanel(rerender);

    expect(screen.getByTestId('datalake-manager-node-war')).toBeInTheDocument();
    expect(screen.queryByTestId('datalake-manager-node-genre')).not.toBeInTheDocument();
  });
});

describe('DataLakeManagerPanel - management affordances gate on canManage', () => {
  it('shows Add files / Settings / Archive / Delete on a lake the caller can manage', async () => {
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));

    expect(screen.getByTestId('datalake-addfiles-btn-mine')).toBeInTheDocument();
    expect(screen.getByTestId('datalake-settings-btn-mine')).toBeInTheDocument();
    expect(screen.getByTestId('datalake-delete-active-btn-mine')).toBeInTheDocument();
    await openMore(user, 'mine');
    expect(screen.getByTestId('datalake-addexisting-btn-mine')).toBeInTheDocument();
    expect(screen.getByTestId('datalake-archive-btn-mine')).toBeInTheDocument();
  });

  it('opens the existing-files picker from the Add existing files button', async () => {
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));
    expect(screen.queryByTestId('generic-add-items-modal')).toBeNull();

    await openMore(user, 'mine');
    await user.click(screen.getByTestId('datalake-addexisting-btn-mine'));

    expect(screen.getByTestId('generic-add-items-modal')).toBeInTheDocument();
  });

  it("hides all four on a lake the caller cannot manage (someone else's public lake)", async () => {
    const user = userEvent.setup();
    renderPanel();

    // The read-only lake still opens - only the management affordances are gated.
    await user.click(screen.getByTestId('datalake-manager-lake-theirs'));

    expect(screen.getByTestId('datalake-manager-lakeinfo')).toHaveTextContent('Theirs');
    expect(screen.queryByTestId('datalake-more-btn-theirs')).toBeNull();
    expect(screen.queryByTestId('datalake-addfiles-btn-theirs')).toBeNull();
    expect(screen.queryByTestId('datalake-addexisting-btn-theirs')).toBeNull();
    expect(screen.queryByTestId('datalake-settings-btn-theirs')).toBeNull();
    expect(screen.queryByTestId('datalake-archive-btn-theirs')).toBeNull();
    expect(screen.queryByTestId('datalake-delete-active-btn-theirs')).toBeNull();
  });

  it('archiving the active lake exits to the root overview (no re-entry on a later restore)', async () => {
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));
    await openMore(user, 'mine');
    await user.click(screen.getByTestId('datalake-archive-btn-mine'));

    // The archive's onSuccess clears the active lake, so even though the mocked list still
    // contains 'mine', the panel is back at root - a restore later can't teleport back in.
    expect(archiveMutate).toHaveBeenCalledWith('mine', expect.objectContaining({ onSuccess: expect.any(Function) }));
    expect(screen.queryByTestId('datalake-manager-lakeinfo')).not.toBeInTheDocument();
    expect(screen.getByTestId('datalake-manager-overview')).toBeInTheDocument();
  });

  it('deleting the active lake directly (skipping archive) exits to the root overview', async () => {
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));
    await user.click(screen.getByTestId('datalake-delete-active-btn-mine'));
    await user.click(screen.getByTestId('datalake-delete-confirm-btn'));

    // Same lifecycle action the archived row's Delete button calls - deleteDataLake has no
    // archived-status precondition, so this reaches the same recoverable soft-delete.
    expect(deleteMutate).toHaveBeenCalledWith('mine', expect.objectContaining({ onSuccess: expect.any(Function) }));
    expect(screen.queryByTestId('datalake-manager-lakeinfo')).not.toBeInTheDocument();
    expect(screen.getByTestId('datalake-manager-overview')).toBeInTheDocument();
  });

  it('opens the settings editor for the selected lake', async () => {
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));
    await user.click(screen.getByTestId('datalake-settings-btn-mine'));

    expect(screen.getByTestId('mock-settings')).toHaveTextContent('Mine');
  });

  // A connector-fed lake's editingLake must carry its real origin - the Drive-folder connect
  // door refuses to bind to a curated lake, so an unrelated settings save that silently
  // resubmitted a demoted 'curated' default would break that lake's scheduled sync.
  it("passes the lake's real origin to the settings editor, not a demoted default", async () => {
    useGetDataLakes.mockReturnValue({ data: [{ ...mineLake, origin: 'connector-fed' }, theirsLake], isLoading: false });
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));
    await user.click(screen.getByTestId('datalake-settings-btn-mine'));

    expect(screen.getByTestId('mock-settings')).toHaveAttribute('data-origin', 'connector-fed');
  });

  it("flags a lake the caller does not own with the creator's name, so it can't be mistaken for their own", async () => {
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-theirs'));

    const chip = screen.getByTestId('datalake-manager-owner-chip-theirs');
    expect(chip).toHaveTextContent('Owner: Ada Owner');
  });

  it("shows no owner marker on the caller's own lake", async () => {
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));

    expect(screen.queryByTestId('datalake-manager-owner-chip-mine')).toBeNull();
  });

  it('marks not-own lakes in the sidebar list itself, but not own ones (no need to open each)', () => {
    renderPanel();

    // The confusion the issue reports starts in the list ("both appeared in the admin's My
    // lakes tab"), so the owner cue must live on the row, before anything is opened.
    expect(screen.getByTestId('datalake-manager-owner-icon-theirs')).toBeInTheDocument();
    expect(screen.queryByTestId('datalake-manager-owner-icon-mine')).toBeNull();
  });

  it('names the owner in the sidebar icon label with no native title', () => {
    useGetDataLakes.mockReturnValue({
      data: [mineLake, { ...theirsLake, ownerDisplayName: 'Dana' }],
      isLoading: false,
    });
    renderPanel();

    const icon = screen.getByRole('img', { name: 'Owned by Dana' });
    expect(icon.querySelector('title')).toBeNull();
  });

  it('falls back to a generic sidebar icon label when the owner name is missing', () => {
    useGetDataLakes.mockReturnValue({
      data: [mineLake, { ...theirsLake, ownerDisplayName: undefined }],
      isLoading: false,
    });
    renderPanel();

    const icon = screen.getByRole('img', { name: 'Owned by another user' });
    expect(icon.querySelector('title')).toBeNull();
  });

  it('keeps the owner chip AND the management buttons on an admin-managed lake owned by someone else', async () => {
    // The case the feature exists for: a global admin on another tenant's lake, where canManage
    // is true (Add files / Settings / Archive are live) AND isOwn is false. The marker must
    // coexist with the controls - a chip that vanished whenever canManage held would leave
    // exactly the QA scenario unmarked, and nothing here would fail.
    const adminView = {
      ...theirsLake,
      id: 'adminview',
      name: 'Admin View',
      slug: 'adminview',
      datalakeTag: 'datalake:adminview',
      canManage: true,
      isOwn: false,
      ownerDisplayName: 'Ada Owner',
    };
    useGetDataLakes.mockReturnValue({ data: [adminView], isLoading: false });
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-adminview'));

    expect(screen.getByTestId('datalake-manager-owner-chip-adminview')).toHaveTextContent('Owner: Ada Owner');
    expect(screen.getByTestId('datalake-addfiles-btn-adminview')).toBeInTheDocument();
    expect(screen.getByTestId('datalake-settings-btn-adminview')).toBeInTheDocument();
    await openMore(user, 'adminview');
    expect(screen.getByTestId('datalake-archive-btn-adminview')).toBeInTheDocument();
  });

  it('withholds the permanent-delete door from a non-owning manager, who can still manage', async () => {
    // The rung split that matters: a curator or org admin manages membership (canManage) but must
    // not be shown a destructive button the service will refuse - purge follows ownership.
    const curatorView = { ...mineLake, canManage: true, isOwn: false };
    useGetDataLakes.mockReturnValue({ data: [curatorView], isLoading: false });
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));
    await user.click(screen.getByTestId('datalake-manager-node-genre'));
    await user.click(screen.getByTestId('datalake-manager-node-war'));
    await user.click(screen.getByTestId('datalake-manager-file-f1'));

    expect(screen.getByTestId('mock-article')).toHaveAttribute('data-can-manage', 'true');
    expect(screen.getByTestId('mock-article')).toHaveAttribute('data-can-purge', 'false');
  });

  it('gives the owner the permanent-delete door on their own file', async () => {
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));
    await user.click(screen.getByTestId('datalake-manager-node-genre'));
    await user.click(screen.getByTestId('datalake-manager-node-war'));
    await user.click(screen.getByTestId('datalake-manager-file-f1'));

    expect(screen.getByTestId('mock-article')).toHaveAttribute('data-can-purge', 'true');
  });

  it("withholds it from the LAKE owner on a contributor's file, which they can still manage", async () => {
    // The half of the rule `isOwn` alone cannot cover, and the reachable one: `restrictToDataLake`
    // drops the ownership arms from the browse, so a lake owner really does see files they did not
    // upload. Destroying one would take it out of that contributor's own Files list and chats -
    // `purgeDataLakeDocument` refuses it, and the button must not be there to refuse.
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));
    await user.click(screen.getByTestId('datalake-manager-node-genre'));
    await user.click(screen.getByTestId('datalake-manager-node-peace'));
    await user.click(screen.getByTestId('datalake-manager-file-f2'));

    expect(screen.getByTestId('mock-article')).toHaveAttribute('data-can-manage', 'true');
    expect(screen.getByTestId('mock-article')).toHaveAttribute('data-can-purge', 'false');
  });

  it('gives a platform admin the door on a file they do not own', async () => {
    // The deliberate escape hatch the service allows; without this case the `|| isAdmin` arm could
    // be deleted and every other purge case here would stay green.
    userState.isAdmin = true;
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));
    await user.click(screen.getByTestId('datalake-manager-node-genre'));
    await user.click(screen.getByTestId('datalake-manager-node-peace'));
    await user.click(screen.getByTestId('datalake-manager-file-f2'));

    expect(screen.getByTestId('mock-article')).toHaveAttribute('data-can-purge', 'true');
  });
});

/**
 * canRebuild is NARROWER than canManage: a fallback (built-in) lake has no document to manage
 * (canManage always false) but CAN still be rebuilt by an admin (assertLakeRebuildAccess gates on
 * ctx.isAdmin directly). The Rebuild button must render off canRebuild - and, since it used to sit
 * inside the same fragment as Add files/Settings/Archive, this also pins that it was extracted
 * from that fragment rather than the fragment's gate being flipped (which would light up all four).
 */
describe('DataLakeManagerPanel - canRebuild is narrower than canManage (fallback lakes)', () => {
  it('shows Rebuild passages but NOT Add files/Settings/Archive on a fallback lake as admin', async () => {
    useGetDataLakes.mockReturnValue({ data: [fallbackLakeAsAdmin], isLoading: false });
    useUnderChunkedCount.mockReturnValue({ data: { underChunkedCount: 5, failedCount: 0 } });
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-opti-knowledge'));

    await openMore(user, 'opti-knowledge');
    expect(screen.getByTestId('datalake-rebuild-passages-btn-opti-knowledge')).toBeInTheDocument();
    expect(screen.getByTestId('datalake-manager-rebuild-chip-opti-knowledge')).toHaveTextContent('5 to rebuild');
    expect(screen.queryByTestId('datalake-addfiles-btn-opti-knowledge')).toBeNull();
    expect(screen.queryByTestId('datalake-settings-btn-opti-knowledge')).toBeNull();
    expect(screen.queryByTestId('datalake-archive-btn-opti-knowledge')).toBeNull();
    expect(screen.queryByTestId('datalake-delete-active-btn-opti-knowledge')).toBeNull();
    // fallbackLakeAsAdmin has canManage: false, canRebuild: true - asserting the SECOND arg
    // catches a revert to `lake.canManage` at the call site, which the render assertions above
    // cannot: the mock's canned return value doesn't depend on what it was called with, so only
    // this direct check on the call args would fail if the enable flag reverted.
    expect(useUnderChunkedCount).toHaveBeenCalledWith('opti-knowledge', true);
  });

  it('shows the "N failed" chip for a canRebuild-only actor (fallback lake), not just canManage', async () => {
    // Phase 4's definition of done needs failedCount visible to the actor doing the rebuild - a
    // fallback-lake admin can rebuild but never canManage, so gating the chip on canManage alone
    // would make "0 failed" unverifiable for the only actor who can act on it.
    useGetDataLakes.mockReturnValue({ data: [fallbackLakeAsAdmin], isLoading: false });
    useUnderChunkedCount.mockReturnValue({ data: { underChunkedCount: 0, failedCount: 2 } });
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-opti-knowledge'));

    expect(screen.getByTestId('datalake-manager-rebuild-failed-chip-opti-knowledge')).toHaveTextContent('2 failed');
  });

  it('hides Rebuild passages on a lake the caller cannot rebuild, even with a backlog', async () => {
    // theirsLake: canManage false, canRebuild false (a stranger's public lake).
    useUnderChunkedCount.mockReturnValue({ data: { underChunkedCount: 5, failedCount: 0 } });
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-theirs'));

    expect(screen.queryByTestId('datalake-more-btn-theirs')).toBeNull();
    expect(screen.queryByTestId('datalake-rebuild-passages-btn-theirs')).toBeNull();
    expect(screen.queryByTestId('datalake-manager-rebuild-chip-theirs')).toBeNull();
  });

  it('shows Rebuild passages on a DB lake the caller manages (canRebuild === canManage)', async () => {
    useUnderChunkedCount.mockReturnValue({ data: { underChunkedCount: 3, failedCount: 0 } });
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));

    await openMore(user, 'mine');
    expect(screen.getByTestId('datalake-rebuild-passages-btn-mine')).toBeInTheDocument();
    expect(screen.getByTestId('datalake-addfiles-btn-mine')).toBeInTheDocument();
  });
});

describe('DataLakeManagerPanel - canManageSettings gates the fallback-lake settings editor', () => {
  it('shows the fallback Settings button (not the DB-lake one) for an admin, and opens the narrower modal', async () => {
    useGetDataLakes.mockReturnValue({
      data: [{ ...fallbackLakeAsAdmin, canManageSettings: true }],
      isLoading: false,
    });
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-opti-knowledge'));
    expect(screen.queryByTestId('datalake-settings-btn-opti-knowledge')).toBeNull();

    const fallbackSettingsBtn = screen.getByTestId('datalake-fallback-settings-btn-opti-knowledge');
    await user.click(fallbackSettingsBtn);

    expect(screen.getByTestId('mock-fallback-settings')).toHaveTextContent('Optimization Knowledge Base');
  });

  it('hides the fallback Settings button for a non-admin on the same lake (canManageSettings false)', async () => {
    useGetDataLakes.mockReturnValue({
      data: [{ ...fallbackLakeAsAdmin, canManageSettings: false }],
      isLoading: false,
    });
    renderPanel();

    await screen.findByTestId('datalake-manager-lake-opti-knowledge');
    fireEvent.click(screen.getByTestId('datalake-manager-lake-opti-knowledge'));

    expect(await screen.findByTestId('datalake-manager-nav')).toBeInTheDocument();
    expect(screen.queryByTestId('datalake-fallback-settings-btn-opti-knowledge')).toBeNull();
  });

  it('does NOT show the fallback Settings button on a DB lake the caller manages (it already has the full editor)', async () => {
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));

    expect(screen.getByTestId('datalake-settings-btn-mine')).toBeInTheDocument();
    expect(screen.queryByTestId('datalake-fallback-settings-btn-mine')).toBeNull();
  });
});

/**
 * The taxonomy-status UI (queued/analyzing/ready/failed chips + review panel) used to live only
 * in the orphaned DataLakeListPanel - this is the port of that functionality into the panel
 * that's actually reachable in the app.
 */
describe('DataLakeManagerPanel - background AI-tag suggestion status', () => {
  // Typed rather than Record<string, unknown>: a misspelt override there is an inert extra
  // property that silently leaves the default in force. Note this is an editor-and-review guard
  // only - apps/client/tsconfig.json excludes *.test.ts(x), so CI never typechecks this file.
  const batch = (overrides: Partial<IDataLakeBatchSummary> = {}) => ({
    id: 'b1',
    dataLakeId: 'mine',
    taxonomyStatus: 'ready',
    ...overrides,
  });

  it('shows no taxonomy indicator anywhere when no batch needs attention', async () => {
    const user = userEvent.setup();
    renderPanel();

    expect(screen.queryByTestId('datalake-manager-taxonomy-progress-mine')).toBeNull();
    expect(screen.queryByTestId('datalake-manager-taxonomy-review-mine')).toBeNull();
    await user.click(screen.getByTestId('datalake-manager-lake-mine'));
    expect(screen.queryByTestId('datalake-manager-taxonomy-review-chip-mine')).toBeNull();
  });

  it.each(['queued', 'analyzing'] as const)(
    'shows the in-progress indicator in the sidebar and the right pane while %s',
    async status => {
      useActiveDataLakeBatches.mockReturnValue({ data: [batch({ taxonomyStatus: status })] });
      const user = userEvent.setup();
      renderPanel();

      expect(screen.getByTestId('datalake-manager-taxonomy-progress-mine')).toBeInTheDocument();
      await user.click(screen.getByTestId('datalake-manager-lake-mine'));
      expect(screen.getByTestId('datalake-manager-taxonomy-progress-chip-mine')).toHaveTextContent('AI tagging');
    }
  );

  it('opens the review panel with the right batch and prefix from the sidebar indicator', async () => {
    useActiveDataLakeBatches.mockReturnValue({ data: [batch()] });
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-taxonomy-review-mine'));

    const panel = screen.getByTestId('mock-taxonomy-review-panel');
    expect(panel).toHaveAttribute('data-batch-id', 'b1');
    expect(panel).toHaveAttribute('data-prefix', 'lk');
    // Clicking the indicator must not also navigate into the lake (stopPropagation).
    expect(screen.queryByTestId('datalake-manager-lakeinfo')).not.toBeInTheDocument();
  });

  // This is the actual regression: before this fix, `reviewingBatch` was a frozen snapshot
  // taken at click time, so a re-analyze completing (the query refetching with fresh
  // taxonomyStatus/taxonomySuggestions) never reached the open panel.
  it('flows a batches-list refetch into the still-open panel instead of showing a frozen snapshot', async () => {
    useActiveDataLakeBatches.mockReturnValue({ data: [batch()] });
    const user = userEvent.setup();
    const { rerender } = renderPanel();

    await user.click(screen.getByTestId('datalake-manager-taxonomy-review-mine'));
    expect(screen.getByTestId('mock-taxonomy-review-panel')).toHaveAttribute('data-batch-status', 'ready');

    // Simulate the poll refetching mid-review with a re-analyze in flight, then completing.
    useActiveDataLakeBatches.mockReturnValue({ data: [batch({ taxonomyStatus: 'analyzing' })] });
    rerenderPanel(rerender);
    expect(screen.getByTestId('mock-taxonomy-review-panel')).toHaveAttribute('data-batch-status', 'analyzing');

    useActiveDataLakeBatches.mockReturnValue({ data: [batch({ taxonomyStatus: 'ready' })] });
    rerenderPanel(rerender);
    // Still open (same batch id), now reflecting the fresh suggestions - not stuck on
    // the object captured when the indicator was first clicked.
    const panel = screen.getByTestId('mock-taxonomy-review-panel');
    expect(panel).toHaveAttribute('data-batch-id', 'b1');
    expect(panel).toHaveAttribute('data-batch-status', 'ready');
  });

  it('closes the panel once the batch drops out of the attention set (e.g. after apply completes)', async () => {
    useActiveDataLakeBatches.mockReturnValue({ data: [batch()] });
    const user = userEvent.setup();
    const { rerender } = renderPanel();

    await user.click(screen.getByTestId('datalake-manager-taxonomy-review-mine'));
    expect(screen.getByTestId('mock-taxonomy-review-panel')).toBeInTheDocument();

    // Once ingest also finishes, an applied batch is in neither server finder and leaves the list.
    useActiveDataLakeBatches.mockReturnValue({ data: [] });
    rerenderPanel(rerender);

    expect(screen.queryByTestId('mock-taxonomy-review-panel')).not.toBeInTheDocument();
  });

  it('opens the review panel from the right-pane chip too, and closes it', async () => {
    useActiveDataLakeBatches.mockReturnValue({ data: [batch()] });
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));
    await user.click(within(screen.getByTestId('datalake-manager-taxonomy-review-chip-mine')).getByRole('button'));
    expect(screen.getByTestId('mock-taxonomy-review-panel')).toBeInTheDocument();

    await user.click(screen.getByTestId('mock-taxonomy-review-close'));
    expect(screen.queryByTestId('mock-taxonomy-review-panel')).not.toBeInTheDocument();
  });

  it('shows a failed indicator that also opens the review panel', async () => {
    useActiveDataLakeBatches.mockReturnValue({ data: [batch({ taxonomyStatus: 'failed' })] });
    const user = userEvent.setup();
    renderPanel();

    expect(screen.getByTestId('datalake-manager-taxonomy-failed-mine')).toBeInTheDocument();
    await user.click(screen.getByTestId('datalake-manager-taxonomy-failed-mine'));
    expect(screen.getByTestId('mock-taxonomy-review-panel')).toHaveAttribute('data-batch-id', 'b1');

    await user.click(screen.getByTestId('mock-taxonomy-review-close'));
    await user.click(screen.getByTestId('datalake-manager-lake-mine'));
    expect(screen.getByTestId('datalake-manager-taxonomy-failed-chip-mine')).toBeInTheDocument();
  });

  // A batch whose taxonomy phase is already resolved ('applied') but whose ingest is still
  // running stays in the batches list, and the server's ingest-active finder puts it AHEAD of
  // the sibling awaiting review. It used to take the lake's one chip slot and render nothing,
  // so the review surface silently did not exist. Both consumer surfaces are asserted. The
  // squatter's id sorts before the winner's on purpose, so a selector that ranked nothing and fell
  // through to the id tie-break would answer 'a-still-ingesting' and fail here.
  it('prefers the taxonomy-attention batch when a lake has more than one active batch', async () => {
    useActiveDataLakeBatches.mockReturnValue({
      data: [
        batch({ id: 'a-still-ingesting', taxonomyStatus: 'applied' }),
        batch({ id: 'b1', taxonomyStatus: 'ready' }),
      ],
    });
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-taxonomy-review-mine'));
    expect(screen.getByTestId('mock-taxonomy-review-panel')).toHaveAttribute('data-batch-id', 'b1');

    await user.click(screen.getByTestId('mock-taxonomy-review-close'));
    await user.click(screen.getByTestId('datalake-manager-lake-mine'));
    expect(screen.getByTestId('datalake-manager-taxonomy-review-chip-mine')).toBeInTheDocument();
  });

  // The nastier variant: an in-progress sibling DOES render, so the ready batch was masked
  // behind a plausible-looking "AI tagging..." state rather than showing nothing. As in the
  // test above, the sibling's id sorts before the winner's on purpose - rename it after 'b1'
  // and a selector that ranked nothing would pass here on the id tie-break alone.
  it('does not let an in-progress sibling mask the batch awaiting review', async () => {
    useActiveDataLakeBatches.mockReturnValue({
      data: [batch({ id: 'analyzing', taxonomyStatus: 'analyzing' }), batch({ id: 'b1', taxonomyStatus: 'ready' })],
    });
    renderPanel();

    expect(screen.getByTestId('datalake-manager-taxonomy-review-mine')).toBeInTheDocument();
    expect(screen.queryByTestId('datalake-manager-taxonomy-progress-mine')).toBeNull();
  });
});

describe('DataLakeManagerPanel - purge confirmation', () => {
  const deletedLake = { id: 'gone', name: 'Gone', fileTagPrefix: 'gn' };

  it('purges the confirmed lake by id and closes the dialog', async () => {
    useGetDeletedDataLakes.mockReturnValue({ data: [deletedLake] });
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-deleted-section-toggle'));
    expect(screen.getByTestId('datalake-deleted-section-card-gone')).toBeInTheDocument();

    // Lifecycle row actions moved behind a RowActionsMenu trigger on main; open it before the item.
    await user.click(screen.getByTestId('datalake-deleted-section-menu-btn-gone'));
    await user.click(screen.getByTestId('datalake-purge-btn-gone'));
    expect(screen.getByTestId('datalake-purge-confirm')).toBeInTheDocument();
    await user.click(screen.getByTestId('datalake-purge-confirm-btn'));

    // The lake id is this panel's whole contract with useCleanupDataLake: the purge answers
    // 202-queued, so that hook clears the row by filtering the deleted-list cache on exactly
    // this argument rather than refetching (see dataLakes.test.ts).
    expect(cleanupMutate).toHaveBeenCalledWith('gone', expect.objectContaining({ onSuccess: expect.any(Function) }));
    await waitFor(() => expect(screen.queryByTestId('datalake-purge-confirm')).not.toBeInTheDocument());
  });

  /** Opens the purge dialog for `deletedLake`, whatever the Drive-connection mock is set to. */
  const openPurgeDialog = async () => {
    useGetDeletedDataLakes.mockReturnValue({ data: [deletedLake] });
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByTestId('datalake-deleted-section-toggle'));
    await user.click(screen.getByTestId('datalake-deleted-section-menu-btn-gone'));
    await user.click(screen.getByTestId('datalake-purge-btn-gone'));
    expect(screen.getByTestId('datalake-purge-confirm')).toBeInTheDocument();
  };

  it('names the attached Drive folder, so the sync the purge ends is visible beforehand', async () => {
    useLakeDriveConnection.mockReturnValue({
      data: { folderName: 'Q3-Reports', driveFolderId: 'fld_1', status: 'connected' },
      isError: false,
      isLoading: false,
    });
    await openPurgeDialog();

    const notice = screen.getByTestId('datalake-purge-drive-warning');
    expect(notice).toHaveTextContent('Q3-Reports');
    // The purge sweep releases the connection itself, so the copy must not send the user off to
    // disconnect first, nor claim the folder is stuck afterwards - it said both before teardown
    // learned to release it.
    expect(notice).not.toHaveTextContent(/disconnect/i);
    expect(notice).toHaveTextContent(/can be connected to another lake/i);
    expect(screen.queryByTestId('datalake-purge-drive-unknown')).not.toBeInTheDocument();
  });

  it('says so when the connection could not be READ, instead of silently omitting the notice', async () => {
    // A failed read is not "no connection": going quiet would name the folder sync on some purges
    // and not others, with nothing the user can see to explain the difference.
    useLakeDriveConnection.mockReturnValue({ data: undefined, isError: true, isLoading: false });
    await openPurgeDialog();

    const notice = screen.getByTestId('datalake-purge-drive-unknown');
    // Pins the reversed-teardown wording so a revert back to "leaves it stranded" fails loudly.
    expect(notice).toHaveTextContent(/nothing in google drive is deleted/i);
    expect(screen.queryByTestId('datalake-purge-drive-warning')).not.toBeInTheDocument();
  });

  it('stays quiet for a lake with no connection, so an ordinary purge is not nagged', async () => {
    // A personal lake (or any lake with genuinely no connection) resolves to null and must NOT read as an error.
    useLakeDriveConnection.mockReturnValue({ data: null, isError: false, isLoading: false });
    await openPurgeDialog();

    expect(screen.queryByTestId('datalake-purge-drive-warning')).not.toBeInTheDocument();
    expect(screen.queryByTestId('datalake-purge-drive-unknown')).not.toBeInTheDocument();
  });

  it('stays quiet while the connection read is still in flight', async () => {
    useLakeDriveConnection.mockReturnValue({ data: undefined, isError: false, isLoading: true });
    await openPurgeDialog();

    expect(screen.queryByTestId('datalake-purge-drive-warning')).not.toBeInTheDocument();
    expect(screen.queryByTestId('datalake-purge-drive-unknown')).not.toBeInTheDocument();
  });
});

/**
 * Owner-triggered convergence (#1681). Two rules the button carries and nothing else enforces on
 * the client: it must not appear for a lake with no chunk policy of its own (an `inherited` lake is
 * measured by health but never repaired - epic decision 5), and `confirm: true` must leave ONLY the
 * dialog that showed the share, since the bulk-change guard exists to stop a mass rewrite nobody
 * looked at.
 */
describe('DataLakeManagerPanel - converge to policy (#1681)', () => {
  const plan = (over: Record<string, unknown> = {}) => ({
    data: {
      refusal: null,
      convergeableCount: 3,
      waveSize: 3,
      requiresConfirmation: false,
      membersConsidered: 40,
      changeShare: 0.075,
      policy: { requiredTarget: 512, effectiveRequiredTarget: 512, policyChars: 3072 },
      crossLakeConflictCount: 0,
      ...over,
    },
  });

  it('offers the action for an explicit-policy lake with drift, and runs it without a dialog', async () => {
    useGetDataLakes.mockReturnValue({ data: [mineLake], isLoading: false });
    useLakeConvergencePlan.mockReturnValue(plan() as never);
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));
    await openMore(user, 'mine');
    await user.click(screen.getByTestId('datalake-converge-policy-btn-mine'));

    expect(convergeMutate).toHaveBeenCalledWith({});
  });

  it('hides the action for a lake with no chunk policy of its own', async () => {
    useGetDataLakes.mockReturnValue({ data: [mineLake], isLoading: false });
    useLakeConvergencePlan.mockReturnValue(plan({ refusal: 'policyInherited', convergeableCount: 0 }) as never);
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));

    await openMore(user, 'mine');
    expect(screen.queryByTestId('datalake-converge-policy-btn-mine')).toBeNull();
  });

  it('hides the action when the lake is already converged', async () => {
    useGetDataLakes.mockReturnValue({ data: [mineLake], isLoading: false });
    useLakeConvergencePlan.mockReturnValue(plan({ convergeableCount: 0, waveSize: 0 }) as never);
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));

    await openMore(user, 'mine');
    expect(screen.queryByTestId('datalake-converge-policy-btn-mine')).toBeNull();
  });

  // A reader of someone else's lake must not be offered a repair the server would refuse.
  it('hides the action on a lake the caller cannot rebuild', async () => {
    useGetDataLakes.mockReturnValue({ data: [theirsLake], isLoading: false });
    useLakeConvergencePlan.mockReturnValue(plan() as never);
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-theirs'));

    expect(screen.queryByTestId('datalake-more-btn-theirs')).toBeNull();
    expect(screen.queryByTestId('datalake-converge-policy-btn-theirs')).toBeNull();
  });

  it('opens the guard dialog instead of running when the change is bulk, and sends nothing yet', async () => {
    useGetDataLakes.mockReturnValue({ data: [mineLake], isLoading: false });
    useLakeConvergencePlan.mockReturnValue(
      plan({ requiresConfirmation: true, changeShare: 0.9, convergeableCount: 36 }) as never
    );
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));
    await openMore(user, 'mine');
    await user.click(screen.getByTestId('datalake-converge-policy-btn-mine'));

    expect(convergeMutate).not.toHaveBeenCalled();
    expect(screen.getByTestId('datalake-converge-confirm')).toHaveTextContent('90%');
  });

  it('sends confirm only from the dialog that showed the share', async () => {
    useGetDataLakes.mockReturnValue({ data: [mineLake], isLoading: false });
    useLakeConvergencePlan.mockReturnValue(
      plan({ requiresConfirmation: true, changeShare: 0.9, convergeableCount: 36 }) as never
    );
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));
    await openMore(user, 'mine');
    await user.click(screen.getByTestId('datalake-converge-policy-btn-mine'));
    await user.click(screen.getByTestId('datalake-converge-confirm-btn'));

    expect(convergeMutate).toHaveBeenCalledWith({ confirm: true }, expect.anything());
  });

  // Verified live on a preview: a lake whose entire remaining drift is cross-lake conflicted reports
  // convergeableCount 1 and a wave of 0. Labelling the action with the former gives a button that
  // repairs nothing on every click, forever, and says nothing about why.
  it('offers no action when every remaining off-policy file is blocked, and explains why instead', async () => {
    useGetDataLakes.mockReturnValue({ data: [mineLake], isLoading: false });
    useLakeConvergencePlan.mockReturnValue(
      plan({ convergeableCount: 1, waveSize: 0, crossLakeConflictCount: 1 }) as never
    );
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));

    await openMore(user, 'mine');
    expect(screen.queryByTestId('datalake-converge-policy-btn-mine')).toBeNull();
    expect(screen.getByTestId('datalake-converge-blocked-chip-mine')).toHaveTextContent('1 blocked by another lake');
  });

  it('labels the action with what a run would actually repair, not whole-lake drift', async () => {
    useGetDataLakes.mockReturnValue({ data: [mineLake], isLoading: false });
    useLakeConvergencePlan.mockReturnValue(
      plan({ convergeableCount: 9, waveSize: 4, crossLakeConflictCount: 5 }) as never
    );
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));

    await openMore(user, 'mine');
    expect(screen.getByTestId('datalake-converge-policy-btn-mine')).toHaveTextContent('Converge to policy (4)');
  });

  it('names the excluded cross-lake members in the dialog rather than silently dropping them', async () => {
    useGetDataLakes.mockReturnValue({ data: [mineLake], isLoading: false });
    useLakeConvergencePlan.mockReturnValue(
      plan({ requiresConfirmation: true, changeShare: 0.9, convergeableCount: 36, crossLakeConflictCount: 4 }) as never
    );
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-manager-lake-mine'));
    await openMore(user, 'mine');
    await user.click(screen.getByTestId('datalake-converge-policy-btn-mine'));

    expect(screen.getByTestId('datalake-converge-confirm')).toHaveTextContent(
      '4 file(s) are excluded because another data lake requires a different passage target'
    );
  });
});

describe('DataLakeManagerPanel - needs-attention section', () => {
  /** A lake stranded mid-lifecycle, as GET /api/data-lakes/transitional serves it. `retryAction`
   *  is resolved server-side, so the fixture states it rather than deriving it from the status -
   *  which is the point: for 'restoring' the two differ per axis. */
  const strandedLake = (status: string, id = 'stuck', retryAction?: string) => ({
    id,
    name: `Stuck ${id}`,
    slug: id,
    fileTagPrefix: 'st:',
    status,
    updatedAt: new Date('2026-01-01T00:00:00.000Z').toISOString(),
    retryAction,
  });

  it('renders no section at all when nothing is stranded', () => {
    useGetTransitionalDataLakes.mockReturnValue({ data: [] });
    renderPanel();
    // Absent, not an empty "No files" header like Archived/Deleted: on a healthy install this
    // section is not part of the app's furniture.
    expect(screen.queryByTestId('datalake-transitional-section')).not.toBeInTheDocument();
  });

  it('renders no section while the list is still in flight', () => {
    useGetTransitionalDataLakes.mockReturnValue({ data: undefined });
    renderPanel();
    expect(screen.queryByTestId('datalake-transitional-section')).not.toBeInTheDocument();
  });

  it('shows a stranded lake with the status it is stuck in', () => {
    useGetTransitionalDataLakes.mockReturnValue({ data: [strandedLake('archiving', 'stuck', 'archive')] });
    renderPanel();

    expect(screen.getByTestId('datalake-transitional-section')).toBeInTheDocument();
    expect(screen.getByTestId('datalake-transitional-section-toggle')).toHaveTextContent('Needs attention');
    // The status is the row's whole point: without it the reader cannot tell what Retry will do.
    expect(screen.getByTestId('datalake-transitional-status-stuck')).toHaveTextContent('archiving');
  });

  // The service deliberately lists a lake whose `updatedAt` it could not parse (an absent
  // timestamp proves nothing about being busy), so the tooltip must not then advertise the gap.
  it('drops the since clause for a lake with an unparseable timestamp', async () => {
    useGetTransitionalDataLakes.mockReturnValue({
      data: [{ ...strandedLake('archiving', 'stuck', 'archive'), updatedAt: undefined }],
    });
    const user = userEvent.setup();
    renderPanel();

    await user.hover(screen.getByTestId('datalake-transitional-status-stuck'));
    expect(await screen.findByText("In 'archiving'")).toBeInTheDocument();
    expect(screen.queryByText(/Invalid Date/)).not.toBeInTheDocument();
  });

  it('retries with the action the row carries, not one derived from the status', async () => {
    useGetTransitionalDataLakes.mockReturnValue({ data: [strandedLake('deleting', 'stuck', 'delete')] });
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-transitional-section-menu-btn-stuck'));
    const retry = screen.getByTestId('datalake-retry-btn-stuck');
    // The action is named on the item, not left as a bare "Retry" - the reader is about to re-run
    // a lifecycle operation and must see which one.
    expect(retry).toHaveTextContent('Retry delete');
    await user.click(retry);

    expect(retryMutate).toHaveBeenCalledWith({ id: 'stuck', action: 'delete' });
  });

  // 'restoring' is held by both reversal axes, so the row must post whatever the server resolved -
  // a client that mapped the status to a fixed action would send an archive-axis lake through the
  // delete-axis recovery, which strands it past any UI path back.
  it.each([
    ['unarchive', 'Retry unarchive'],
    ['restore', 'Retry restore'],
  ])('posts %s for a restoring row the server resolved that way', async (action, label) => {
    useGetTransitionalDataLakes.mockReturnValue({ data: [strandedLake('restoring', 'stuck', action)] });
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-transitional-section-menu-btn-stuck'));
    expect(screen.getByTestId('datalake-retry-btn-stuck')).toHaveTextContent(label);
    await user.click(screen.getByTestId('datalake-retry-btn-stuck'));
    expect(retryMutate).toHaveBeenCalledWith({ id: 'stuck', action });
  });

  it('lists a restoring lake the server could not resolve an axis for, read-only', () => {
    useGetTransitionalDataLakes.mockReturnValue({ data: [strandedLake('restoring')] });
    renderPanel();

    expect(screen.getByTestId('datalake-transitional-status-stuck')).toHaveTextContent('restoring');
    expect(screen.queryByTestId('datalake-retry-btn-stuck')).not.toBeInTheDocument();
    expect(screen.queryByTestId('datalake-transitional-section-menu-btn-stuck')).not.toBeInTheDocument();
  });

  it('lists a purging lake read-only, with no retry and no dead menu trigger', () => {
    useGetTransitionalDataLakes.mockReturnValue({ data: [strandedLake('purging')] });
    renderPanel();

    expect(screen.getByTestId('datalake-transitional-status-stuck')).toHaveTextContent('purging');
    // A purge is already accepted and its sweep irreversible, so there is nothing to retry - and
    // the row must not offer a menu trigger that would open empty.
    expect(screen.queryByTestId('datalake-retry-btn-stuck')).not.toBeInTheDocument();
    expect(screen.queryByTestId('datalake-transitional-section-menu-btn-stuck')).not.toBeInTheDocument();
  });

  it('keeps the retryable rows actionable when a purging lake is listed beside them', async () => {
    useGetTransitionalDataLakes.mockReturnValue({
      data: [strandedLake('purging', 'purger'), strandedLake('archiving', 'archiver', 'archive')],
    });
    const user = userEvent.setup();
    renderPanel();

    expect(screen.queryByTestId('datalake-transitional-section-menu-btn-purger')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('datalake-transitional-section-menu-btn-archiver'));
    await user.click(screen.getByTestId('datalake-retry-btn-archiver'));
    expect(retryMutate).toHaveBeenCalledWith({ id: 'archiver', action: 'archive' });
  });

  // The section gates on non-empty, and the sidebar search narrows it: gating on the unfiltered
  // list would render a header with an empty body and no empty-state label.
  it('drops the whole section when the search matches no stranded lake', async () => {
    useGetTransitionalDataLakes.mockReturnValue({ data: [strandedLake('archiving', 'stuck', 'archive')] });
    const user = userEvent.setup();
    renderPanel();
    expect(screen.getByTestId('datalake-transitional-section')).toBeInTheDocument();

    await user.type(screen.getByTestId('datalake-manager-search').querySelector('input')!, 'zzz');
    expect(screen.queryByTestId('datalake-transitional-section')).not.toBeInTheDocument();
  });
});

describe('DataLakeManagerPanel - failed GitHub connect', () => {
  it("leaves a listed lake's failure to its banner", () => {
    useDataLakeWizardStore.setState({ gitHubConnectFailure: { lakeId: 'mine', message: 'Cancelled.' } });
    renderPanel();

    expect(toastError).not.toHaveBeenCalled();
    expect(useDataLakeWizardStore.getState().gitHubConnectFailure).toEqual({ lakeId: 'mine', message: 'Cancelled.' });
  });

  it('toasts the reason for a lake that is no longer in the list', () => {
    useDataLakeWizardStore.setState({ gitHubConnectFailure: { lakeId: 'gone', message: 'The lake was archived.' } });
    renderPanel();

    expect(toastError).toHaveBeenCalledWith('The lake was archived.');
    expect(useDataLakeWizardStore.getState().gitHubConnectFailure).toBeNull();
  });

  it('waits for the lake list before deciding', () => {
    useGetDataLakes.mockReturnValue({ data: undefined as unknown as unknown[], isLoading: true });
    useDataLakeWizardStore.setState({ gitHubConnectFailure: { lakeId: 'mine', message: 'Cancelled.' } });
    renderPanel();

    expect(toastError).not.toHaveBeenCalled();
    expect(useDataLakeWizardStore.getState().gitHubConnectFailure).not.toBeNull();
  });
});
