import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
// The link needs a router context these tests do not mount; lakePage/OpenLakePageLink.test.tsx covers it.
vi.mock('@client/app/components/DataLakeWizard/lakePage/OpenLakePageLink', () => ({
  default: ({ testId }: { testId: string }) => <a data-testid={testId}>Open page</a>,
}));
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { toast } from 'sonner';
import { LakeInfoPanel } from './LakeInfoPanel';
import DriveConnectAction from '../steps/DriveConnectAction';
import { DATA_LAKES, REBUILD_PENDING_STALE_MS } from '@bike4mind/common';
import type { ManagerLake } from './shared';
import type { LakeDriveConnection } from '@client/app/hooks/data/googleDrive';

const sourceCard = vi.hoisted(() => ({
  renderDrive: false,
  connection: null as LakeDriveConnection | null,
  disconnect: vi.fn(),
}));

// Share the Drive response between the status chip and the real source panel without query providers.
vi.mock('@client/app/hooks/data/googleDrive', () => ({
  useLakeDriveConnection: () => ({ data: sourceCard.connection, isError: false, isLoading: false }),
  useLakeDriveCanManage: () => ({ data: true }),
  useDisconnectLakeDrive: () => ({ mutate: sourceCard.disconnect, isPending: false }),
}));
// The GitHub chip reads the flag cache and its own query; it has its own suite (LakeGitHubStatusChip.test.tsx).
vi.mock('@client/app/components/datalake/LakeGitHubStatusChip', () => ({ default: () => null }));
// The sync-time line has its own suite (LakeSyncStatus.test.tsx).
vi.mock('@client/app/components/datalake/LakeSyncStatus', () => ({
  default: () => <span data-testid="lake-sync-status-stub" />,
}));
vi.mock('@client/app/components/datalake/LakeSkippedFilesChip', () => ({ default: () => null }));
vi.mock('./FinishSourceConnectBanner', () => ({ default: () => null }));
// Render the real Drive panel for selection-lifecycle coverage; other tests only need the mount gate.
vi.mock('../steps/LakeSourceConnectActions', () => ({
  default: ({ lake }: { lake: { id: string } }) =>
    sourceCard.renderDrive ? (
      <DriveConnectAction lake={lake} />
    ) : (
      <span data-testid="lake-source-connect-actions-stub" />
    ),
}));
vi.mock('@client/app/hooks/data/useLakeDriveFolderConnect', () => ({
  useLakeDriveFolderConnect: () => ({
    openFolderPicker: vi.fn(),
    resync: vi.fn(),
    reconnect: vi.fn(),
    isPicking: false,
    isCheckingGrant: false,
    isConnecting: false,
  }),
}));

// "Start chat" pulls in SessionsContext/react-router/react-query transitively - irrelevant to this
// suite (build/rebuild + state chips + purge), so stub it to a no-op, same as DataLakeManagerPanel's suite.
const startChat = vi.fn();
vi.mock('@client/app/hooks/useStartChatWithLake', () => ({
  default: () => startChat,
}));

const promoteMutate = vi.fn();
const promoteMutateAsync = vi.fn();
const promotePending = vi.fn(() => false);
const rechunkPending = vi.fn(() => false);
const demoteMutate = vi.fn();
const deleteMutate = vi.fn();
const buildMutate = vi.fn();
const purgeMutate = vi.fn((_?: undefined, opts?: { onSuccess?: () => void }) => opts?.onSuccess?.());
const buildPending = vi.fn(() => false);
const purgePending = vi.fn(() => false);
// Capture the lake id each mutation hook was constructed with, since mutate() itself takes no
// id argument - the id is closed over by the hook, not passed at call time (see useBuildLakeMemory
// / usePurgeLakeMemory in dataLakes.ts).
const buildHookSpy = vi.fn();
const purgeHookSpy = vi.fn();

type LakeMemoryHealthMock =
  | {
      state: string;
      // The strict half of `state === 'building'`: a live extraction lease. `building` also covers a
      // PARKED continuation cursor, which nothing will move on its own - so only `running` may drive
      // "wait", and the two cases want opposite affordances (see the pair of tests below).
      running?: boolean;
      factCount: number;
      sourceDocumentCount: number;
      lastBuiltAt: string | null;
      memberCount: number;
    }
  | undefined;
const useGetLakeMemoryHealth = vi.fn<() => { data: LakeMemoryHealthMock }>(() => ({ data: undefined }));

// The rebuild door's two selectors share one mutation hook, so the panel's only record of WHICH
// door an owner opened is the argument it passes - which is what these capture.
const rechunkMutate = vi.fn();
type RebuildStatusMock =
  | {
      underChunkedCount: number;
      failedCount: number;
      rebuildingCount?: number;
      staleEmbeddingSpaceCount: number | null;
      // Optional here on purpose: the cases that omit it are the ones that must stay silent.
      embeddingSpaceResolved?: boolean | null;
    }
  | undefined;
const useUnderChunkedCount = vi.fn<() => { data: RebuildStatusMock }>(() => ({ data: undefined }));

const unfollowMutate = vi.hoisted(() => vi.fn());
vi.mock('@client/app/hooks/data/dataLakes', () => {
  const mutation = () => ({ mutate: vi.fn(), isPending: false });
  return {
    useArchiveDataLake: mutation,
    usePermanentDeleteDataLake: () => ({ mutate: deleteMutate, isPending: false }),
    usePromoteDataLake: () => ({ mutate: promoteMutate, mutateAsync: promoteMutateAsync, isPending: promotePending() }),
    useDemoteDataLake: () => ({ mutate: demoteMutate, isPending: false }),
    useUnderChunkedCount: (...args: unknown[]) => useUnderChunkedCount(...(args as [])),
    useRechunkDataLake: () => ({ mutate: rechunkMutate, isPending: rechunkPending() }),
    useLakeConvergencePlan: () => ({ data: undefined }),
    useConvergeDataLake: mutation,
    useGetDataLakeHealth: () => ({ data: undefined, isLoading: false }),
    // Read by DuplicateAdmissionsChip, which this panel renders unconditionally. A factory mock
    // replaces the whole module, so an unlisted export is `undefined` and every render here throws.
    // Undefined data leaves the chip with no open groups, so it renders null and stays out of the way.
    useGetLakeMembershipDuplicates: () => ({ data: undefined, isLoading: false }),
    // Same for LakeFindingsChip: it renders a neutral chip either way, so no findings just means
    // no open-count badge.
    useDataLakeFindings: () => ({ data: undefined, isLoading: false, error: null, isForbidden: false }),
    useScanDataLakeFindings: mutation,
    useGetLakeMemoryHealth: (...args: unknown[]) => useGetLakeMemoryHealth(...(args as [])),
    useBuildLakeMemory: (id: string | null) => {
      buildHookSpy(id);
      return { mutate: buildMutate, isPending: buildPending() };
    },
    useFollowDataLake: () => ({ mutate: vi.fn(), isPending: false }),
    useUnfollowDataLake: () => ({ mutate: unfollowMutate, isPending: false }),
    usePurgeLakeMemory: (id: string | null) => {
      purgeHookSpy(id);
      return { mutate: purgeMutate, isPending: purgePending() };
    },
  };
});

const appTheme = extendTheme({ ...getThemeConfig() });
const Wrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const baseLake: ManagerLake = {
  id: 'lake-1',
  name: 'Test Lake',
  slug: 'test-lake',
  description: 'desc',
  fileTagPrefix: 'lk',
  requiredUserTag: '',
  organizationId: '',
  isPublic: false,
  canManage: true,
  canRebuild: true,
  canManageMemory: true,
  isOwn: true,
} as ManagerLake;

const noopProps = {
  fileCount: undefined,
  armCounts: undefined,
  taxonomyBatch: undefined,
  onOpenSettings: vi.fn(),
  onOpenResearch: vi.fn(),
  onReviewProposals: vi.fn(),
  onOpenAccess: vi.fn(),
  onOpenFallbackSettings: vi.fn(),
  onReviewTaxonomy: vi.fn(),
  onArchived: vi.fn(),
  onDeleted: vi.fn(),
};

const renderPanel = (lake: ManagerLake = baseLake) =>
  render(
    <Wrapper>
      <LakeInfoPanel lake={lake} {...noopProps} />
    </Wrapper>
  );

// Lifecycle and maintenance actions live in the More menu, which mounts its items only while open.
const openMore = async (user: ReturnType<typeof userEvent.setup>, id = 'lake-1') => {
  await user.click(screen.getByTestId(`datalake-more-btn-${id}`));
};

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  sourceCard.renderDrive = false;
  sourceCard.connection = null;
  sourceCard.disconnect.mockReset();
  useGetLakeMemoryHealth.mockReset();
  useGetLakeMemoryHealth.mockReturnValue({ data: undefined });
  useUnderChunkedCount.mockReset();
  useUnderChunkedCount.mockReturnValue({ data: undefined });
  rechunkMutate.mockClear();
  promoteMutate.mockClear();
  promoteMutateAsync.mockReset();
  promotePending.mockReset();
  rechunkPending.mockReset();
  rechunkPending.mockReturnValue(false);
  promotePending.mockReturnValue(false);
  promoteMutateAsync.mockResolvedValue(undefined);
  startChat.mockReset();
  startChat.mockResolvedValue(undefined);
  demoteMutate.mockClear();
  deleteMutate.mockClear();
  buildMutate.mockClear();
  purgeMutate.mockClear();
  buildPending.mockReset();
  buildPending.mockReturnValue(false);
  purgePending.mockReset();
  purgePending.mockReturnValue(false);
  buildHookSpy.mockClear();
  purgeHookSpy.mockClear();
});

describe('LakeInfoPanel - file count scope qualifier', () => {
  const renderWithCount = (isCreator: boolean) =>
    render(
      <Wrapper>
        <LakeInfoPanel lake={{ ...baseLake, isCreator } as ManagerLake} {...noopProps} fileCount={3} />
      </Wrapper>
    );

  it("shows no qualifier to the lake's creator", () => {
    renderWithCount(true);
    expect(screen.getByTestId('datalake-manager-filecount-chip-lake-1')).toHaveTextContent(/^3 files$/);
  });

  it("tells a non-creator the count is in the creator's view", () => {
    renderWithCount(false);
    expect(screen.getByTestId('datalake-manager-filecount-chip-lake-1')).toHaveTextContent("3 files (creator's view)");
  });
});

describe('LakeInfoPanel - header title', () => {
  // jsdom has no layout, so this pins the structure: a title sharing the flex row with the
  // non-shrinking action buttons is what collapsed it to zero width.
  it('renders a long lake name in full, outside the action-button row', () => {
    const name = 'Help Center Knowledge Base for Enterprise Customer Support';
    render(
      <Wrapper>
        <LakeInfoPanel lake={{ ...baseLake, name } as ManagerLake} {...noopProps} />
      </Wrapper>
    );
    const title = screen.getByTestId('datalake-manager-title-lake-1');
    expect(title).toHaveTextContent(name);
    const startChat = screen.getByTestId('datalake-startchat-btn-lake-1');
    expect(title.parentElement).not.toBe(startChat.parentElement);
  });
});

describe('LakeInfoPanel - source card', () => {
  it('keeps a disconnect confirmation on refresh but resets it when another lake is selected', async () => {
    sourceCard.renderDrive = true;
    sourceCard.connection = {
      id: 'drive-1',
      driveFolderId: 'folder-1',
      folderName: 'Documents',
      status: 'connected',
      syncStale: false,
      enabled: true,
      lastError: null,
      lastUsedAt: null,
      connectedAt: null,
      lastPolledAt: null,
      syncSchedule: { mode: 'manual' },
      fileCount: 3,
      disconnecting: false,
      disconnectStalled: false,
    };
    const lake = { ...baseLake, organizationId: 'org-1', canManage: true };
    const user = userEvent.setup();
    const { rerender } = renderPanel(lake);

    await user.click(screen.getByTestId('drive-disconnect-btn'));
    expect(sourceCard.disconnect).not.toHaveBeenCalled();
    rerender(
      <Wrapper>
        <LakeInfoPanel lake={{ ...lake, name: 'Renamed lake' }} {...noopProps} />
      </Wrapper>
    );
    expect(screen.getByTestId('drive-disconnect-confirm-btn')).toBeInTheDocument();

    sourceCard.connection = { ...sourceCard.connection, id: 'drive-2', driveFolderId: 'folder-2' };
    rerender(
      <Wrapper>
        <LakeInfoPanel lake={{ ...lake, id: 'lake-2' }} {...noopProps} />
      </Wrapper>
    );
    expect(screen.queryByTestId('drive-disconnect-confirm-btn')).not.toBeInTheDocument();
    expect(sourceCard.disconnect).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('drive-disconnect-btn'));
    await user.click(screen.getByTestId('drive-disconnect-confirm-btn'));
    expect(sourceCard.disconnect).toHaveBeenCalledWith('lake-2', expect.anything());
  });

  it('mounts the source card for the manager of an org lake', () => {
    renderPanel({ ...baseLake, organizationId: 'org-1', canManage: true } as ManagerLake);
    expect(screen.getByTestId('datalake-selected-lake-source')).toContainElement(
      screen.getByTestId('lake-source-connect-actions-stub')
    );
  });

  it('mounts the source card for the creator of a personal lake', () => {
    renderPanel({ ...baseLake, organizationId: '', isCreator: true } as ManagerLake);
    expect(screen.getByTestId('datalake-selected-lake-source')).toContainElement(
      screen.getByTestId('lake-source-connect-actions-stub')
    );
  });

  it('omits the source card for an org lake the caller cannot manage', () => {
    renderPanel({ ...baseLake, organizationId: 'org-1', canManage: false } as ManagerLake);
    expect(screen.queryByTestId('datalake-selected-lake-source')).not.toBeInTheDocument();
  });

  it('omits the source card for a personal lake the caller did not create', () => {
    renderPanel({ ...baseLake, organizationId: '', isCreator: false } as ManagerLake);
    expect(screen.queryByTestId('datalake-selected-lake-source')).not.toBeInTheDocument();
  });
});

describe('LakeInfoPanel - lake memory build/rebuild', () => {
  it('shows "Build memory" and calls the build mutation for a never-built lake', async () => {
    useGetLakeMemoryHealth.mockReturnValue({
      data: { state: 'never-built', factCount: 0, sourceDocumentCount: 0, lastBuiltAt: null, memberCount: 0 },
    });
    const user = userEvent.setup();
    renderPanel();

    const btn = screen.getByTestId('datalake-build-memory-btn-lake-1');
    expect(btn).toHaveTextContent('Build memory');
    await user.click(btn);
    expect(buildMutate).toHaveBeenCalled();
    // The build mutation itself is scoped to this lake at hook-construction time, not passed
    // per-call (see useBuildLakeMemory(dataLakeId) in dataLakes.ts).
    expect(buildHookSpy).toHaveBeenCalledWith('lake-1');
  });

  it('shows "Rebuild memory" wording for a stale (already-built) lake', () => {
    useGetLakeMemoryHealth.mockReturnValue({
      data: {
        state: 'stale',
        factCount: 12,
        sourceDocumentCount: 3,
        lastBuiltAt: '2026-01-01T00:00:00.000Z',
        memberCount: 5,
      },
    });
    renderPanel();

    expect(screen.getByTestId('datalake-build-memory-btn-lake-1')).toHaveTextContent('Rebuild memory');
  });

  it('hides the build button and shows the "Building..." chip while a run actually holds the lease', () => {
    useGetLakeMemoryHealth.mockReturnValue({
      data: {
        state: 'building',
        running: true,
        factCount: 0,
        sourceDocumentCount: 0,
        lastBuiltAt: null,
        memberCount: 0,
      },
    });
    renderPanel();

    expect(screen.queryByTestId('datalake-build-memory-btn-lake-1')).not.toBeInTheDocument();
    expect(screen.getByTestId('datalake-memory-building-chip-lake-1')).toHaveTextContent('Building memory');
  });

  it('offers a build again for a run that stopped part-way, instead of "Building..." forever', () => {
    // `building` with NO live lease means a continuation cursor was parked and its chain is gone -
    // the platform flag went off mid-chain, the lake opted out, or the slice ceiling was hit. Nothing
    // will move that on its own, so showing "Building..." is a dead end the manager cannot leave.
    // This is the pairing the `running` split exists for, and it is why the chip may not read
    // `state === 'building'`.
    useGetLakeMemoryHealth.mockReturnValue({
      data: {
        state: 'building',
        running: false,
        factCount: 0,
        sourceDocumentCount: 0,
        lastBuiltAt: null,
        memberCount: 0,
      },
    });
    renderPanel();

    expect(screen.queryByTestId('datalake-memory-building-chip-lake-1')).not.toBeInTheDocument();
    expect(screen.getByTestId('datalake-build-memory-btn-lake-1')).toHaveTextContent('Build memory');
  });

  it('offers no build button for a "current" (up to date) lake, only the state chip', () => {
    useGetLakeMemoryHealth.mockReturnValue({
      data: {
        state: 'current',
        factCount: 8,
        sourceDocumentCount: 2,
        lastBuiltAt: '2026-01-01T00:00:00.000Z',
        memberCount: 4,
      },
    });
    renderPanel();

    expect(screen.queryByTestId('datalake-build-memory-btn-lake-1')).not.toBeInTheDocument();
    expect(screen.getByTestId('datalake-memory-state-chip-lake-1')).toHaveTextContent('8 fact(s)');
  });
});

describe('LakeInfoPanel - lake memory state visibility', () => {
  it('shows the platform-off chip alongside the state chip, with no build button, when the platform gate is off', () => {
    useGetLakeMemoryHealth.mockReturnValue({
      data: { state: 'platform-off', factCount: 0, sourceDocumentCount: 0, lastBuiltAt: null, memberCount: 0 },
    });
    renderPanel();

    expect(screen.getByTestId('datalake-memory-platform-off-chip-lake-1')).toHaveTextContent('off platform-wide');
    // The state chip is only hidden for 'lake-off' - 'platform-off' still shows it alongside the
    // dedicated platform-off chip.
    expect(screen.getByTestId('datalake-memory-state-chip-lake-1')).toBeInTheDocument();
    expect(screen.queryByTestId('datalake-build-memory-btn-lake-1')).not.toBeInTheDocument();
  });

  it('does not show the platform-off chip when the platform gate is on', () => {
    useGetLakeMemoryHealth.mockReturnValue({
      data: { state: 'current', factCount: 8, sourceDocumentCount: 2, lastBuiltAt: null, memberCount: 4 },
    });
    renderPanel();

    expect(screen.queryByTestId('datalake-memory-platform-off-chip-lake-1')).not.toBeInTheDocument();
  });

  it('hides the state chip entirely when the lake itself has memory off ("lake-off")', () => {
    useGetLakeMemoryHealth.mockReturnValue({
      data: { state: 'lake-off', factCount: 0, sourceDocumentCount: 0, lastBuiltAt: null, memberCount: 0 },
    });
    renderPanel();

    expect(screen.queryByTestId('datalake-memory-state-chip-lake-1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('datalake-memory-platform-off-chip-lake-1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('datalake-build-memory-btn-lake-1')).not.toBeInTheDocument();
  });

  it('renders no lake-memory affordances at all for a caller who cannot manage the lake', () => {
    useGetLakeMemoryHealth.mockReturnValue({
      data: { state: 'current', factCount: 8, sourceDocumentCount: 2, lastBuiltAt: null, memberCount: 4 },
    });
    renderPanel({ ...baseLake, canManage: false });

    expect(screen.queryByTestId('datalake-memory-state-chip-lake-1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('datalake-build-memory-btn-lake-1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('datalake-purge-memory-btn-lake-1')).not.toBeInTheDocument();
  });
});

describe('LakeInfoPanel - erase memory (purge)', () => {
  it('is absent for a lake with no existing memory profile (factCount 0)', () => {
    useGetLakeMemoryHealth.mockReturnValue({
      data: { state: 'never-built', factCount: 0, sourceDocumentCount: 0, lastBuiltAt: null, memberCount: 0 },
    });
    renderPanel();

    expect(screen.queryByTestId('datalake-purge-memory-btn-lake-1')).not.toBeInTheDocument();
  });

  /**
   * The erase door is narrower than the panel that hosts it. `canManage` admits a curator and an
   * org-admin who can edit the lake's settings; a crypto-shred is irreversible and destroys facts
   * derived from other people's documents, so the API restricts it to the effective owner (or a
   * superuser). Rendering the button off `canManage` offered it to callers the API answers 403 to.
   */
  it('is absent for a manager who may configure the lake but not shred its memory', () => {
    useGetLakeMemoryHealth.mockReturnValue({
      data: { state: 'current', factCount: 8, sourceDocumentCount: 2, lastBuiltAt: null, memberCount: 4 },
    });
    renderPanel({ ...baseLake, canManageMemory: false });

    // The rest of the panel is unaffected: they still see the state and, when stale, the build door.
    expect(screen.getByTestId('datalake-memory-state-chip-lake-1')).toBeInTheDocument();
    expect(screen.queryByTestId('datalake-purge-memory-btn-lake-1')).not.toBeInTheDocument();
  });

  it('opens a confirm dialog on click and only purges after confirming, not on the initial click', async () => {
    useGetLakeMemoryHealth.mockReturnValue({
      data: { state: 'current', factCount: 8, sourceDocumentCount: 2, lastBuiltAt: null, memberCount: 4 },
    });
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-purge-memory-btn-lake-1'));
    expect(screen.getByTestId('datalake-purge-memory-confirm')).toBeInTheDocument();
    // Not sent yet - only opened the dialog.
    expect(purgeMutate).not.toHaveBeenCalled();

    await user.click(screen.getByTestId('datalake-purge-memory-confirm-btn'));
    expect(purgeMutate).toHaveBeenCalled();
    // Scoped to this lake at hook-construction time (see usePurgeLakeMemory(dataLakeId)).
    expect(purgeHookSpy).toHaveBeenCalledWith('lake-1');
  });

  it('can be dismissed (Escape) without calling the purge mutation', async () => {
    useGetLakeMemoryHealth.mockReturnValue({
      data: { state: 'current', factCount: 8, sourceDocumentCount: 2, lastBuiltAt: null, memberCount: 4 },
    });
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-purge-memory-btn-lake-1'));
    expect(screen.getByTestId('datalake-purge-memory-confirm')).toBeInTheDocument();

    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('datalake-purge-memory-confirm')).not.toBeInTheDocument();
    expect(purgeMutate).not.toHaveBeenCalled();
  });
});

/**
 * The re-embed door. This is the one lake defect with no symptom an owner can see: retrieval
 * withholds a file embedded in a previous space wholesale rather than ranking it badly, so search
 * looks healthy and simply omits part of the corpus. The affordance below is the only thing that
 * tells anyone it happened - which is why its visibility rule is tested rather than eyeballed.
 */
describe('LakeInfoPanel - re-embed for search', () => {
  const REEMBED = 'datalake-reembed-space-btn-lake-1';

  it('offers the door with its count, and names the stale-space selector when clicked', async () => {
    useUnderChunkedCount.mockReturnValue({
      data: { underChunkedCount: 0, failedCount: 0, staleEmbeddingSpaceCount: 4 },
    });
    const user = userEvent.setup();
    renderPanel();
    await openMore(user);

    expect(screen.getByTestId(REEMBED)).toHaveTextContent('Re-embed for search (4)');

    await user.click(screen.getByTestId(REEMBED));
    // The selector IS the whole difference between this door and Rebuild passages - they share the
    // route, the reset and the mutation hook, so an omitted `select` silently runs the wrong wave.
    expect(rechunkMutate).toHaveBeenCalledWith({ select: 'stale-embedding-space' });
  });

  it('stays hidden when every member is already in the current space', async () => {
    useUnderChunkedCount.mockReturnValue({
      data: { underChunkedCount: 2, failedCount: 1, staleEmbeddingSpaceCount: 0 },
    });
    renderPanel();
    await openMore(userEvent.setup());
    expect(screen.queryByTestId(REEMBED)).not.toBeInTheDocument();
  });

  it('stays hidden when the server could not resolve an embedding space', async () => {
    // null is not a backlog. It covers a deployment with no usable embedding model AND a rolling
    // deploy against a server predating the field, and offering a re-embed in either case would
    // point owners at a wave with no space to land in.
    useUnderChunkedCount.mockReturnValue({
      data: { underChunkedCount: 0, failedCount: 0, staleEmbeddingSpaceCount: null },
    });
    renderPanel();
    await openMore(userEvent.setup());
    expect(screen.queryByTestId(REEMBED)).not.toBeInTheDocument();
  });

  it('stays hidden before the status has loaded', async () => {
    renderPanel();
    await openMore(userEvent.setup());
    expect(screen.queryByTestId(REEMBED)).not.toBeInTheDocument();
  });

  it('stays hidden for a member who cannot rebuild the lake', async () => {
    useUnderChunkedCount.mockReturnValue({
      data: { underChunkedCount: 0, failedCount: 0, staleEmbeddingSpaceCount: 4 },
    });
    renderPanel({ ...baseLake, canRebuild: false });
    await openMore(userEvent.setup());
    expect(screen.queryByTestId(REEMBED)).not.toBeInTheDocument();
  });
});

// A reset file has no passages and no error until its rebuild commits or finally fails, so the
// under-chunked and failed chips are both silent for it.
describe('LakeInfoPanel - files mid-rebuild', () => {
  const REBUILDING = 'datalake-manager-rebuilding-chip-lake-1';

  it('shows how many files are mid-rebuild when nothing else is outstanding', () => {
    useUnderChunkedCount.mockReturnValue({
      data: { underChunkedCount: 0, failedCount: 0, rebuildingCount: 1, staleEmbeddingSpaceCount: 0 },
    });
    renderPanel();
    expect(screen.getByTestId(REBUILDING)).toHaveTextContent('1 rebuilding');
  });

  it('names the stale window the rebuild door re-offers a stranded file after', async () => {
    useUnderChunkedCount.mockReturnValue({
      data: { underChunkedCount: 0, failedCount: 0, rebuildingCount: 1, staleEmbeddingSpaceCount: 0 },
    });
    const user = userEvent.setup();
    renderPanel();
    await user.hover(screen.getByTestId(REBUILDING));
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      `within ${REBUILD_PENDING_STALE_MS / 3_600_000} hours`
    );
  });

  it('stays hidden when the server does not report the count', () => {
    useUnderChunkedCount.mockReturnValue({
      data: { underChunkedCount: 0, failedCount: 0, staleEmbeddingSpaceCount: 0 },
    });
    renderPanel();
    expect(screen.queryByTestId(REBUILDING)).not.toBeInTheDocument();
  });

  it('stays hidden for a caller who can neither rebuild nor manage the lake', () => {
    // The same gate the sibling "to rebuild" and "failed" chips carry: the panel is reachable by a
    // member who can do neither, and the count comes from the rebuild-status query, so without the
    // gate they would see progress they cannot act on.
    useUnderChunkedCount.mockReturnValue({
      data: { underChunkedCount: 0, failedCount: 0, rebuildingCount: 3, staleEmbeddingSpaceCount: 0 },
    });
    renderPanel({ ...baseLake, canRebuild: false, canManage: false });
    expect(screen.queryByTestId(REBUILDING)).not.toBeInTheDocument();
  });
});

describe('LakeInfoPanel - unresolvable embedding space', () => {
  const CHIP = 'datalake-embedding-space-unknown-chip-lake-1';

  it('says so when the server reports it could not resolve a space', () => {
    // The only place an owner can learn this. The re-embed button is hidden by the same null count,
    // and the route's 409 naming the remedy is reachable from nowhere else.
    useUnderChunkedCount.mockReturnValue({
      data: {
        underChunkedCount: 0,
        failedCount: 0,
        staleEmbeddingSpaceCount: null,
        embeddingSpaceResolved: false,
      },
    });
    renderPanel();
    expect(screen.getByTestId(CHIP)).toBeInTheDocument();
  });

  it('stays quiet when the server did not answer at all - that is a deploy skew, not a diagnosis', () => {
    useUnderChunkedCount.mockReturnValue({
      data: { underChunkedCount: 0, failedCount: 0, staleEmbeddingSpaceCount: null },
    });
    renderPanel();
    expect(screen.queryByTestId(CHIP)).not.toBeInTheDocument();
  });

  it('stays quiet on a healthy lake', () => {
    useUnderChunkedCount.mockReturnValue({
      data: { underChunkedCount: 0, failedCount: 0, staleEmbeddingSpaceCount: 0, embeddingSpaceResolved: true },
    });
    renderPanel();
    expect(screen.queryByTestId(CHIP)).not.toBeInTheDocument();
  });

  it('stays quiet for a member who cannot rebuild the lake', () => {
    useUnderChunkedCount.mockReturnValue({
      data: {
        underChunkedCount: 0,
        failedCount: 0,
        staleEmbeddingSpaceCount: null,
        embeddingSpaceResolved: false,
      },
    });
    renderPanel({ ...baseLake, canRebuild: false });
    expect(screen.queryByTestId(CHIP)).not.toBeInTheDocument();
  });
});

describe('LakeInfoPanel - publish/draft', () => {
  it('offers Publish for a draft lake, and calls the promote mutation on click', async () => {
    const user = userEvent.setup();
    renderPanel({ ...baseLake, status: 'draft' } as ManagerLake);
    await openMore(user);

    expect(screen.queryByTestId('datalake-demote-btn-lake-1')).not.toBeInTheDocument();
    const btn = screen.getByTestId('datalake-promote-btn-lake-1');
    await user.click(btn);
    expect(promoteMutate).toHaveBeenCalledWith('lake-1');
  });

  it('offers Move to draft for an active lake, and demotes only from the confirm dialog', async () => {
    const user = userEvent.setup();
    renderPanel({ ...baseLake, status: 'active' } as ManagerLake);
    await openMore(user);

    expect(screen.queryByTestId('datalake-promote-btn-lake-1')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('datalake-demote-btn-lake-1'));
    expect(screen.getByTestId('datalake-demote-confirm')).toBeInTheDocument();
    expect(demoteMutate).not.toHaveBeenCalled();

    await user.click(screen.getByTestId('datalake-demote-confirm-btn'));
    expect(demoteMutate).toHaveBeenCalledWith('lake-1', expect.anything());
  });

  it('can dismiss the Move to draft dialog without demoting', async () => {
    const user = userEvent.setup();
    renderPanel({ ...baseLake, status: 'active' } as ManagerLake);
    await openMore(user);

    await user.click(screen.getByTestId('datalake-demote-btn-lake-1'));
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('datalake-demote-confirm')).not.toBeInTheDocument();
    expect(demoteMutate).not.toHaveBeenCalled();
  });

  // A lake written before `status` existed carries none, and retrieval's `status: 'active'`
  // pre-filter excludes it exactly like a draft. promoteDataLake accepts it (activateIfDraft
  // matches `$in: ['draft', null]`), so the panel has to offer the door or that lake can never
  // be published from the UI at all.
  it('offers Publish for a legacy lake that carries no status', async () => {
    const user = userEvent.setup();
    renderPanel({ ...baseLake, status: undefined } as ManagerLake);
    await openMore(user);

    expect(screen.queryByTestId('datalake-demote-btn-lake-1')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('datalake-promote-btn-lake-1'));
    expect(promoteMutate).toHaveBeenCalledWith('lake-1');
  });

  it('offers neither button for a lake in a lifecycle state other than draft/active', async () => {
    renderPanel({ ...baseLake, status: 'archived' } as ManagerLake);
    await openMore(userEvent.setup());

    expect(screen.queryByTestId('datalake-promote-btn-lake-1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('datalake-demote-btn-lake-1')).not.toBeInTheDocument();
  });
});

describe('LakeInfoPanel - origin chip', () => {
  it('shows the Connector-fed chip for a connector-fed lake', () => {
    renderPanel({ ...baseLake, origin: 'connector-fed' } as ManagerLake);

    expect(screen.getByTestId('datalake-origin-chip-lake-1')).toHaveTextContent('Connector-fed');
  });

  it('hides the generated gh- prefix chip on a GitHub connector lake but keeps a typed prefix', () => {
    renderPanel({ ...baseLake, origin: 'connector-fed', fileTagPrefix: 'gh-1a2b3c4d:' } as ManagerLake);
    expect(screen.queryByTestId('datalake-manager-prefix-chip-lake-1')).not.toBeInTheDocument();
    expect(screen.queryByText('gh-1a2b3c4d:')).not.toBeInTheDocument();
  });

  it('keeps the prefix chip on a curated lake whose prefix looks generated', () => {
    renderPanel({ ...baseLake, origin: 'curated', fileTagPrefix: 'gh-1a2b3c4d:' } as ManagerLake);
    expect(screen.getByTestId('datalake-manager-prefix-chip-lake-1')).toHaveTextContent('gh-1a2b3c4d:');
  });

  it('mounts the sync-time line only for a connector-fed lake', () => {
    const { unmount } = renderPanel({ ...baseLake, origin: 'connector-fed' } as ManagerLake);
    expect(screen.getByTestId('lake-sync-status-stub')).toBeInTheDocument();
    unmount();
    renderPanel({ ...baseLake, origin: 'curated' } as ManagerLake);
    expect(screen.queryByTestId('lake-sync-status-stub')).not.toBeInTheDocument();
  });

  it('shows no origin chip for a curated lake', () => {
    renderPanel({ ...baseLake, origin: 'curated' } as ManagerLake);

    expect(screen.queryByTestId('datalake-origin-chip-lake-1')).not.toBeInTheDocument();
  });
});

describe('LakeInfoPanel - delete confirmation', () => {
  it('deletes only from the confirm dialog, and exits the panel on success', async () => {
    deleteMutate.mockImplementationOnce((_id: string, opts?: { onSuccess?: () => void }) => opts?.onSuccess?.());
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-delete-active-btn-lake-1'));
    expect(screen.getByTestId('datalake-delete-confirm')).toBeInTheDocument();
    expect(deleteMutate).not.toHaveBeenCalled();

    await user.click(screen.getByTestId('datalake-delete-confirm-btn'));
    expect(deleteMutate).toHaveBeenCalledWith('lake-1', expect.anything());
    expect(noopProps.onDeleted).toHaveBeenCalled();
  });

  it('can be cancelled without deleting', async () => {
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId('datalake-delete-active-btn-lake-1'));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('datalake-delete-confirm')).not.toBeInTheDocument();
    expect(deleteMutate).not.toHaveBeenCalled();
  });
});

describe('LakeInfoPanel - Start chat on a draft lake', () => {
  const draft = { ...baseLake, status: 'draft' } as ManagerLake;
  const clickStart = async (lake: ManagerLake) => {
    renderPanel(lake);
    await userEvent.click(screen.getByTestId(`datalake-startchat-btn-${lake.id}`));
  };

  it('opens a confirm modal instead of starting the chat', async () => {
    await clickStart(draft);
    expect(screen.getByTestId('datalake-startchat-draft-modal')).toBeInTheDocument();
    expect(startChat).not.toHaveBeenCalled();
  });

  it('treats a user lake with an absent status as a draft', async () => {
    await clickStart({ ...baseLake, status: undefined } as ManagerLake);
    expect(screen.getByTestId('datalake-startchat-draft-modal')).toBeInTheDocument();
    expect(startChat).not.toHaveBeenCalled();
  });

  it('starts directly on a built-in lake (registry id, no status, not manageable)', async () => {
    const id = DATA_LAKES[0].id;
    await clickStart({ ...baseLake, id, status: undefined, canManage: false } as ManagerLake);
    await waitFor(() => expect(startChat).toHaveBeenCalledWith(id));
    expect(screen.queryByTestId('datalake-startchat-draft-modal')).not.toBeInTheDocument();
  });

  it('publishes then starts the chat, in that order', async () => {
    const order: string[] = [];
    promoteMutateAsync.mockImplementation(async () => void order.push('promote'));
    startChat.mockImplementation(async () => void order.push('start'));
    await clickStart(draft);
    await userEvent.click(screen.getByTestId('datalake-startchat-draft-publish-btn'));
    await waitFor(() => expect(startChat).toHaveBeenCalledWith('lake-1'));
    expect(promoteMutateAsync).toHaveBeenCalledWith('lake-1');
    expect(order).toEqual(['promote', 'start']);
    await waitFor(() => expect(screen.queryByTestId('datalake-startchat-draft-modal')).not.toBeInTheDocument());
  });

  it('does not start the chat when publishing fails, and keeps the modal usable', async () => {
    promoteMutateAsync.mockRejectedValue(new Error('nope'));
    await clickStart(draft);
    await userEvent.click(screen.getByTestId('datalake-startchat-draft-publish-btn'));
    await waitFor(() => expect(promoteMutateAsync).toHaveBeenCalled());
    expect(startChat).not.toHaveBeenCalled();
    expect(screen.getByTestId('datalake-startchat-draft-modal')).toBeInTheDocument();
  });

  it('reports a start failure after a successful publish without publishing again', async () => {
    const errorSpy = vi.spyOn(toast, 'error').mockImplementation(() => 'id');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    startChat.mockRejectedValue(new Error('boom'));
    await clickStart(draft);
    await userEvent.click(screen.getByTestId('datalake-startchat-draft-publish-btn'));
    await waitFor(() => expect(errorSpy).toHaveBeenCalledWith('Live, but could not start a chat'));
    expect(promoteMutateAsync).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('datalake-startchat-draft-modal')).not.toBeInTheDocument();
  });

  it('blocks Start anyway and Cancel while publishing', async () => {
    promotePending.mockReturnValue(true);
    await clickStart(draft);
    expect(screen.getByTestId('datalake-startchat-draft-anyway-btn')).toBeDisabled();
    expect(screen.getByTestId('datalake-startchat-draft-cancel-btn')).toBeDisabled();
  });

  it('starts the chat without publishing on Start anyway', async () => {
    await clickStart(draft);
    await userEvent.click(screen.getByTestId('datalake-startchat-draft-anyway-btn'));
    await waitFor(() => expect(startChat).toHaveBeenCalledWith('lake-1'));
    expect(promoteMutateAsync).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByTestId('datalake-startchat-draft-modal')).not.toBeInTheDocument());
  });

  it('closes on Cancel without starting', async () => {
    await clickStart(draft);
    await userEvent.click(screen.getByTestId('datalake-startchat-draft-cancel-btn'));
    await waitFor(() => expect(screen.queryByTestId('datalake-startchat-draft-modal')).not.toBeInTheDocument());
    expect(startChat).not.toHaveBeenCalled();
  });

  it('toasts the default message when Start anyway fails on a draft lake', async () => {
    const errorSpy = vi.spyOn(toast, 'error').mockImplementation(() => 'id');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    startChat.mockRejectedValue(new Error('boom'));
    await clickStart(draft);
    await userEvent.click(screen.getByTestId('datalake-startchat-draft-anyway-btn'));
    await waitFor(() => expect(errorSpy).toHaveBeenCalledWith('Could not start a chat with this lake'));
    expect(screen.queryByTestId('datalake-startchat-draft-modal')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('datalake-startchat-btn-lake-1')).not.toBeDisabled());
  });

  it('toasts the default message when Start chat fails on an active lake', async () => {
    const errorSpy = vi.spyOn(toast, 'error').mockImplementation(() => 'id');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    startChat.mockRejectedValue(new Error('boom'));
    await clickStart({ ...baseLake, status: 'active' } as ManagerLake);
    await waitFor(() => expect(errorSpy).toHaveBeenCalledWith('Could not start a chat with this lake'));
    expect(screen.queryByTestId('datalake-startchat-draft-modal')).not.toBeInTheDocument();
  });

  it('starts directly on an active lake', async () => {
    await clickStart({ ...baseLake, status: 'active' } as ManagerLake);
    await waitFor(() => expect(startChat).toHaveBeenCalledWith('lake-1'));
    expect(screen.queryByTestId('datalake-startchat-draft-modal')).not.toBeInTheDocument();
  });

  it('offers no Publish button to a non-manager', async () => {
    await clickStart({ ...draft, canManage: false } as ManagerLake);
    expect(screen.getByTestId('datalake-startchat-draft-anyway-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('datalake-startchat-draft-publish-btn')).not.toBeInTheDocument();
  });
});

describe('LakeInfoPanel research entry points', () => {
  it('opens the Research tab from the Research action', async () => {
    const user = userEvent.setup();
    const onOpenResearch = vi.fn();
    render(
      <Wrapper>
        <LakeInfoPanel lake={baseLake} {...noopProps} onOpenResearch={onOpenResearch} />
      </Wrapper>
    );

    await openMore(user);
    await user.click(screen.getByTestId('datalake-research-btn-lake-1'));

    expect(onOpenResearch).toHaveBeenCalledTimes(1);
  });

  it('offers a pending-sources link only when proposals are waiting', async () => {
    const user = userEvent.setup();
    const onReviewProposals = vi.fn();
    const { unmount } = render(
      <Wrapper>
        <LakeInfoPanel lake={baseLake} {...noopProps} onReviewProposals={onReviewProposals} />
      </Wrapper>
    );
    expect(screen.queryByTestId('datalake-review-proposals-btn-lake-1')).toBeNull();
    unmount();

    render(
      <Wrapper>
        <LakeInfoPanel
          lake={{ ...baseLake, pendingProposalCount: 3 } as ManagerLake}
          {...noopProps}
          onReviewProposals={onReviewProposals}
        />
      </Wrapper>
    );
    const link = screen.getByTestId('datalake-review-proposals-btn-lake-1');
    expect(link).toHaveTextContent('3 sources to review');
    await user.click(link);
    expect(onReviewProposals).toHaveBeenCalledTimes(1);
  });

  it('shows neither to someone who cannot manage the lake', () => {
    render(
      <Wrapper>
        <LakeInfoPanel
          lake={{ ...baseLake, canManage: false, pendingProposalCount: 3 } as ManagerLake}
          {...noopProps}
        />
      </Wrapper>
    );

    // With nothing to rebuild either, a non-manager gets no More menu to hold Research at all.
    expect(screen.queryByTestId('datalake-more-btn-lake-1')).toBeNull();
    expect(screen.queryByTestId('datalake-research-btn-lake-1')).toBeNull();
    expect(screen.queryByTestId('datalake-review-proposals-btn-lake-1')).toBeNull();
  });
});

describe('LakeInfoPanel - followed lake', () => {
  const followedLake = {
    ...baseLake,
    isOwn: false,
    canManage: false,
    canRebuild: false,
    canManageMemory: false,
    isPublic: true,
    accessReason: 'followed',
  } as ManagerLake;

  it('shows Following with Unfollow and explains what following gives the reader', async () => {
    const user = userEvent.setup();
    unfollowMutate.mockClear();
    renderPanel(followedLake);

    expect(screen.getByTestId('datalake-lakeinfo-follow-note-lake-1')).toHaveTextContent(
      'You can read and ask about this lake. The owner adds files and pays for its research.'
    );
    const following = screen.getByTestId('lake-following-btn-lake-1');
    expect(following).toHaveTextContent('Following');

    await user.hover(following);
    expect(following).toHaveTextContent('Unfollow');
    await user.click(following);
    expect(unfollowMutate).toHaveBeenCalledWith({ id: 'lake-1', name: 'Test Lake' });
  });

  it('shows neither for a lake reached any other way', () => {
    renderPanel({ ...baseLake, isOwn: false, canManage: false, accessReason: 'organization' } as ManagerLake);
    expect(screen.queryByTestId('datalake-lakeinfo-follow-note-lake-1')).toBeNull();
    expect(screen.queryByTestId('lake-following-btn-lake-1')).toBeNull();
  });
});

describe('LakeInfoPanel - action density', () => {
  const PRIMARY = ['datalake-addfiles-btn-lake-1', 'datalake-open-page-btn-lake-1', 'datalake-settings-btn-lake-1'];
  const MOVED = [
    'datalake-addexisting-btn-lake-1',
    'datalake-research-btn-lake-1',
    'datalake-access-btn-lake-1',
    'datalake-demote-btn-lake-1',
    'datalake-archive-btn-lake-1',
    'datalake-rebuild-passages-btn-lake-1',
    'datalake-reembed-space-btn-lake-1',
  ];
  const actionRowIds = () =>
    Array.from(
      screen
        .getByTestId('datalake-lakeinfo-actions-lake-1')
        .querySelectorAll<HTMLElement>('button[data-testid], a[data-testid]')
    )
      .map(el => el.dataset.testid!)
      .filter(id => !id.startsWith('datalake-startchat-') && !id.startsWith('lake-follow'));

  it('shows a manager only the three primary actions plus More', () => {
    useUnderChunkedCount.mockReturnValue({
      data: { underChunkedCount: 2, failedCount: 0, staleEmbeddingSpaceCount: 3 },
    });
    renderPanel({ ...baseLake, status: 'active' } as ManagerLake);

    for (const id of PRIMARY) expect(screen.getByTestId(id)).toBeInTheDocument();
    for (const id of MOVED) expect(screen.queryByTestId(id)).toBeNull();
    expect(actionRowIds().sort()).toEqual([...PRIMARY, 'datalake-more-btn-lake-1'].sort());
    expect(screen.getByTestId('datalake-more-btn-lake-1')).toHaveAttribute('aria-label', 'More actions for Test Lake');
  });

  it('shows the More button as loading while a menu action is in flight', () => {
    const { unmount } = renderPanel({ ...baseLake, status: 'active' } as ManagerLake);
    expect(screen.getByTestId('datalake-more-btn-lake-1')).not.toBeDisabled();
    unmount();
    rechunkPending.mockReturnValue(true);
    renderPanel({ ...baseLake, status: 'active' } as ManagerLake);
    expect(screen.getByTestId('datalake-more-btn-lake-1')).toBeDisabled();
  });

  it('keeps Review proposals beside the primary actions only while proposals are pending', () => {
    const { unmount } = renderPanel();
    expect(screen.queryByTestId('datalake-review-proposals-btn-lake-1')).toBeNull();
    unmount();
    renderPanel({ ...baseLake, pendingProposalCount: 2 } as ManagerLake);
    expect(screen.getByTestId('datalake-review-proposals-btn-lake-1')).toBeInTheDocument();
  });

  it('reaches every moved action from the More menu', async () => {
    useUnderChunkedCount.mockReturnValue({
      data: { underChunkedCount: 2, failedCount: 0, staleEmbeddingSpaceCount: 3 },
    });
    const user = userEvent.setup();
    renderPanel({ ...baseLake, status: 'active' } as ManagerLake);
    await openMore(user);
    for (const id of MOVED) expect(screen.getByTestId(id)).toBeInTheDocument();

    await user.click(screen.getByTestId('datalake-rebuild-passages-btn-lake-1'));
    expect(rechunkMutate).toHaveBeenCalledWith(undefined);
  });

  it('opens the Access view from the More menu', async () => {
    const onOpenAccess = vi.fn();
    const user = userEvent.setup();
    render(
      <Wrapper>
        <LakeInfoPanel lake={baseLake} {...noopProps} onOpenAccess={onOpenAccess} />
      </Wrapper>
    );
    await openMore(user);
    await user.click(screen.getByTestId('datalake-access-btn-lake-1'));
    expect(onOpenAccess).toHaveBeenCalledTimes(1);
  });

  it('gives a reader no More menu', () => {
    renderPanel({ ...baseLake, isOwn: false, canManage: false, canRebuild: false } as ManagerLake);
    expect(screen.queryByTestId('datalake-more-btn-lake-1')).toBeNull();
    expect(screen.queryByTestId('datalake-addfiles-btn-lake-1')).toBeNull();
    expect(screen.queryByTestId('datalake-settings-btn-lake-1')).toBeNull();
  });
});

describe('LakeInfoPanel - More menu layering', () => {
  // The manager is hosted in a Joy Modal; the menu portals to body and must stack above it.
  const modalZIndex = extendTheme({ ...getThemeConfig() }).zIndex.modal;

  it('opens the More menu above the manager modal', async () => {
    const user = userEvent.setup();
    renderPanel({ ...baseLake, status: 'active' } as ManagerLake);
    await openMore(user);

    // Joy's popup default resolves to a var() fallback of 1000, which Number() turns into NaN.
    const zIndex = Number(getComputedStyle(screen.getByTestId('datalake-more-menu-lake-1')).zIndex);
    expect(zIndex).toBeGreaterThan(modalZIndex);
  });
});
