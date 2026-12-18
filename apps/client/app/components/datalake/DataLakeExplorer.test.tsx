import { useSyncExternalStore } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { toast } from 'sonner';
import { getThemeConfig } from '@client/app/utils/themes';
// The store itself stays real (only its setter is spied), so a test can drive a layout write the
// way the KnowledgeViewer's close button does.
import useSessionLayoutStore from '@client/app/hooks/useSessionLayout';
// Real store (not mocked): the /new picker case below asserts against it directly, the same way
// the deferred-creation seam (useCreateDataLakeSession) reads it back.
import { usePendingLakeScope } from '@client/app/hooks/usePendingLakeScope';
import DataLakeExplorer, { buildLakePrefixLookup } from './DataLakeExplorer';
import type { DataLakeUncategorized } from './DataLakeTreeView';

const U = '__uncategorized__';
const NAV_PATHS = [[U], ['lakea'], ['lakea', U], ['acme', 'legal'], ['docs', 'alpha']];
const nav = (path: string[]) => fireEvent.click(screen.getByTestId(`mock-nav-${path.join('/')}`));
const tree = () => screen.getByTestId('mock-tree');

// Browsing the tree must not mutate the chat on its own: writes come only from the row actions,
// and an external-chat host must never have its `layout` touched. setSessionLayout is spied to
// assert both. setWorkBenchFiles also mutates workBenchState and notifies subscribers, and the
// mocked useWorkBenchFiles reads it back via useSyncExternalStore - like the real Zustand store,
// which re-renders subscribers on its own regardless of whether the action that wrote to it also
// did a local setState. Plain-function mocks don't get that for free (React has no way to know a
// re-render is needed), which matters here because #1640 removed the local setState (old
// viewerFileId) that used to trigger it as a side effect. The tree's persistent highlight
// (#1693) is driven entirely by this read, so it must survive independent of whichever action
// attached the file and of the viewer opening or closing afterward.
const {
  setWorkBenchFiles,
  addToNotebookContext,
  setSessionLayout,
  sessionState,
  removeFileMutate,
  removeFileLakeIds,
  lakesState,
  workBenchState,
  mockFileOwnerId,
  mockFileScan,
  lakesHookSessionIds,
} = vi.hoisted(() => ({
  lakesHookSessionIds: [] as Array<string | null | undefined>,
  setWorkBenchFiles: vi.fn(),
  // The persisting writer an existing session attaches through (it writes session.knowledgeIds).
  addToNotebookContext: vi.fn(),
  setSessionLayout: vi.fn(),
  // Mutable so the /new (deferred creation, no session yet) case can null it per-test.
  // `current` is the session document the lake scope now lives on: the picker reads its
  // retrievalTags and writes them back, so the harness has to hold it reactively (same
  // useSyncExternalStore trick as workBenchState) or nothing the picker does can be observed.
  sessionState: {
    currentSessionId: 'sess-1' as string | null,
    current: { id: 'sess-1', retrievalTags: [] as string[], lakeScopeExplicit: false } as Record<
      string,
      unknown
    > | null,
    listeners: new Set<() => void>(),
  },
  removeFileMutate: vi.fn(),
  // Every lake id the removal hook was constructed with, so tests can assert the mutation
  // is bound to the resolved lake (not a stale null) at the moment it fires.
  removeFileLakeIds: [] as Array<string | null>,
  // Mutable so delete-gating tests can vary the accessible-lake list per-test.
  lakesState: {
    isLoading: false,
    isError: false,
    unscoped: undefined as unknown[] | undefined,
    value: [
      { id: 'lake-1', name: 'Lake A', datalakeTag: 'datalake:lake-a', fileTagPrefix: 'lakea', canManage: true },
    ] as unknown[],
  },
  workBenchState: {
    files: [] as { id: string; fileName: string }[],
    listeners: new Set<() => void>(),
  },
  // Mutable so a test can exercise the non-owner copy branch of the remove-confirm dialog.
  mockFileOwnerId: { value: 'owner-1' },
  mockFileScan: { mimeType: 'application/pdf', moderationStatus: 'clean' },
}));
vi.mock('@client/app/contexts/SessionsContext', async importOriginal => ({
  ...(await importOriginal<typeof import('@client/app/contexts/SessionsContext')>()),
  useSessions: () => ({
    currentSessionId: sessionState.currentSessionId,

    currentSession: useSyncExternalStore(
      listener => {
        sessionState.listeners.add(listener);
        return () => sessionState.listeners.delete(listener);
      },
      // Nulled together with the id: /new has neither, and a session object surviving a nulled
      // id would make the explorer persist a scope the real app has nowhere to put.
      () => (sessionState.currentSessionId ? sessionState.current : null)
    ),
  }),
  useWorkBenchActions: () => ({ setWorkBenchFiles }),
  useWorkBenchFiles: () =>
    useSyncExternalStore(
      listener => {
        workBenchState.listeners.add(listener);
        return () => workBenchState.listeners.delete(listener);
      },
      () => workBenchState.files
    ),
}));
vi.mock('@client/app/hooks/useSessionLayout', async importOriginal => ({
  ...(await importOriginal<typeof import('@client/app/hooks/useSessionLayout')>()),
  setSessionLayout,
  // The real helper writes through the module's own setSessionLayout, which this spy cannot see;
  // forwarding to the spy keeps the exact payload assertions below. The helper itself is covered
  // in useSessionLayout.test.ts.
  openFileInChatViewer: (file: { id: string }, citedPassage?: unknown) =>
    setSessionLayout({
      layout: 'vertical',
      previewFile: file,
      selectedArtifactId: file.id,
      ...(citedPassage !== undefined && { citedPassage }),
    }),
}));

// Mutable so a test can supply a real tag tree to navigate into; empty by default, which is
// what every other test here expects.
const { tagCountsState, uncategorizedState, articleParams } = vi.hoisted(() => ({
  tagCountsState: {
    tagCounts: [] as { tag: string; count: number }[],
    // The membership-scoped tree for a lake selection. null stands in for a server that agrees
    // with the unscoped payload (the explorer's prefix belt still narrows it).
    scoped: null as { tag: string; count: number }[] | null,
    scopedLoading: false,
    scopedError: false,
    scopedLakeIds: [] as string[][],
    total: 0,
    lakeFileCounts: {} as Record<string, number>,
    uncategorizedFileCounts: {} as Record<string, number>,
  },
  // The bucket's file list, fetched lazily by the explorer once the bucket is opened. `enabled`
  // records what the hook was called with, so a test can assert the fetch stays off until then.
  uncategorizedState: {
    files: [] as { id: string; fileName: string }[],
    enabled: [] as boolean[],
    lakeIds: [] as Array<string | null>,
    total: undefined as number | undefined,
    isError: false,
    isLoading: undefined as boolean | undefined,
  },
  articleParams: [] as Array<{ tags?: string[]; lakeId?: string[] } | null | undefined>,
}));

// The picker's refresh-on-open; what it invalidates is covered in dataLakes.test.ts.
const pickerRefresh = vi.hoisted(() => ({ sessionIds: [] as Array<string | null | undefined>, refresh: vi.fn() }));

vi.mock('@client/app/hooks/data/dataLakes', () => ({
  activeOrgId: () => undefined,
  useGetDataLakeTagCounts: () => ({
    data: {
      tagCounts: tagCountsState.tagCounts,
      uniqueArticleCounts: { total: tagCountsState.total },
      totalLakeFileCount: tagCountsState.total,
      lakeFileCounts: tagCountsState.lakeFileCounts,
      uncategorizedFileCounts: tagCountsState.uncategorizedFileCounts,
    },
    isLoading: false,
    isError: false,
  }),
  // Mirrors the real hook's `enabled: lakeIds.length > 0`: a disabled query is never loading.
  useGetScopedDataLakeTagCounts: (_source: string, lakeIds: string[]) => {
    if (lakeIds.length > 0) tagCountsState.scopedLakeIds.push([...lakeIds]);
    return {
      data:
        lakeIds.length > 0 && !tagCountsState.scopedLoading
          ? { tagCounts: tagCountsState.scoped ?? tagCountsState.tagCounts }
          : undefined,
      isLoading: lakeIds.length > 0 && tagCountsState.scopedLoading,
      isError: lakeIds.length > 0 && tagCountsState.scopedError,
    };
  },
  // Records whether the query would actually RUN, mirroring the hook's own `enabled && !!lakeId`
  // gate: the explorer calls this unconditionally, with a null id whenever there is no bucket lake
  // (merged root, multi-lake scope), and counting that as a fetch would misread a disabled query.
  useGetDataLakeUncategorizedFiles: (lakeId: string | null, enabled: boolean) => {
    uncategorizedState.enabled.push(enabled && !!lakeId);
    if (enabled && lakeId) uncategorizedState.lakeIds.push(lakeId);
    return {
      data: { data: uncategorizedState.files, total: uncategorizedState.total },
      isLoading: uncategorizedState.isLoading ?? false,
      isError: uncategorizedState.isError,
    };
  },
  // id query (deep-link) resolves to a file; tag query resolves empty.
  useGetDataLakeArticles: (params?: { id?: string; tags?: string[]; lakeId?: string[] } | null) => {
    articleParams.push(params);
    return {
      data: { data: params?.id ? [{ id: params.id, fileName: 'Deep Book', tags: [] }] : [] },
      isLoading: false,
    };
  },
  useGetDataLakes: () => ({ data: lakesState.value }),
  useGetDataLakesWithRetrievability: (sessionId: string | null | undefined, enabled = true, scope?: 'panel') => {
    if (!scope) return { data: enabled ? lakesState.unscoped : undefined, isLoading: false, isError: false };
    lakesHookSessionIds.push(sessionId);
    return { data: lakesState.value, isLoading: lakesState.isLoading, isError: lakesState.isError };
  },
  useRefreshLakePickerReads: (sessionId: string | null | undefined) => {
    pickerRefresh.sessionIds.push(sessionId);
    return pickerRefresh.refresh;
  },
  useRemoveFileFromDataLake: (lakeId: string | null) => {
    removeFileLakeIds.push(lakeId);
    return { mutate: removeFileMutate, isPending: false };
  },
}));
vi.mock('@client/app/hooks/data/fabFiles', () => ({
  // The rail viewer's KnowledgeViewer reads file content; stubbed so no query client is needed.
  useGetFabFileContent: () => ({ data: undefined, isLoading: false }),
}));

vi.mock('@client/app/components/DataLakeWizard/DataLakeIngestPickerModal', () => ({ default: () => null }));

// Wraps the real empty state so a test can read which props the Explorer forwards to it.
const emptyStateProps = vi.hoisted(() => ({ last: undefined as { startChatForLake?: unknown } | undefined }));
vi.mock('./DataLakeTreeEmptyState', async importOriginal => {
  const actual = await importOriginal<typeof import('./DataLakeTreeEmptyState')>();
  const Actual = actual.default;
  return {
    default: (props: React.ComponentProps<typeof Actual>) => {
      emptyStateProps.last = props;
      return <Actual {...props} />;
    },
  };
});
// The rail viewer mounts KnowledgeViewer, which pulls in the websocket/session/artifact chain.
// What this suite owns is the explorer's wiring - whether the rail swaps and Back returns - so
// the wrapper is stubbed with the same test ids it renders.
vi.mock('./DataLakeRailViewer', () => ({
  default: () => <div data-testid="datalake-rail-viewer" />,
}));

// The tree footer's Manage affordance folds in the EnableDataLakes gate, which reaches the
// admin settings cache; mirror manageKnowledge.test's stubs for that chain.
vi.mock('@client/app/hooks/useAdminSettingsCache', () => ({
  useFeatureFlags: (features: string[]) => Object.fromEntries(features.map(f => [f, false])),
}));
vi.mock('@client/app/hooks/useFeatureEnabled', () => ({
  useFeatureEnabled: () => ({ isAdminFeatureEnabled: () => true, isFeatureEnabled: () => true, isLoading: false }),
}));
// The lake-empty state polls a GitHub lake's sync, which needs a QueryClient this suite never mounts.
vi.mock('@client/app/hooks/data/githubLake', async importOriginal => ({
  ...(await importOriginal<typeof import('@client/app/hooks/data/githubLake')>()),
  useLakeGitHubConnection: () => ({ data: undefined }),
}));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (selector?: (s: { isAdmin: boolean; currentUser: { id: string } }) => unknown) =>
    selector ? selector({ isAdmin: true, currentUser: { id: 'owner-1' } }) : { isAdmin: true },
}));
// Both writers, not just openManager: SelectedLakeHeader selects openWizardForLake too, and a
// stub missing it hands the Add-files button `undefined` - the click throws, and a test that
// only asserts the button is PRESENT never finds out. Hoisted spies so the tests below can
// assert on them.
const { openManagerSpy, openWizardForLakeSpy, closeManagerSpy, navigateSpy } = vi.hoisted(() => ({
  openManagerSpy: vi.fn(),
  openWizardForLakeSpy: vi.fn(),
  closeManagerSpy: vi.fn(),
  navigateSpy: vi.fn(),
}));
vi.mock('@client/app/stores/useDataLakeWizardStore', async importOriginal => ({
  // Keep the real toWizardTargetLake: it is a pure projection, and stubbing it would hide a
  // drifted field from every caller this suite covers.
  ...(await importOriginal<typeof import('@client/app/stores/useDataLakeWizardStore')>()),
  useDataLakeWizardStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({ openManager: openManagerSpy, openWizardForLake: openWizardForLakeSpy, closeManager: closeManagerSpy }),
}));

// Collapsed-sidenav clearance reads this store; default open (no extra indent) for these tests.
vi.mock('@client/app/components/layouts/Notebook', () => ({
  useNotebookLayout: (sel: (s: { openSideNav: boolean }) => unknown) => sel({ openSideNav: true }),
}));

// The explorer calls useSetDataLakeMode at render (for the tree close button); its persist
// logic is covered in useSetDataLakeMode.test. Spy so the close-wiring test below can assert
// without needing a QueryClient.
const { setModeSpy, setLakeScopeSpy, toastInfo, toastError, toastSuccess } = vi.hoisted(() => ({
  setModeSpy: vi.fn(),
  setLakeScopeSpy: vi.fn(),
  toastInfo: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));
vi.mock('@client/app/hooks/useNotebookContextFiles', async importOriginal => {
  const actual = await importOriginal<typeof import('@client/app/hooks/useNotebookContextFiles')>();
  return {
    rejectUnscannedImage: actual.rejectUnscannedImage,
    useNotebookContextFiles: () => ({ addToNotebookContext }),
  };
});
const { activeNotebook } = vi.hoisted(() => ({
  activeNotebook: {
    value: { onScreen: true, sessionId: 'sess-1' } as { onScreen: boolean; sessionId?: string | null },
  },
}));
vi.mock('@client/app/hooks/useActiveNotebook', () => ({ useActiveNotebook: () => activeNotebook.value }));
vi.mock('@client/app/hooks/useSetDataLakeMode', () => ({ default: () => setModeSpy }));
// Mutable so the phone-layout tests can flip the explorer into one-pane-at-a-time mode.
const mockIsMobile = vi.hoisted(() => ({ value: false }));
vi.mock('@client/app/hooks/useIsMobile', () => ({ useIsMobile: () => mockIsMobile.value }));
// Mocked for the same reason as its sibling above: the real hook reaches useUpdateSession, and
// this harness deliberately has no QueryClient. The double also REPLAYS the real hook's
// optimistic write onto the mocked session - without it the picker's selection would never come
// back through currentSession, and every scope assertion below would be testing a dead control.
vi.mock('@client/app/hooks/useSetLakeScope', () => ({
  default: () => (lakeTags: string[]) => {
    setLakeScopeSpy(lakeTags);
    sessionState.current = { ...sessionState.current, retrievalTags: lakeTags, lakeScopeExplicit: lakeTags.length > 0 };
    sessionState.listeners.forEach(listener => listener());
  },
}));
// Its persist logic is covered in useSetIncludeLibraryFiles.test; mocked to keep this harness QueryClient-free.
const { libraryToggle } = vi.hoisted(() => ({ libraryToggle: { included: false, toggle: vi.fn() } }));
vi.mock('@client/app/hooks/useSetIncludeLibraryFiles', () => ({
  default: () => ({ included: libraryToggle.included, isPending: false, toggle: libraryToggle.toggle }),
}));
vi.mock('sonner', () => ({ toast: { info: toastInfo, error: toastError, success: toastSuccess } }));

// Stub the tree so we can trigger the row actions deterministically and read the highlight
// prop. Chat mode (chatSlot set) renders DataLakeChatTree, so that is what we stub. The file
// carries a membership meta-tag so delete-gating tests exercise resolveManageableLake for real.
vi.mock('./DataLakeChatTree', () => ({
  default: (props: {
    onAttachFile: (f: { id: string; fileName: string }) => void;
    onViewFile: (f: { id: string; fileName: string }) => void;
    canDeleteFile: (f: { id: string; fileName: string }) => boolean;
    onDeleteFile: (f: { id: string; fileName: string }) => void;
    onNavigate: (breadcrumb: string[]) => void;
    selectedFileIds: ReadonlySet<string>;
    onClose?: () => void;
    subHeader?: React.ReactNode;
    emptySlot?: React.ReactNode;
    dropHint?: string;
    tree: { segment: string }[];
    lakeForPath?: (path: string[]) => { name: string; datalakeTag: string } | undefined;
    lakeFileCounts?: Record<string, number>;
    uncategorized?: Pick<DataLakeUncategorized, 'count' | 'depth'> & { files: { id: string }[] };
    isError?: boolean;
    isLoading?: boolean;
    containerSx?: { display?: string };
  }) => {
    const file = {
      id: 'file-123',
      fileName: 'x.pdf',
      userId: mockFileOwnerId.value,
      mimeType: mockFileScan.mimeType,
      moderationStatus: mockFileScan.moderationStatus,
      tags: [{ name: 'datalake:lake-a' }],
    };
    return (
      <div
        data-testid="mock-tree"
        data-display={props.containerSx?.display ?? ''}
        data-selected={Array.from(props.selectedFileIds).join(',')}
        data-can-delete={String(props.canDeleteFile(file))}
        data-drop-hint={props.dropHint ?? ''}
        data-segments={props.tree.map(n => n.segment).join(',')}
        data-child-segments={props.tree.flatMap(n => n.children.map(c => `${n.segment}:${c.segment}`)).join(',')}
        data-error={String(!!props.isError)}
        data-loading={String(!!props.isLoading)}
        data-lake-labels={JSON.stringify({
          'acme:legal': props.lakeForPath?.(['acme', 'legal'])?.name ?? null,
          lakea: props.lakeForPath?.(['lakea'])?.name ?? null,
        })}
        data-lake-counts={JSON.stringify(props.lakeFileCounts ?? null)}
        data-uncategorized-count={props.uncategorized ? String(props.uncategorized.count) : ''}
        data-uncategorized-depth={props.uncategorized?.depth === undefined ? '' : String(props.uncategorized.depth)}
        data-uncategorized-files={(props.uncategorized?.files ?? []).map(f => f.id).join(',')}
      >
        {props.subHeader}
        {props.emptySlot}
        <button data-testid="mock-attach" onClick={() => props.onAttachFile(file)}>
          attach
        </button>
        <button data-testid="mock-view" onClick={() => props.onViewFile(file)}>
          view
        </button>
        <button data-testid="mock-delete" onClick={() => props.onDeleteFile(file)}>
          delete
        </button>
        <button data-testid="mock-navigate-back" onClick={() => props.onNavigate([])}>
          back
        </button>
        {NAV_PATHS.map(path => (
          <button
            key={path.join('/')}
            data-testid={`mock-nav-${path.join('/')}`}
            onClick={() => props.onNavigate(path)}
          >
            nav
          </button>
        ))}
        {props.onClose && (
          <button data-testid="mock-close" onClick={props.onClose}>
            close
          </button>
        )}
      </div>
    );
  },
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

// Main-app arrangement (DataLakeChatSurface): the chat fills the right pane, so View may drive
// the KnowledgeViewer split. Row actions are the only way browsing reaches the chat (no
// click-to-open). Overlay-host tests override chatEmbedded per-case.
const baseProps = {
  source: 'datalakes' as const,
  chatSlot: <div data-testid="my-chat" />,
  chatEmbedded: true,
};

const renderExplorer = (props: Partial<React.ComponentProps<typeof DataLakeExplorer>> = {}) =>
  render(
    <TestWrapper>
      <DataLakeExplorer {...baseProps} {...props} />
    </TestWrapper>
  );

// File-level, not per-describe: the lake scope lives on the session document now, so a scope one
// test picks is the scope the next one opens with unless the session is rebuilt between them -
// and the later describes have beforeEach blocks of their own that would not inherit a reset
// nested inside the first one.
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigateSpy }));

beforeEach(() => {
  navigateSpy.mockClear();
  closeManagerSpy.mockClear();
  sessionState.currentSessionId = 'sess-1';
  sessionState.current = { id: 'sess-1', retrievalTags: [], lakeScopeExplicit: false };
  usePendingLakeScope.getState().setLakeTags([]);
  emptyStateProps.last = undefined;
  mockIsMobile.value = false;
  lakesState.unscoped = undefined;
});

describe('DataLakeExplorer chat-first surface', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    removeFileLakeIds.length = 0;
    mockFileOwnerId.value = 'owner-1';
    mockFileScan.mimeType = 'application/pdf';
    mockFileScan.moderationStatus = 'clean';
    lakesState.value = [
      { id: 'lake-1', name: 'Lake A', datalakeTag: 'datalake:lake-a', fileTagPrefix: 'lakea', canManage: true },
    ];
    workBenchState.files = [];
    activeNotebook.value = { onScreen: true, sessionId: 'sess-1' };
    // Re-applied each test since clearAllMocks only clears call history, not implementation -
    // runs the functional updater the way the real zustand store does, persists the result, and
    // notifies useSyncExternalStore subscribers (see the useWorkBenchFiles mock comment above),
    // so the attach-vs-already-attached branch AND the tree's data-selected read are both
    // exercised for real.
    setWorkBenchFiles.mockImplementation(
      (_sessionId: string, updater: (prev: typeof workBenchState.files) => typeof workBenchState.files) => {
        workBenchState.files = updater(workBenchState.files);
        workBenchState.listeners.forEach(listener => listener());
      }
    );
    // The store defaults to 'hide'; start from the docked layout an external-chat host runs, so
    // a close request is an actual transition rather than a no-op write.
    useSessionLayoutStore.setState({ layout: 'dockRight' });
    // Mirrors the real hook's contract: a no-op (false) for a file already attached, otherwise an
    // optimistic workbench append (which drives the highlight) and true once persisted.
    addToNotebookContext.mockImplementation(async (sessionId: string, file: { id: string; fileName: string }) => {
      if (workBenchState.files.some(f => f.id === file.id)) return false;
      setWorkBenchFiles(sessionId, (prev: typeof workBenchState.files) => [...prev, file]);
      return true;
    });
  });

  it('asks for the lake labels of the current session and surfaces a server false on the header', () => {
    lakesHookSessionIds.length = 0;
    lakesState.value = [
      {
        id: 'lake-1',
        name: 'Lake A',
        datalakeTag: 'datalake:lake-a',
        fileTagPrefix: 'lakea',
        canManage: true,
        status: 'active',
        retrievable: false,
      },
    ];
    sessionState.current = { id: 'sess-1', retrievalTags: ['datalake:lake-a'], lakeScopeExplicit: false };
    renderExplorer();

    expect(lakesHookSessionIds).toContain('sess-1');
    expect(screen.getByTestId('datalake-active-scope-unsearchable-lake-1')).toBeInTheDocument();
  });

  it('renders chatSlot in the right pane', () => {
    renderExplorer();
    expect(screen.getByTestId('my-chat')).toBeInTheDocument();
  });

  it('tree close (X) turns Data Lake mode off via the shared setter', () => {
    renderExplorer();
    fireEvent.click(screen.getByTestId('mock-close'));
    expect(setModeSpy).toHaveBeenCalledWith(false);
  });

  it('showModeClose={false} hides the close X (nav-managed hosts keep only the info icon)', () => {
    renderExplorer({ showModeClose: false });
    expect(screen.queryByTestId('mock-close')).toBeNull();
  });

  it('touches neither the workbench nor the layout until an action runs', () => {
    // Browsing (mounting, navigating) stays inert; only the row actions below reach the chat.
    // Which gesture triggers which action is the tree's contract - see DataLakeChatTree.test.
    renderExplorer();
    expect(setWorkBenchFiles).not.toHaveBeenCalled();
    expect(setSessionLayout).not.toHaveBeenCalled();
  });

  it('attach on an existing session persists it to the notebook and toasts, never touching layout', async () => {
    renderExplorer();
    fireEvent.click(screen.getByTestId('mock-attach'));
    // Through the persisting writer, not a bare workbench write: a workbench-only file rides one
    // send as fabFileIds and then drops out of context.
    await vi.waitFor(() =>
      expect(addToNotebookContext).toHaveBeenCalledWith('sess-1', expect.objectContaining({ id: 'file-123' }))
    );
    await vi.waitFor(() => expect(toastSuccess).toHaveBeenCalled());
    expect(setSessionLayout).not.toHaveBeenCalled();
    // Attaching alone (no View, no viewer ever opened) still highlights the row: the highlight
    // tracks workbench membership (#1693), not viewer state. waitFor (not vi.waitFor) because
    // this depends on React actually flushing the mocked store's reactive update - see the
    // useWorkBenchFiles mock comment above.
    await waitFor(() => expect(screen.getByTestId('mock-tree')).toHaveAttribute('data-selected', 'file-123'));
  });

  it('attach of an already-attached file is a silent no-op', async () => {
    workBenchState.files = [{ id: 'file-123', fileName: 'Attached.md' }];
    renderExplorer();
    fireEvent.click(screen.getByTestId('mock-attach'));
    await vi.waitFor(() => expect(addToNotebookContext).toHaveBeenCalled());
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('embedded attach while no notebook is on screen writes nothing and explains why', async () => {
    activeNotebook.value = { onScreen: false };
    renderExplorer();
    fireEvent.click(screen.getByTestId('mock-attach'));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(addToNotebookContext).not.toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(toastInfo).toHaveBeenCalledWith('Wait for the notebook to finish opening, then attach the file.');
  });

  it('embedded attach off screen never creates a session', async () => {
    activeNotebook.value = { onScreen: false };
    sessionState.currentSessionId = null;
    const createSessionForFile = vi.fn();
    renderExplorer({ createSessionForFile });
    fireEvent.click(screen.getByTestId('mock-attach'));
    await vi.waitFor(() => expect(toastInfo).toHaveBeenCalled());
    expect(createSessionForFile).not.toHaveBeenCalled();
  });

  it('docked overlay attach persists to the current chat outside notebook routes', async () => {
    activeNotebook.value = { onScreen: false };
    renderExplorer({ chatEmbedded: false });
    fireEvent.click(screen.getByTestId('mock-attach'));
    await vi.waitFor(() =>
      expect(addToNotebookContext).toHaveBeenCalledWith('sess-1', expect.objectContaining({ id: 'file-123' }))
    );
    await vi.waitFor(() => expect(toastSuccess).toHaveBeenCalled());
  });

  it('hands an optimistic session id to the shared writer, which owns the refusal', async () => {
    sessionState.currentSessionId = 'optimistic-session-1';
    activeNotebook.value = { onScreen: true, sessionId: 'optimistic-session-1' };
    addToNotebookContext.mockResolvedValueOnce(false);
    renderExplorer();
    fireEvent.click(screen.getByTestId('mock-attach'));
    await vi.waitFor(() =>
      expect(addToNotebookContext).toHaveBeenCalledWith(
        'optimistic-session-1',
        expect.objectContaining({ id: 'file-123' })
      )
    );
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('attach whose persist fails reports no success (the writer rolls back and toasts)', async () => {
    addToNotebookContext.mockRejectedValueOnce(new Error('PUT failed'));
    renderExplorer();
    fireEvent.click(screen.getByTestId('mock-attach'));
    await vi.waitFor(() => expect(addToNotebookContext).toHaveBeenCalled());
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('attach on /new with createSessionForFile mints the session, then attaches', async () => {
    sessionState.currentSessionId = null;
    activeNotebook.value = { onScreen: true, sessionId: null };
    const createSessionForFile = vi.fn().mockResolvedValue('sess-new');
    renderExplorer({ createSessionForFile });
    fireEvent.click(screen.getByTestId('mock-attach'));
    await vi.waitFor(() => {
      expect(setWorkBenchFiles).toHaveBeenCalledWith('sess-new', expect.any(Function));
    });
    expect(createSessionForFile).toHaveBeenCalledTimes(1);
    // The minting host needs the file: the session must be created already holding it
    // (knowledgeIds), or the adoption-time workbench rehydration wipes the store write.
    expect(createSessionForFile).toHaveBeenCalledWith(expect.objectContaining({ id: 'file-123' }));
    // The create call already persisted the file; a second knowledgeIds write would be redundant.
    expect(addToNotebookContext).not.toHaveBeenCalled();
  });

  it('attach with no session and no create path guides via toast, writes nothing', () => {
    sessionState.currentSessionId = null;
    activeNotebook.value = { onScreen: true, sessionId: null };
    renderExplorer();
    fireEvent.click(screen.getByTestId('mock-attach'));
    expect(toastInfo).toHaveBeenCalled();
    expect(setWorkBenchFiles).not.toHaveBeenCalled();
  });

  it('does not create a session holding an unscanned image', async () => {
    sessionState.currentSessionId = null;
    activeNotebook.value = { onScreen: true, sessionId: null };
    mockFileScan.mimeType = 'image/png';
    mockFileScan.moderationStatus = 'scanning';
    const createSessionForFile = vi.fn();
    renderExplorer({ createSessionForFile });
    fireEvent.click(screen.getByTestId('mock-attach'));
    await vi.waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(createSessionForFile).not.toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('creates a session for a clean image on the mint path', async () => {
    sessionState.currentSessionId = null;
    activeNotebook.value = { onScreen: true, sessionId: null };
    mockFileScan.mimeType = 'image/png';
    mockFileScan.moderationStatus = 'clean';
    const createSessionForFile = vi.fn().mockResolvedValue('sess-new');
    renderExplorer({ createSessionForFile });
    fireEvent.click(screen.getByTestId('mock-attach'));
    await vi.waitFor(() => expect(createSessionForFile).toHaveBeenCalledTimes(1));
    expect(toastError).not.toHaveBeenCalled();
  });

  it('attach create rejection toasts an error and attaches nothing', async () => {
    sessionState.currentSessionId = null;
    activeNotebook.value = { onScreen: true, sessionId: null };
    const createSessionForFile = vi.fn().mockRejectedValue(new Error('boom'));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    renderExplorer({ createSessionForFile });
    fireEvent.click(screen.getByTestId('mock-attach'));
    await vi.waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(setWorkBenchFiles).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it('view opens the KnowledgeViewer split on the embedded host without touching the workbench', async () => {
    renderExplorer();
    fireEvent.click(screen.getByTestId('mock-view'));
    // The viewer shows the file through the transient previewFile slot - viewing must not
    // attach it to the prompt (the explicit [+] action does that).
    await vi.waitFor(() => {
      expect(setSessionLayout).toHaveBeenCalledWith({
        layout: 'vertical',
        previewFile: expect.objectContaining({ id: 'file-123' }),
        selectedArtifactId: 'file-123',
      });
    });
    expect(setWorkBenchFiles).not.toHaveBeenCalled();
    // No highlight either: the highlight tracks workbench membership (#1693), and View no
    // longer changes membership.
    expect(screen.getByTestId('mock-tree')).toHaveAttribute('data-selected', '');
    // The rail keeps the tree; the chat's own SessionContainer renders the viewer here.
    expect(screen.queryByTestId('datalake-rail-viewer')).toBeNull();
  });

  it('view on /new opens the split without minting a session', async () => {
    sessionState.currentSessionId = null;
    const createSessionForFile = vi.fn().mockResolvedValue('sess-new');
    renderExplorer({ createSessionForFile });
    fireEvent.click(screen.getByTestId('mock-view'));
    await vi.waitFor(() => {
      expect(setSessionLayout).toHaveBeenCalledWith({
        layout: 'vertical',
        previewFile: expect.objectContaining({ id: 'file-123' }),
        selectedArtifactId: 'file-123',
      });
    });
    // Previewing is not a chat mutation, so it must not create the session either.
    expect(createSessionForFile).not.toHaveBeenCalled();
    expect(setWorkBenchFiles).not.toHaveBeenCalled();
  });

  it('view on an overlay host mounts the viewer in the rail and never sets a layout', async () => {
    // Regression guard: switching to 'vertical' here collapsed the overlay's docked chat into
    // the 0x0 non-docked branch with no on-surface way back. Keyed on the HOST prop, not the
    // live layout store - that store is global and leaks across surfaces. Selecting the artifact
    // is fine; it is `layout` that must never be written.
    renderExplorer({ chatEmbedded: false });
    fireEvent.click(screen.getByTestId('mock-view'));
    await vi.waitFor(() => expect(screen.getByTestId('datalake-rail-viewer')).toBeInTheDocument());
    // The tree stays; the centre pane (the host's own content) is hidden - not unmounted, so
    // its in-progress state survives a look at a file.
    expect(screen.getByTestId('mock-tree')).toBeInTheDocument();
    expect(screen.getByTestId('my-chat')).toBeInTheDocument();
    expect(screen.getByTestId('my-chat')).not.toBeVisible();
    expect(setWorkBenchFiles).not.toHaveBeenCalled();
    expect(setSessionLayout).toHaveBeenCalledWith({
      previewFile: expect.objectContaining({ id: 'file-123' }),
      selectedArtifactId: 'file-123',
    });
    expect(setSessionLayout).not.toHaveBeenCalledWith(
      expect.objectContaining({ layout: expect.anything() as unknown as string })
    );
  });

  it("the viewer's own close request restores the host's content and layout (overlay host)", async () => {
    // The viewer closes itself by writing layout 'hide'. On this host 'hide' would collapse the
    // docked chat, so the panel answers the request by closing AND restoring the layout the host
    // was running when the viewer opened.
    renderExplorer({ chatEmbedded: false });
    fireEvent.click(screen.getByTestId('mock-view'));
    await vi.waitFor(() => expect(screen.getByTestId('datalake-rail-viewer')).toBeInTheDocument());

    act(() => useSessionLayoutStore.setState({ layout: 'hide' }));

    expect(screen.queryByTestId('datalake-rail-viewer')).toBeNull();
    expect(screen.getByTestId('my-chat')).toBeVisible();
    expect(setSessionLayout).toHaveBeenCalledWith({ layout: 'dockRight' });
    // View never attached anything, so there is no highlight to keep or clear (the highlight
    // tracks workbench membership, #1693 - not viewer state).
    expect(screen.getByTestId('mock-tree')).toHaveAttribute('data-selected', '');
  });

  it('any other layout departure closes the viewer without fighting the write (overlay host)', async () => {
    // A write that is not 'hide' is the host rearranging itself, not a close request: the rail
    // viewer must get out of the way and let the new layout stand rather than restoring over it.
    renderExplorer({ chatEmbedded: false });
    fireEvent.click(screen.getByTestId('mock-view'));
    await vi.waitFor(() => expect(screen.getByTestId('datalake-rail-viewer')).toBeInTheDocument());

    act(() => useSessionLayoutStore.setState({ layout: 'vertical' }));

    expect(screen.queryByTestId('datalake-rail-viewer')).toBeNull();
    expect(screen.getByTestId('my-chat')).toBeVisible();
    expect(setSessionLayout).not.toHaveBeenCalledWith(
      expect.objectContaining({ layout: expect.anything() as unknown as string })
    );
  });

  it('view is silent - it attaches nothing, so there is nothing to toast', async () => {
    renderExplorer();
    fireEvent.click(screen.getByTestId('mock-view'));
    await vi.waitFor(() => expect(setSessionLayout).toHaveBeenCalled());
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(toastInfo).not.toHaveBeenCalled();
  });

  it('view of an already-attached file opens the viewer without workbench writes', async () => {
    workBenchState.files = [{ id: 'file-123', fileName: 'x.pdf' }];
    renderExplorer();
    fireEvent.click(screen.getByTestId('mock-view'));
    await vi.waitFor(() => expect(setSessionLayout).toHaveBeenCalled());
    expect(setWorkBenchFiles).not.toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('browsing back out of a category leaves the open viewer up (overlay host)', async () => {
    // The tree and the viewer are separate panels; navigating one must not dismiss the other.
    renderExplorer({ chatEmbedded: false });
    fireEvent.click(screen.getByTestId('mock-view'));
    await vi.waitFor(() => expect(screen.getByTestId('datalake-rail-viewer')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('mock-navigate-back'));

    expect(screen.getByTestId('datalake-rail-viewer')).toBeInTheDocument();
  });

  it('browsing the tree never touches the layout on the embedded host', () => {
    renderExplorer();
    fireEvent.click(screen.getByTestId('mock-navigate-back'));
    expect(setSessionLayout).not.toHaveBeenCalled();
  });

  it('attach-driven highlight survives the viewer closing (embedded host)', async () => {
    // The highlight is workbench membership (#1693): the explicit attach sets it, and viewer
    // state (open, closed, never opened) has no bearing on it.
    renderExplorer();
    fireEvent.click(screen.getByTestId('mock-attach'));
    // waitFor (not vi.waitFor) - see the useWorkBenchFiles mock comment above.
    await waitFor(() => expect(screen.getByTestId('mock-tree')).toHaveAttribute('data-selected', 'file-123'));

    act(() => useSessionLayoutStore.setState({ layout: 'hide' }));

    expect(screen.getByTestId('mock-tree')).toHaveAttribute('data-selected', 'file-123');
  });

  it('deep-linked articleId opens it the same way View does - preview only, no attach', async () => {
    renderExplorer({ articleId: 'deep-1' });
    await vi.waitFor(() => {
      expect(setSessionLayout).toHaveBeenCalledWith({
        layout: 'vertical',
        previewFile: expect.objectContaining({ id: 'deep-1' }),
        selectedArtifactId: 'deep-1',
      });
    });
    expect(setWorkBenchFiles).not.toHaveBeenCalled();
  });

  it('deep-linked article with a passage hands the cited excerpt to the viewer', async () => {
    renderExplorer({ articleId: 'deep-1', articlePassage: 'cited text' });
    await vi.waitFor(() =>
      expect(setSessionLayout).toHaveBeenCalledWith(
        expect.objectContaining({
          selectedArtifactId: 'deep-1',
          citedPassage: { fileId: 'deep-1', chunkId: 'unknown', passage: 'cited text' },
        })
      )
    );
  });

  it('deep-linked article with a blank passage opens the document without a cited passage', async () => {
    renderExplorer({ articleId: 'deep-1', articlePassage: '   ' });
    await vi.waitFor(() =>
      expect(setSessionLayout).toHaveBeenCalledWith(expect.objectContaining({ selectedArtifactId: 'deep-1' }))
    );
    expect(setSessionLayout.mock.calls.every(([arg]) => !('citedPassage' in (arg as object)))).toBe(true);
  });

  it('deep-linked article with a passage never writes a layout on an overlay host', async () => {
    renderExplorer({ chatEmbedded: false, articleId: 'deep-1', articlePassage: 'cited text' });
    await vi.waitFor(() => expect(screen.getByTestId('datalake-rail-viewer')).toBeInTheDocument());
    expect(setSessionLayout).not.toHaveBeenCalledWith(
      expect.objectContaining({ layout: expect.anything() as unknown as string })
    );
  });

  it('delete is offered only for a uniquely-resolved manageable lake', () => {
    renderExplorer();
    expect(screen.getByTestId('mock-tree')).toHaveAttribute('data-can-delete', 'true');
  });

  it('delete is not offered when the owning lake is not manageable', () => {
    lakesState.value = [
      { id: 'lake-1', name: 'Lake A', datalakeTag: 'datalake:lake-a', fileTagPrefix: 'lakea', canManage: false },
    ];
    renderExplorer();
    expect(screen.getByTestId('mock-tree')).toHaveAttribute('data-can-delete', 'false');
  });

  it('delete action confirms first, then fires the removal bound to the resolved lake', () => {
    renderExplorer();
    fireEvent.click(screen.getByTestId('mock-delete'));
    expect(removeFileMutate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('datalake-tree-removefile-confirm-btn'));
    expect(removeFileMutate).toHaveBeenCalledWith('file-123', expect.anything());
    // The mutation must target the lake the confirm dialog named - by the time it fires, the
    // hook has to have been (re)constructed with that lake's id, not the initial null.
    expect(removeFileLakeIds[removeFileLakeIds.length - 1]).toBe('lake-1');
  });

  it('promises the file stays in Files (and Undo) when the actor owns it', () => {
    mockFileOwnerId.value = 'owner-1'; // matches the mocked useUser's currentUser.id
    renderExplorer();
    fireEvent.click(screen.getByTestId('mock-delete'));
    expect(screen.getByTestId('datalake-tree-removefile-confirm').textContent).toMatch(/stays in your Files/);
    expect(screen.getByTestId('datalake-tree-removefile-confirm').textContent).toMatch(/Undo/);
  });

  it('does not promise "your Files" for a file the actor does not own - states only what is certain', () => {
    mockFileOwnerId.value = 'someone-else';
    renderExplorer();
    fireEvent.click(screen.getByTestId('mock-delete'));
    const text = screen.getByTestId('datalake-tree-removefile-confirm').textContent ?? '';
    expect(text).not.toMatch(/your Files/);
    expect(text).toMatch(/owner's Files/);
    expect(text).toMatch(/Undo/);
  });
});

describe('DataLakeExplorer - drag-and-drop discoverability (#839)', () => {
  it('advertises drag-to-add at rest, before any drag has started', () => {
    renderExplorer();

    // No drag is underway, so the drag-active overlay must stay hidden while the resting hint -
    // handed to the tree's footer, the only chrome this surface owns - carries the invitation.
    expect(screen.queryByTestId('opti-datalake-dropzone')).not.toBeInTheDocument();
    expect(screen.getByTestId('mock-tree')).toHaveAttribute('data-drop-hint', 'Drag files here to add');
  });

  it('raises the drag overlay once a file drag enters', () => {
    renderExplorer();

    fireEvent.dragEnter(screen.getByTestId('opti-datalake-explorer'), { dataTransfer: { types: ['Files'] } });

    expect(screen.getByTestId('opti-datalake-dropzone')).toBeInTheDocument();
  });

  it('confirms a successful drop with a toast naming the file count', async () => {
    renderExplorer();

    fireEvent.drop(screen.getByTestId('opti-datalake-explorer'), {
      dataTransfer: {
        types: ['Files'],
        items: [],
        files: [new File(['a'], 'a.txt'), new File(['b'], 'b.txt')],
      },
    });

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/^2 files /)));
  });
});

// The lake rail, the scoped-lake header and the honest empty states came off the retired
// /data-lakes page into the tree card's own chrome (#1943), so the explorer must hand them down.
describe('DataLakeExplorer - lake scope in chat mode (#1943)', () => {
  beforeEach(() => {
    lakesState.value = [
      { id: 'lake-1', name: 'Lake A', datalakeTag: 'datalake:lake-a', fileTagPrefix: 'lakea', canManage: true },
      { id: 'lake-2', name: 'Lake B', datalakeTag: 'datalake:lake-b', fileTagPrefix: 'lakeb', canManage: false },
    ];
    tagCountsState.tagCounts = [
      { tag: 'lakea:notes', count: 2 },
      { tag: 'lakeb:decks', count: 3 },
    ];
    tagCountsState.total = 5;
  });
  afterEach(() => {
    tagCountsState.tagCounts = [];
    tagCountsState.scoped = null;
    tagCountsState.scopedLoading = false;
    tagCountsState.scopedError = false;
    tagCountsState.scopedLakeIds = [];
    tagCountsState.total = 0;
  });

  // Prefixes are unique per creator only, so two creators' lakes can both use `docs`. The unscoped
  // payload is merged by prefix and cannot tell them apart; the selected lake's tree has to come
  // from the server's membership-scoped count.
  it("builds a selected lake's tree from the scoped count, not another creator's same-prefix lake", () => {
    lakesState.value = [
      { id: 'lake-1', name: 'Lake A', datalakeTag: 'datalake:lake-a', fileTagPrefix: 'docs', canManage: true },
      { id: 'lake-2', name: 'Lake B', datalakeTag: 'datalake:lake-b', fileTagPrefix: 'docs', canManage: false },
    ];
    tagCountsState.tagCounts = [
      { tag: 'docs:alpha', count: 1 },
      { tag: 'docs:beta', count: 1 },
    ];
    tagCountsState.scoped = [{ tag: 'docs:alpha', count: 1 }];
    renderExplorer();

    expect(tree()).toHaveAttribute('data-child-segments', 'docs:alpha,docs:beta');

    fireEvent.click(screen.getByTestId('datalake-lake-picker-btn'));
    fireEvent.click(screen.getByTestId('datalake-lake-picker-lake-lake-1'));

    expect(tree()).toHaveAttribute('data-child-segments', 'docs:alpha');
    expect(tagCountsState.scopedLakeIds.at(-1)).toEqual(['lake-1']);

    fireEvent.click(screen.getByTestId('mock-nav-docs/alpha'));
    expect(articleParams).toContainEqual({ tags: ['docs:alpha'], lakeId: ['lake-1'], limit: 50 });
  });

  it('shows the tree as loading, not the empty-lake CTA, while the scoped count is in flight', () => {
    tagCountsState.scopedLoading = true;
    renderExplorer();

    fireEvent.click(screen.getByTestId('datalake-lake-picker-btn'));
    fireEvent.click(screen.getByTestId('datalake-lake-picker-lake-lake-2'));

    expect(tree()).toHaveAttribute('data-loading', 'true');
    expect(screen.queryByTestId('datalake-tree-empty')).not.toBeInTheDocument();
  });

  // A failed scoped read leaves no tree data, and with an empty lake that would read as the
  // "lake is empty" CTA; the failure has to surface as the tree's error state instead.
  it('shows the tree error, not the empty-lake CTA, when the scoped count fails', () => {
    tagCountsState.tagCounts = [];
    tagCountsState.total = 0;
    tagCountsState.scopedError = true;
    renderExplorer();

    expect(tree()).toHaveAttribute('data-error', 'false');

    fireEvent.click(screen.getByTestId('datalake-lake-picker-btn'));
    fireEvent.click(screen.getByTestId('datalake-lake-picker-lake-lake-2'));

    expect(tree()).toHaveAttribute('data-error', 'true');
    expect(screen.queryByTestId('datalake-tree-empty')).not.toBeInTheDocument();
  });

  it('offers the lake picker in the tree, opening on the all-lakes scope', () => {
    renderExplorer();

    expect(screen.getByTestId('datalake-lake-picker-btn')).toHaveTextContent(/^\d+ lakes?/);
    // Unscoped, so every lake's branches are in the tree.
    expect(screen.getByTestId('mock-tree')).toHaveAttribute('data-segments', 'lakea,lakeb');
  });

  // A connector sync renames a lake and adds files server-side; with no manager open, nothing else
  // refreshes the picker's cached names and counts.
  it("refreshes the session's lake list and counts each time the picker opens", () => {
    pickerRefresh.refresh.mockClear();
    renderExplorer();
    expect(pickerRefresh.refresh).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('datalake-lake-picker-btn'));

    expect(pickerRefresh.refresh).toHaveBeenCalledTimes(1);
    expect(pickerRefresh.sessionIds.at(-1)).toBe('sess-1');
  });

  it('keeps the cached lake rows when a refresh read fails, instead of swapping in the error panel', () => {
    lakesState.isError = true;
    try {
      renderExplorer();
      fireEvent.click(screen.getByTestId('datalake-lake-picker-btn'));

      expect(screen.queryByTestId('datalake-lake-picker-error')).not.toBeInTheDocument();
      expect(screen.getByTestId('datalake-lake-picker-lake-lake-1')).toBeInTheDocument();
    } finally {
      lakesState.isError = false;
    }
  });

  // The tree is built purely from tag counts, which have nothing to seed a branch from for a
  // lake with zero files - so an accessible-but-empty lake used to vanish from it entirely (#3234).
  it('adds a row for an accessible lake with no tagged files yet, alongside populated ones (#3234)', () => {
    lakesState.value = [
      ...lakesState.value,
      { id: 'lake-3', name: 'Lake C', datalakeTag: 'datalake:lake-c', fileTagPrefix: 'lakec', canManage: true },
    ];
    renderExplorer();

    expect(screen.getByTestId('mock-tree')).toHaveAttribute('data-segments', 'lakea,lakeb,lakec');
  });

  // Narrowing the picker to THAT lake alone makes the whole scope empty again - the case the
  // seeding is deliberately withheld for (isScopeEmpty), so the existing "lake is empty, add
  // files" CTA still wins over a bare, action-less folder naming the same lake.
  it('keeps the richer empty-lake CTA when the picker scopes to it alone, rather than a bare row', () => {
    lakesState.value = [
      ...lakesState.value,
      { id: 'lake-3', name: 'Lake C', datalakeTag: 'datalake:lake-c', fileTagPrefix: 'lakec', canManage: true },
    ];
    renderExplorer();

    fireEvent.click(screen.getByTestId('datalake-lake-picker-btn'));
    fireEvent.click(screen.getByTestId('datalake-lake-picker-lake-lake-3'));

    expect(screen.getByTestId('datalake-tree-empty')).toHaveAttribute('data-variant', 'lake-empty');
    expect(screen.getByTestId('mock-tree')).toHaveAttribute('data-segments', '');
  });

  it('scopes the tree to the picked lake and drops the outgoing breadcrumb', () => {
    renderExplorer();

    fireEvent.click(screen.getByTestId('datalake-lake-picker-btn'));
    fireEvent.click(screen.getByTestId('datalake-lake-picker-lake-lake-2'));

    // Only lake B's prefix survives - the scoping the standalone page's rail used to do.
    expect(screen.getByTestId('mock-tree')).toHaveAttribute('data-segments', 'lakeb');
  });

  it('shows the scoped lake actions only once a specific lake is picked', () => {
    renderExplorer();
    expect(screen.queryByTestId('datalake-selected-lake-header')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('datalake-lake-picker-btn'));
    fireEvent.click(screen.getByTestId('datalake-lake-picker-lake-lake-1'));

    expect(screen.getByTestId('datalake-selected-lake-header')).toBeInTheDocument();
    // Add files is a manage capability; Configure deep-links the manager either way.
    expect(screen.getByTestId('datalake-selected-lake-addfiles-btn')).toBeInTheDocument();
    expect(screen.getByTestId('datalake-selected-lake-manage-btn')).toBeInTheDocument();
  });

  it('names a single scoped lake on the strip once, beside a My files toggle, with actions below', () => {
    libraryToggle.toggle.mockClear();
    renderExplorer();

    fireEvent.click(screen.getByTestId('datalake-lake-picker-btn'));
    fireEvent.click(screen.getByTestId('datalake-lake-picker-lake-lake-1'));

    expect(screen.getByTestId('datalake-active-scope-chip-lake-1')).toHaveTextContent('Lake A');
    // Removing the only lake would widen the scope to every lake.
    expect(screen.queryByTestId('datalake-active-scope-remove-lake-1')).not.toBeInTheDocument();
    expect(screen.getByTestId('datalake-selected-lake-header')).not.toHaveTextContent('Lake A');

    const myFiles = screen.getByTestId('datalake-active-scope-myfiles-chip');
    expect(myFiles).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(myFiles);
    expect(libraryToggle.toggle).toHaveBeenCalledTimes(1);
  });

  it('shows the all-lakes scope with its My files choice and no Clear once a session exists', () => {
    renderExplorer();

    expect(screen.getByTestId('datalake-active-scope-all')).toHaveTextContent('All data lakes');
    expect(screen.getByTestId('datalake-active-scope-myfiles-chip')).toBeInTheDocument();
    expect(screen.queryByTestId('datalake-active-scope-clear-btn')).not.toBeInTheDocument();
  });

  // Clicked, not just asserted present: the strip's handlers come from the wizard store, so a
  // rendered button proves nothing about whether the explorer wired the store through to it.
  it('drives the strip actions against the lake the picker scoped to', () => {
    renderExplorer();

    fireEvent.click(screen.getByTestId('datalake-lake-picker-btn'));
    fireEvent.click(screen.getByTestId('datalake-lake-picker-lake-lake-1'));

    fireEvent.click(screen.getByTestId('datalake-selected-lake-addfiles-btn'));
    expect(openWizardForLakeSpy).toHaveBeenCalledWith(expect.objectContaining({ id: 'lake-1' }));

    fireEvent.click(screen.getByTestId('datalake-selected-lake-manage-btn'));
    expect(navigateSpy).toHaveBeenCalledWith({
      to: '/lakes/$lakeId',
      params: { lakeId: 'lake-1' },
      search: { settings: 'settings' },
    });
    expect(openManagerSpy).not.toHaveBeenCalled();
  });

  it('opens a reader lake page without the settings sheet, from Configure and from the picker row', () => {
    renderExplorer();

    fireEvent.click(screen.getByTestId('datalake-lake-picker-btn'));
    fireEvent.click(screen.getByTestId('datalake-lake-picker-lake-lake-2'));
    fireEvent.click(screen.getByTestId('datalake-selected-lake-manage-btn'));
    expect(navigateSpy).toHaveBeenLastCalledWith({
      to: '/lakes/$lakeId',
      params: { lakeId: 'lake-2' },
      search: undefined,
    });

    fireEvent.click(screen.getByTestId('datalake-picker-open-page-lake-1'));
    expect(navigateSpy).toHaveBeenLastCalledWith({
      to: '/lakes/$lakeId',
      params: { lakeId: 'lake-1' },
      search: undefined,
    });
  });

  it('hands Configure to onConfigureLake when the host passes it', () => {
    const onConfigureLake = vi.fn();
    renderExplorer({ onConfigureLake });

    fireEvent.click(screen.getByTestId('datalake-lake-picker-btn'));
    fireEvent.click(screen.getByTestId('datalake-lake-picker-lake-lake-1'));
    fireEvent.click(screen.getByTestId('datalake-selected-lake-manage-btn'));

    expect(onConfigureLake).toHaveBeenCalledWith(expect.objectContaining({ id: 'lake-1' }));
    expect(navigateSpy).not.toHaveBeenCalled();
  });

  it('falls back to the all-lakes scope when the scoped lake leaves the list', () => {
    const { rerender } = renderExplorer();

    fireEvent.click(screen.getByTestId('datalake-lake-picker-btn'));
    fireEvent.click(screen.getByTestId('datalake-lake-picker-lake-lake-2'));
    expect(screen.getByTestId('datalake-lake-picker-btn')).toHaveTextContent('Lake B');

    // Archiving or deleting the scoped lake through Configure drops it from the list. The scope
    // must follow, rather than leaving the picker naming a lake nothing else is honouring.
    lakesState.value = [lakesState.value[0]];
    // The lake list is a query result, so it changes without any local state change - re-render
    // the way an invalidation would rather than by driving the UI.
    rerender(
      <TestWrapper>
        <DataLakeExplorer {...baseProps} />
      </TestWrapper>
    );
    fireEvent.click(screen.getByTestId('datalake-lake-picker-btn'));

    expect(screen.getByTestId('datalake-lake-picker-btn')).toHaveTextContent(/^\d+ lakes?/);
    expect(screen.queryByTestId('datalake-selected-lake-header')).not.toBeInTheDocument();
    expect(screen.getByTestId('mock-tree')).toHaveAttribute('data-segments', 'lakea,lakeb');
  });

  // /new: no session exists yet to write the scope onto, so the choice is parked in
  // usePendingLakeScope for the deferred creation (useCreateDataLakeSession) to pick up.
  describe('picking a scope before the session exists (/new)', () => {
    beforeEach(() => {
      sessionState.currentSessionId = null;
      sessionState.current = null;
      // Not reset by the outer suite (other tests only assert toHaveBeenCalledWith), so clear
      // here or this test would see calls the PRECEDING tests made against a real session.
      setLakeScopeSpy.mockClear();
    });

    it('parks the picked lake in usePendingLakeScope instead of writing to a session', () => {
      renderExplorer();

      fireEvent.click(screen.getByTestId('datalake-lake-picker-btn'));
      fireEvent.click(screen.getByTestId('datalake-lake-picker-lake-lake-1'));

      expect(usePendingLakeScope.getState().lakeTags).toEqual(['datalake:lake-a']);
      // Nothing to persist yet - useSetLakeScope no-ops without a session.
      expect(setLakeScopeSpy).not.toHaveBeenCalled();
    });

    it('scopes the tree to the pending lake, matching what a real session would show', () => {
      renderExplorer();

      fireEvent.click(screen.getByTestId('datalake-lake-picker-btn'));
      fireEvent.click(screen.getByTestId('datalake-lake-picker-lake-lake-1'));

      expect(screen.getByTestId('datalake-lake-picker-btn')).toHaveTextContent('Lake A');
      expect(screen.getByTestId('mock-tree')).toHaveAttribute('data-segments', 'lakea');
    });
  });

  // The picker's per-lake count is membership-based while the tree is built from prefix tags, so
  // a member with no taxonomy tag was counted and then shown nowhere. The bucket is what makes
  // that file reachable rather than merely counted (#2031).
  describe('uncategorized bucket', () => {
    beforeEach(() => {
      tagCountsState.uncategorizedFileCounts = { 'datalake:lake-a': 1 };
      uncategorizedState.files = [{ id: 'loose-1', fileName: 'no-tags.pdf' }];
      uncategorizedState.enabled = [];
      uncategorizedState.isError = false;
      uncategorizedState.total = undefined;
      uncategorizedState.lakeIds = [];
      uncategorizedState.isLoading = false;
      articleParams.length = 0;
    });
    afterEach(() => {
      tagCountsState.uncategorizedFileCounts = {};
      uncategorizedState.files = [];
    });

    const scopeToLakeA = () => {
      fireEvent.click(screen.getByTestId('datalake-lake-picker-btn'));
      fireEvent.click(screen.getByTestId('datalake-lake-picker-lake-lake-1'));
    };

    it('hands the tree the scoped lake bucket count, from the same payload the picker reads', () => {
      renderExplorer();
      scopeToLakeA();

      expect(tree()).toHaveAttribute('data-uncategorized-count', '1');
    });

    it('offers no bucket for a scoped lake whose members are all categorized', () => {
      tagCountsState.uncategorizedFileCounts = { 'datalake:lake-a': 0 };
      renderExplorer();
      scopeToLakeA();

      expect(tree()).toHaveAttribute('data-uncategorized-count', '');
    });

    it('offers no root bucket in the all-lakes scope, only inside a lake folder', () => {
      renderExplorer();

      expect(tree()).toHaveAttribute('data-uncategorized-count', '');

      nav(['lakea']);

      expect(tree()).toHaveAttribute('data-uncategorized-count', '1');
      expect(tree()).toHaveAttribute('data-uncategorized-depth', '1');
    });

    it("reads that lake's own bucket files, by its id, once opened from the merged tree", () => {
      renderExplorer();
      nav(['lakea']);

      expect(uncategorizedState.enabled.every(on => !on)).toBe(true);

      nav(['lakea', U]);

      expect(uncategorizedState.lakeIds.at(-1)).toBe('lake-1');
      expect(tree()).toHaveAttribute('data-uncategorized-files', 'loose-1');
    });

    it('counts the opened bucket by the fetched total, so the row cannot say 0 while files are listed', () => {
      tagCountsState.uncategorizedFileCounts = { 'datalake:lake-a': 0 };
      uncategorizedState.total = 3;
      renderExplorer();
      nav(['lakea', U]);

      expect(tree()).toHaveAttribute('data-uncategorized-count', '3');
    });

    it('shows the tree loading while the opened bucket is still fetching', () => {
      uncategorizedState.isLoading = true;
      renderExplorer();
      nav(['lakea', U]);

      expect(tree()).toHaveAttribute('data-loading', 'true');
    });

    it('a closed row shows the tag-count figure, not a cached fetched total', () => {
      uncategorizedState.total = 3;
      renderExplorer();
      nav(['lakea']);

      expect(tree()).toHaveAttribute('data-uncategorized-count', '1');
    });

    it('skips the leaf articles fetch in a lake folder that holds only its bucket', () => {
      renderExplorer();
      nav(['lakea']);

      expect(articleParams.some(p => p?.tags?.includes('lakea'))).toBe(false);
    });

    it('keeps the bucket open at count 0 in the merged view, with its depth and lake id', () => {
      tagCountsState.uncategorizedFileCounts = { 'datalake:lake-a': 0 };
      renderExplorer();
      nav(['lakea', U]);

      expect(tree()).toHaveAttribute('data-uncategorized-count', '0');
      expect(tree()).toHaveAttribute('data-uncategorized-depth', '1');
      expect(uncategorizedState.lakeIds.at(-1)).toBe('lake-1');
    });

    it('keeps a lake-scoped bucket at the root, with no depth', () => {
      renderExplorer();
      scopeToLakeA();

      expect(tree()).toHaveAttribute('data-uncategorized-depth', '');
    });

    it('tells the tree a failed bucket read failed, rather than letting it render as empty', () => {
      // The row the user just clicked promised a count, so an empty file list would read as
      // "they are gone" - a failed read must never borrow the empty state's meaning.
      uncategorizedState.isError = true;
      uncategorizedState.files = [];
      renderExplorer();
      scopeToLakeA();

      expect(tree()).toHaveAttribute('data-error', 'false');

      nav([U]);

      expect(tree()).toHaveAttribute('data-error', 'true');
    });

    it('fetches the bucket files only once it is opened, not to render its count', () => {
      renderExplorer();
      scopeToLakeA();

      // The count alone renders the row, so the list must stay unfetched until someone opens it.
      expect(uncategorizedState.enabled.every(on => !on)).toBe(true);
      expect(tree()).toHaveAttribute('data-uncategorized-files', '');

      nav([U]);

      expect(uncategorizedState.enabled.at(-1)).toBe(true);
      expect(tree()).toHaveAttribute('data-uncategorized-files', 'loose-1');
    });
  });

  // `lakeScopeExplicit` disambiguates an EMPTY retrievalTags only (Mongoose hydrates an unset
  // array to []), so a non-empty scope is authoritative without it. These two cover the arms the
  // picker cannot produce itself but retrieval honours all the same.
  it('shows a scope this surface did not set, so the picker cannot claim every lake over one', () => {
    // How a derived scope (attaching a lake file, sessionService/update.ts) and an API-created
    // test chat (useStartChatWithLakes) both arrive: tags set, flag absent.
    sessionState.current = { id: 'sess-1', retrievalTags: ['datalake:lake-b'], lakeScopeExplicit: undefined };
    renderExplorer();

    expect(screen.getByTestId('datalake-lake-picker-label')).toHaveTextContent('Lake B');
    expect(tree()).toHaveAttribute('data-segments', 'lakeb');
  });

  it('names a session lake that is absent from the panel list instead of reading as the all-lakes scope', () => {
    lakesState.unscoped = [
      {
        id: 'lake-x',
        name: 'Org External Lake',
        datalakeTag: 'datalake:lake-x',
        fileTagPrefix: 'lakex',
        canManage: true,
      },
    ];
    sessionState.current = { id: 'sess-1', retrievalTags: ['datalake:lake-x'], lakeScopeExplicit: false };
    renderExplorer();

    expect(screen.getByTestId('datalake-lake-picker-label')).toHaveTextContent('Org External Lake');
  });

  it('calls the deliberate empty scope what it is, rather than the all-lakes scope it inverts', () => {
    sessionState.current = { id: 'sess-1', retrievalTags: [], lakeScopeExplicit: true };
    renderExplorer();

    expect(screen.getByTestId('datalake-lake-picker-label')).toHaveTextContent('No data lakes');
    // The strip is the escape hatch: the tree stays browsable so the user can reach a lake again,
    // which means the tree itself cannot report this state.
    expect(screen.getByTestId('datalake-active-scope-none')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('datalake-active-scope-clear-btn'));
    expect(setLakeScopeSpy).toHaveBeenCalledWith([]);
  });

  it('withholds Add files on a lake the caller cannot manage', () => {
    renderExplorer();

    fireEvent.click(screen.getByTestId('datalake-lake-picker-btn'));
    fireEvent.click(screen.getByTestId('datalake-lake-picker-lake-lake-2'));

    expect(screen.getByTestId('datalake-selected-lake-header')).toBeInTheDocument();
    expect(screen.queryByTestId('datalake-selected-lake-addfiles-btn')).not.toBeInTheDocument();
  });
});

describe('DataLakeExplorer - honest empty states in chat mode (#1943)', () => {
  it('offers create-first when the caller genuinely has no lakes', () => {
    lakesState.value = [];
    renderExplorer({ onCreateLake: vi.fn() });

    const empty = screen.getByTestId('datalake-tree-empty');
    expect(empty).toHaveAttribute('data-variant', 'no-lakes');
    expect(screen.getByTestId('datalake-tree-empty-create-btn')).toBeInTheDocument();
  });

  it('hands the tree no empty state while there is something to browse', () => {
    lakesState.value = [
      { id: 'lake-1', name: 'Lake A', datalakeTag: 'datalake:lake-a', fileTagPrefix: 'lakea', canManage: true },
    ];
    tagCountsState.tagCounts = [{ tag: 'lakea:notes', count: 2 }];
    tagCountsState.total = 2;
    renderExplorer();

    expect(screen.queryByTestId('datalake-tree-empty')).not.toBeInTheDocument();

    tagCountsState.tagCounts = [];
    tagCountsState.total = 0;
  });

  // Regression guard for #3234's fix: seeding a lake's zero-count row must never fire when the
  // WHOLE scope has nothing to browse, or it would silently swap this CTA for a bare, unclickable
  // folder naming the caller's one (empty) lake.
  it('withholds the seeded empty-lake row when the whole scope has nothing to browse, keeping this CTA', () => {
    lakesState.value = [
      { id: 'lake-1', name: 'Lake A', datalakeTag: 'datalake:lake-a', fileTagPrefix: 'lakea', canManage: true },
    ];
    renderExplorer();

    expect(screen.getByTestId('datalake-tree-empty')).toHaveAttribute('data-variant', 'all-lakes-empty');
    expect(tree()).toHaveAttribute('data-segments', '');
  });

  it('forwards a caller-owned lake chat creator to the empty state', () => {
    const startChatForLake = vi.fn().mockResolvedValue(undefined);
    lakesState.value = [
      { id: 'lake-1', name: 'Lake A', datalakeTag: 'datalake:lake-a', fileTagPrefix: 'lakea', canManage: true },
    ];
    renderExplorer({ startChatForLake });

    expect(emptyStateProps.last?.startChatForLake).toBe(startChatForLake);
  });

  describe('lake-prefix lookup handed to the tree', () => {
    beforeEach(() => {
      uncategorizedState.enabled = [];
      uncategorizedState.lakeIds = [];
      lakesState.isLoading = false;
      lakesState.isError = false;
    });
    afterEach(() => {
      tagCountsState.tagCounts = [];
      tagCountsState.total = 0;
      tagCountsState.lakeFileCounts = {};
      tagCountsState.uncategorizedFileCounts = {};
    });

    const LEGAL = { id: 'l1', name: 'Legal Vault', datalakeTag: 'datalake:legal', fileTagPrefix: 'acme:legal:' };

    it('offers no bucket at all when two lakes are selected, and never enables the per-lake fetch', () => {
      lakesState.value = [
        { id: 'lake-1', name: 'Lake A', datalakeTag: 'datalake:lake-a', fileTagPrefix: 'lakea', canManage: true },
        { id: 'lake-2', name: 'Lake B', datalakeTag: 'datalake:lake-b', fileTagPrefix: 'lakeb', canManage: true },
      ];
      sessionState.current = {
        id: 'sess-1',
        retrievalTags: ['datalake:lake-a', 'datalake:lake-b'],
        lakeScopeExplicit: true,
      };
      tagCountsState.uncategorizedFileCounts = { 'datalake:lake-a': 2, 'datalake:lake-b': 2 };
      renderExplorer();
      expect(tree()).toHaveAttribute('data-uncategorized-count', '');

      nav(['lakea']);
      expect(tree()).toHaveAttribute('data-uncategorized-count', '');
      nav(['lakea', U]);
      expect(uncategorizedState.enabled.every(on => !on)).toBe(true);
    });

    it('pins a multi-segment lake prefix bucket at its full path depth', () => {
      lakesState.value = [{ ...LEGAL, canManage: true }];
      tagCountsState.uncategorizedFileCounts = { 'datalake:legal': 4 };
      renderExplorer();

      expect(tree()).toHaveAttribute('data-uncategorized-count', '');
      nav(['acme', 'legal']);

      expect(tree()).toHaveAttribute('data-uncategorized-count', '4');
      expect(tree()).toHaveAttribute('data-uncategorized-depth', '2');
    });

    it('offers no bucket at a prefix two lakes share', () => {
      lakesState.value = [
        { ...LEGAL, canManage: true },
        { ...LEGAL, id: 'l2', name: 'Legal Copy', datalakeTag: 'datalake:legal2', canManage: true },
      ];
      tagCountsState.uncategorizedFileCounts = { 'datalake:legal': 4, 'datalake:legal2': 4 };
      renderExplorer();
      nav(['acme', 'legal']);

      expect(tree()).toHaveAttribute('data-uncategorized-count', '');
    });

    it('waits on the lake list instead of rendering an empty bucket when it is opened first', () => {
      lakesState.isLoading = true;
      renderExplorer();
      expect(tree()).toHaveAttribute('data-loading', 'false');

      nav(['lakea', U]);
      expect(tree()).toHaveAttribute('data-loading', 'true');
    });

    it('surfaces a failed lake list as an error while the bucket is open', () => {
      lakesState.isError = true;
      // A first load that failed has no data; a failed refresh keeps the cached rows instead.
      lakesState.value = undefined as unknown as unknown[];
      renderExplorer();
      nav(['lakea', U]);

      expect(tree()).toHaveAttribute('data-error', 'true');
    });

    it('maps a multi-segment prefix by its full path to the lake name', () => {
      lakesState.value = [
        { id: 'l1', name: 'Legal Vault', datalakeTag: 'datalake:legal', fileTagPrefix: 'acme:legal:', canManage: true },
      ];
      tagCountsState.tagCounts = [{ tag: 'acme:legal:nda', count: 2 }];
      tagCountsState.total = 2;
      tagCountsState.lakeFileCounts = { 'datalake:legal': 2 };
      renderExplorer();

      expect(JSON.parse(tree().dataset.lakeLabels!)).toEqual({
        'acme:legal': 'Legal Vault',
        lakea: null,
      });
      expect(tree()).toHaveAttribute('data-lake-counts', '{"datalake:legal":2}');
    });

    it('leaves a prefix shared by two accessible lakes unmapped while mapping a unique one', () => {
      lakesState.value = [
        { id: 'l1', name: 'Lake A', datalakeTag: 'datalake:a', fileTagPrefix: 'lakea:', canManage: true },
        { id: 'l2', name: 'Lake A Copy', datalakeTag: 'datalake:a2', fileTagPrefix: 'lakea', canManage: true },
        { id: 'l3', name: 'Legal Vault', datalakeTag: 'datalake:legal', fileTagPrefix: 'acme:legal:', canManage: true },
      ];
      tagCountsState.tagCounts = [
        { tag: 'lakea:notes', count: 2 },
        { tag: 'acme:legal:nda', count: 1 },
      ];
      tagCountsState.total = 3;
      renderExplorer();

      expect(JSON.parse(tree().dataset.lakeLabels!)).toEqual({
        'acme:legal': 'Legal Vault',
        lakea: null,
      });
    });
  });
});

describe('buildLakePrefixLookup', () => {
  const lake = (name: string, datalakeTag: string, fileTagPrefix: string) => ({
    id: datalakeTag,
    name,
    datalakeTag,
    fileTagPrefix,
  });
  const entries = (m: Map<string, { name: string }>) => Object.fromEntries([...m].map(([k, v]) => [k, v.name]));

  it('keys a lake by its normalized prefix path', () => {
    expect(entries(buildLakePrefixLookup([lake('Legal Vault', 'datalake:legal', 'acme:legal:')]))).toEqual({
      'acme:legal': 'Legal Vault',
    });
  });

  it('omits a prefix two lakes hold, even when only one is in scope', () => {
    const a = lake('A', 'datalake:a', 'shared:');
    const b = lake('B', 'datalake:b', 'shared');
    expect(entries(buildLakePrefixLookup([a, b]))).toEqual({});
    expect(entries(buildLakePrefixLookup([a, b], [a]))).toEqual({});
  });

  it('omits a prefix that nests another lake, whose files sit under it', () => {
    const outer = lake('Outer', 'datalake:outer', 'acme:');
    const inner = lake('Inner', 'datalake:inner', 'acme:legal:');
    expect(entries(buildLakePrefixLookup([outer, inner]))).toEqual({ 'acme:legal': 'Inner' });
  });

  it('maps only lakes in scope', () => {
    const outer = lake('Outer', 'datalake:outer', 'acme:');
    const inner = lake('Inner', 'datalake:inner', 'acme:legal:');
    const other = lake('Other', 'datalake:other', 'zeta:');
    expect(entries(buildLakePrefixLookup([outer, inner, other], [inner]))).toEqual({ 'acme:legal': 'Inner' });
    expect(entries(buildLakePrefixLookup([outer, inner, other], [other]))).toEqual({ zeta: 'Other' });
  });
});

describe('DataLakeExplorer phone layout', () => {
  const body = () => document.querySelector('.datalake-explorer-body');
  const showTree = () => screen.queryByTestId('datalake-mobile-show-tree-btn');
  const showChat = () => screen.queryByTestId('datalake-mobile-show-chat-btn');
  const sidePadding = (el: Element, side: 'paddingLeft' | 'paddingRight') => parseFloat(getComputedStyle(el)[side]);

  beforeEach(() => {
    vi.clearAllMocks();
    activeNotebook.value = { onScreen: true, sessionId: 'sess-1' };
    workBenchState.files = [];
    addToNotebookContext.mockResolvedValue(true);
    mockIsMobile.value = true;
  });

  it('opens an existing chat on the chat pane and switches panes without turning Data Lake mode off', () => {
    renderExplorer();
    expect(body()).toHaveAttribute('data-mobile-pane', 'chat');
    expect(showChat()).toBeNull();

    expect(screen.getByTestId('mock-tree')).toHaveAttribute('data-display', 'none');
    expect(screen.getByTestId('datalake-chat-pane')).toHaveStyle({ display: 'flex' });

    fireEvent.click(showTree()!);
    expect(body()).toHaveAttribute('data-mobile-pane', 'tree');
    expect(showTree()).toBeNull();
    expect(screen.getByTestId('mock-tree')).toHaveAttribute('data-display', 'flex');
    expect(screen.getByTestId('datalake-chat-pane')).toHaveStyle({ display: 'none' });

    fireEvent.click(showChat()!);
    expect(body()).toHaveAttribute('data-mobile-pane', 'chat');
    expect(setModeSpy).not.toHaveBeenCalled();
  });

  it('switches to the chat pane when a session starts while the tree is showing', () => {
    sessionState.currentSessionId = null;
    const { rerender } = renderExplorer();
    expect(body()).toHaveAttribute('data-mobile-pane', 'tree');

    sessionState.currentSessionId = 'sess-1';
    rerender(
      <TestWrapper>
        <DataLakeExplorer {...baseProps} />
      </TestWrapper>
    );
    expect(body()).toHaveAttribute('data-mobile-pane', 'chat');
  });

  it('keeps the tree pane when the viewport crosses the phone breakpoint', () => {
    const { rerender } = renderExplorer();
    fireEvent.click(showTree()!);
    const rerenderExplorer = () =>
      rerender(
        <TestWrapper>
          <DataLakeExplorer {...baseProps} />
        </TestWrapper>
      );

    mockIsMobile.value = false;
    rerenderExplorer();
    expect(showTree()).toBeNull();
    mockIsMobile.value = true;
    rerenderExplorer();
    expect(body()).toHaveAttribute('data-mobile-pane', 'tree');
  });

  it('stays on the tree pane when the attach is refused', async () => {
    renderExplorer();
    fireEvent.click(showTree()!);
    addToNotebookContext.mockResolvedValue(false);
    fireEvent.click(screen.getByTestId('mock-attach'));
    await waitFor(() => expect(addToNotebookContext).toHaveBeenCalled());
    expect(body()).toHaveAttribute('data-mobile-pane', 'tree');
  });

  it('opens on the tree pane when there is no session yet', () => {
    sessionState.currentSessionId = null;
    renderExplorer();
    expect(body()).toHaveAttribute('data-mobile-pane', 'tree');
  });

  it('lands on the chat pane after attaching a file', async () => {
    renderExplorer();
    fireEvent.click(showTree()!);
    fireEvent.click(screen.getByTestId('mock-attach'));
    await waitFor(() => expect(body()).toHaveAttribute('data-mobile-pane', 'chat'));
  });

  it('lands on the chat pane, where the embedded viewer lives, after viewing a file', () => {
    renderExplorer();
    fireEvent.click(showTree()!);
    fireEvent.click(screen.getByTestId('mock-view'));
    expect(body()).toHaveAttribute('data-mobile-pane', 'chat');
  });

  // jsdom has no layout, so the 375px phone geometry is worked from the body's computed padding:
  // the phone composer is 100vw wide (SessionBottom), so it starts at the left padding and its
  // right edge must not pass the body's inner right edge, where overflow:hidden clips it.
  it('runs the chat pane edge to edge so the 375px composer is not shifted 12px right or clipped', () => {
    const viewport = 375;
    renderExplorer();
    const composerLeft = sidePadding(body()!, 'paddingLeft');
    const visibleRight = viewport - sidePadding(body()!, 'paddingRight');
    expect(composerLeft).toBe(0);
    expect(composerLeft + viewport).toBeLessThanOrEqual(visibleRight);
    expect(getComputedStyle(body()!).transition).toBe('none');
    // The switch keeps its place above the chat.
    expect(sidePadding(showTree()!.parentElement!, 'paddingLeft')).toBe(12);
    expect(sidePadding(showTree()!.parentElement!, 'paddingRight')).toBe(12);
  });

  it('keeps the 12px gutters around the tree pane', () => {
    renderExplorer();
    fireEvent.click(showTree()!);
    expect(sidePadding(body()!, 'paddingLeft')).toBe(12);
    expect(sidePadding(body()!, 'paddingRight')).toBe(12);
    expect(sidePadding(showChat()!.parentElement!, 'paddingLeft')).toBe(0);
  });

  it('keeps the side-by-side layout on an overlay host', () => {
    renderExplorer({ chatEmbedded: false });
    expect(body()).not.toHaveAttribute('data-mobile-pane');
    expect(showTree()).toBeNull();
    expect(showChat()).toBeNull();
  });

  it('shows both panes and no switch on wider screens', () => {
    mockIsMobile.value = false;
    renderExplorer();
    expect(body()).not.toHaveAttribute('data-mobile-pane');
    expect(showTree()).toBeNull();
    expect(showChat()).toBeNull();
    expect(screen.getByTestId('mock-tree')).toBeInTheDocument();
    expect(screen.getByTestId('my-chat')).toBeInTheDocument();
    expect(screen.getByTestId('mock-tree')).toHaveAttribute('data-display', '');
    expect(sidePadding(body()!, 'paddingLeft')).toBe(12);
    expect(sidePadding(body()!, 'paddingRight')).toBe(12);
    expect(getComputedStyle(body()!).transition).toBe('padding-left 0.2s ease');
  });
});
