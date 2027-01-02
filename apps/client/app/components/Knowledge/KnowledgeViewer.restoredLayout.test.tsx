// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, act, cleanup, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, skipToken, useQuery } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { HtmlArtifact, IFabFileDocument } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import { fabFileKeys } from '@client/app/hooks/data/fabFileKeys';

const appTheme = extendTheme({ ...getThemeConfig() });

const h = vi.hoisted(() => ({
  currentSessionId: 'session-A' as string | null,
  currentSession: null as { id: string; knowledgeIds?: string[] } | null,
  messageFiles: [] as Array<Record<string, unknown>>,
  systemFilesLoading: false,
}));

vi.mock('@client/app/components/explore/ArtifactSharePrompt', () => ({ ArtifactSharePrompt: () => null }));
vi.mock('@client/app/contexts/SessionsContext', async () => {
  const { create } = await import('zustand');
  const emptyFiles: IFabFileDocument[] = [];
  const useWorkBenchStore = create<{
    sessionStates: Record<
      string,
      { workBenchFiles: IFabFileDocument[]; fabFiles: IFabFileDocument[]; hydrated: boolean }
    >;
  }>(() => ({ sessionStates: {} }));
  return {
    useSessions: () => ({ currentSession: h.currentSession, currentSessionId: h.currentSessionId }),
    useWorkBenchStore,
    useWorkBenchFiles: (sessionId: string | null) =>
      useWorkBenchStore(state => state.sessionStates[sessionId ?? '']?.workBenchFiles ?? emptyFiles),
    useSystemPromptFiles: () => ({ systemFiles: [], isLoading: h.systemFilesLoading }),
    useWorkBenchActions: () => ({ setWorkBenchFiles: vi.fn() }),
  };
});
vi.mock('@client/app/hooks/useMessageFiles', () => ({ useMessageFiles: () => h.messageFiles }));
vi.mock('@client/app/contexts/WebsocketContext', () => ({
  useWebsocket: () => ({ subscribeToAction: () => () => {} }),
}));
vi.mock('@client/app/contexts/LLMContext', () => ({
  useLLM: (selector: (s: { model: string }) => unknown) => selector({ model: 'test-model' }),
}));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (selector: (s: { currentUser: { id: string; organizationId: string } }) => unknown) =>
    selector({ currentUser: { id: 'user-1', organizationId: 'org-1' } }),
}));
vi.mock('@client/app/components/Credits/AccountSelector', () => ({ useSelectedAccount: () => null }));
vi.mock('@client/app/hooks/usePublishShare', () => ({
  usePublishShare: () => ({ publishAndShare: vi.fn(), modal: null }),
}));
vi.mock('@client/app/hooks/useAdminTools', () => ({ useAdminTools: () => ({ canUseAdminTools: false }) }));
vi.mock('@client/app/hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('@client/app/hooks/data/artifacts', () => ({ useArtifact: () => ({ data: undefined }) }));
vi.mock('@client/app/hooks/useArtifactPersistence', () => ({ useArtifactPersistence: () => ({ isPersisted: false }) }));
vi.mock('@client/app/utils/fabFileUtils', () => ({ getContentFromFabfile: vi.fn().mockResolvedValue('') }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn() } }));

vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('react-syntax-highlighter', () => ({ Prism: () => null }));
vi.mock('react-syntax-highlighter/dist/esm/styles/prism', () => ({ oneDark: {} }));
vi.mock('@client/app/components/ProfileModal/ContentPreviewModal', () => ({ default: () => null }));
vi.mock('./EditFileDialog', () => ({ default: () => null }));
vi.mock('./DiffPreview', () => ({ default: () => null }));
vi.mock('./TextViewer', () => ({ default: () => <div data-testid="text-viewer" /> }));
vi.mock('./MarkdownViewer', () => ({ default: () => null, UnmarkedCitedPassage: () => null }));
vi.mock('./DOCXViewer', () => ({ default: () => null }));
vi.mock('./CSVViewer', () => ({ default: () => null }));
vi.mock('./JSONViewer', () => ({ default: () => null }));
vi.mock('./XLSXViewer', () => ({ default: () => null }));
vi.mock('../Charts/MermaidChart', () => ({ default: () => null }));
vi.mock('../Charts/RechartsRenderer', () => ({ default: () => null }));
vi.mock('../Chess/ChessBoard', () => ({ default: () => null }));
vi.mock('../Chess/InteractiveChessBoard', () => ({ default: () => null }));
vi.mock('../common/DownloadMenu', () => ({ default: () => null, downloadFile: vi.fn(), copyToClipboard: vi.fn() }));

import KnowledgeViewer, { setKnowledgeViewer } from './KnowledgeViewer';
import { useWorkBenchStore } from '@client/app/contexts/SessionsContext';
import useSessionLayout, { setSessionLayout, type ArtifactData } from '@client/app/hooks/useSessionLayout';

const EMPTY_STATE_TESTID = 'knowledge-viewer-empty-state';
const RESTORING_TESTID = 'knowledge-viewer-restoring';
const FLYER_ID = 'artifact_html_plant-swap-flyer_1764633600000_0';

const flyer: ArtifactData = {
  type: 'html',
  id: FLYER_ID,
  mimeType: 'text/html',
  content: {
    id: FLYER_ID,
    type: 'html',
    title: 'Plant swap flyer',
    content: '<h1>Plant swap on Saturday</h1>',
    metadata: { sanitized: true, allowedScripts: [] },
    createdAt: new Date('2026-12-02T00:00:00.000Z'),
    updatedAt: new Date('2026-12-02T00:00:00.000Z'),
  } as HtmlArtifact,
};

const textFile = (id: string) => ({
  id,
  fileName: `${id}.txt`,
  mimeType: 'text/plain',
  fileUrl: `https://files.example.test/${id}.txt`,
  fileSize: 12,
  createdAt: '2026-01-01T00:00:00.000Z',
});

// Drive the same per-session bucket both the file hook and the hydration selector observe.
const setWorkbench = (sessionId: string, files: ReturnType<typeof textFile>[], hydrated: boolean) => {
  useWorkBenchStore.setState(state => ({
    sessionStates: {
      ...state.sessionStates,
      [sessionId]: {
        workBenchFiles: files as unknown as IFabFileDocument[],
        fabFiles: [],
        hydrated,
      },
    },
  }));
};

/**
 * A page load: the persisted slice is read back from localStorage exactly as the persist middleware
 * does on boot, so the pane's layout and selection survive while recentArtifacts (not persisted)
 * starts empty.
 */
const reloadWithStoredLayout = async (layout: string) => {
  useSessionLayout.setState({ layout: 'hide', recentArtifacts: [], artifactData: undefined, previewFile: null });
  window.localStorage.setItem(
    'layout-control',
    JSON.stringify({ state: { layout, selectedArtifactId: FLYER_ID, artifactData: flyer }, version: 0 })
  );
  await useSessionLayout.persist.rehydrate();
};

/** The message-files query for the session has answered (it is empty unless h.messageFiles says otherwise). */
const settledClient = (sessionId: string) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(fabFileKeys.ownBySession(sessionId), h.messageFiles);
  return client;
};

const ui = (client: QueryClient, props: React.ComponentProps<typeof KnowledgeViewer> = {}) => (
  <QueryClientProvider client={client}>
    <CssVarsProvider theme={appTheme}>
      <KnowledgeViewer {...props} />
    </CssVarsProvider>
  </QueryClientProvider>
);

describe('KnowledgeViewer pane restored on page load', () => {
  beforeEach(() => {
    useWorkBenchStore.setState({ sessionStates: {} });
    h.currentSessionId = 'session-A';
    h.currentSession = { id: 'session-A', knowledgeIds: [] };
    h.messageFiles = [];
    h.systemFilesLoading = false;
    setKnowledgeViewer({ selectedTabIndex: 0, showLineNumbers: false });
  });

  afterEach(() => {
    cleanup();
    window.localStorage.removeItem('layout-control');
  });

  it('closes a restored pane whose artifact tabs did not survive the reload, instead of showing the empty state', async () => {
    // The chat still shows the flyer's card, but the viewer only ever learns of an artifact
    // through recentArtifacts, which a reload empties.
    await reloadWithStoredLayout('vertical');
    expect(useSessionLayout.getState().layout).toBe('vertical');
    expect(useSessionLayout.getState().recentArtifacts).toEqual([]);

    render(ui(settledClient('session-A')));
    await act(async () => {});

    expect(useSessionLayout.getState().layout).toBe('hide');
    expect(useSessionLayout.getState().layoutRestoredOnLoad).toBe(false);
  });

  it('keeps a restored pane open while the session files are still loading', async () => {
    await reloadWithStoredLayout('vertical');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(ui(client));
    await act(async () => {});

    expect(useSessionLayout.getState().layout).toBe('vertical');

    h.messageFiles = [textFile('file-a')];
    await act(async () => {
      client.setQueryData(fabFileKeys.ownBySession('session-A'), h.messageFiles);
    });

    // react-query flushes observer updates on a timer, so wait for the decision to land.
    await waitFor(() => expect(useSessionLayout.getState().layoutRestoredOnLoad).toBe(false));
    expect(useSessionLayout.getState().layout).toBe('vertical');
    expect(screen.queryByTestId(EMPTY_STATE_TESTID)).toBeNull();
  });

  it('closes a restored empty pane when the message files request failed', async () => {
    await reloadWithStoredLayout('vertical');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await client.prefetchQuery({
      queryKey: fabFileKeys.ownBySession('session-A'),
      queryFn: () => Promise.reject(new Error('files request failed')),
    });

    render(ui(client));
    await act(async () => {});

    expect(useSessionLayout.getState().layout).toBe('hide');
  });

  it('keeps a restored pane open while the session doc is not loaded yet', async () => {
    await reloadWithStoredLayout('vertical');
    h.currentSession = null;

    render(ui(settledClient('session-A')));
    await act(async () => {});

    expect(useSessionLayout.getState().layout).toBe('vertical');
    expect(useSessionLayout.getState().layoutRestoredOnLoad).toBe(true);
  });

  it('shows a loading state, not the empty copy, while a restored pane waits for the session doc', async () => {
    await reloadWithStoredLayout('vertical');
    h.currentSession = null;

    render(ui(settledClient('session-A')));
    await act(async () => {});

    expect(screen.getByTestId(RESTORING_TESTID)).toBeTruthy();
    expect(screen.getByLabelText('Loading notebook')).toBeTruthy();
    expect(screen.getByTestId('knowledge-viewer-empty-close')).toBeTruthy();
    expect(screen.queryByTestId(EMPTY_STATE_TESTID)).toBeNull();
    expect(screen.queryByText('No files or artifacts yet')).toBeNull();
  });

  it('shows the empty state for a restored pane that has no session id, where nothing will load', async () => {
    await reloadWithStoredLayout('vertical');
    h.currentSessionId = null;
    h.currentSession = null;

    render(ui(settledClient('session-A')));
    await act(async () => {});

    expect(screen.getByTestId(EMPTY_STATE_TESTID)).toBeTruthy();
    expect(screen.getByText('No files or artifacts yet')).toBeTruthy();
    expect(screen.queryByTestId(RESTORING_TESTID)).toBeNull();
  });

  it('shows the loading state on a reload while the context id is unset but the route names the notebook', async () => {
    await reloadWithStoredLayout('vertical');
    h.currentSessionId = null;
    h.currentSession = null;

    render(ui(settledClient('session-A'), { routeSessionId: 'session-A' }));
    await act(async () => {});

    expect(screen.getByTestId(RESTORING_TESTID)).toBeTruthy();
    expect(screen.getByLabelText('Loading notebook')).toBeTruthy();
    expect(screen.queryByTestId(EMPTY_STATE_TESTID)).toBeNull();
    expect(screen.queryByText('No files or artifacts yet')).toBeNull();
  });

  it('keeps the empty state when neither the context nor the route has a notebook id', async () => {
    await reloadWithStoredLayout('vertical');
    h.currentSessionId = null;
    h.currentSession = null;

    render(ui(settledClient('session-A'), { routeSessionId: null }));
    await act(async () => {});

    expect(screen.getByTestId(EMPTY_STATE_TESTID)).toBeTruthy();
    expect(screen.queryByTestId(RESTORING_TESTID)).toBeNull();
  });

  it('keeps the empty state when the route names an optimistic notebook that will never be opened', async () => {
    await reloadWithStoredLayout('vertical');
    h.currentSessionId = null;
    h.currentSession = null;

    render(ui(settledClient('session-A'), { routeSessionId: 'optimistic-session-1' }));
    await act(async () => {});

    expect(screen.getByTestId(EMPTY_STATE_TESTID)).toBeTruthy();
    expect(screen.queryByTestId(RESTORING_TESTID)).toBeNull();
  });

  it('closes the pane once the sources settle with nothing, after the loading state', async () => {
    await reloadWithStoredLayout('vertical');
    h.currentSession = null;
    const client = settledClient('session-A');
    const { rerender } = render(ui(client));
    await act(async () => {});
    expect(screen.getByTestId(RESTORING_TESTID)).toBeTruthy();

    h.currentSession = { id: 'session-A', knowledgeIds: [] };
    await act(async () => {
      rerender(ui(client));
    });

    expect(useSessionLayout.getState().layout).toBe('hide');
  });

  it('keeps a restored pane open while the session doc in hand belongs to another notebook', async () => {
    await reloadWithStoredLayout('vertical');
    h.currentSession = { id: 'session-old', knowledgeIds: [] };

    render(ui(settledClient('session-A')));
    await act(async () => {});

    expect(useSessionLayout.getState().layout).toBe('vertical');
    expect(useSessionLayout.getState().layoutRestoredOnLoad).toBe(true);
  });

  it('keeps a restored pane open while the system prompt files are still loading', async () => {
    await reloadWithStoredLayout('vertical');
    h.systemFilesLoading = true;

    render(ui(settledClient('session-A')));
    await act(async () => {});

    expect(useSessionLayout.getState().layout).toBe('vertical');
    expect(useSessionLayout.getState().layoutRestoredOnLoad).toBe(true);
  });

  it('keeps the restored loading state through the session doc and workbench file hydration', async () => {
    await reloadWithStoredLayout('vertical');
    h.currentSession = null;
    const client = settledClient('session-A');
    const { rerender } = render(ui(client));
    expect(screen.getByTestId(RESTORING_TESTID)).toBeTruthy();

    // The document arrives one round trip before fetchFiles fills the workbench bucket.
    h.currentSession = { id: 'session-A', knowledgeIds: ['file-pinned'] };
    await act(async () => rerender(ui(client)));
    expect(useSessionLayout.getState().layout).toBe('vertical');
    expect(useSessionLayout.getState().layoutRestoredOnLoad).toBe(true);
    expect(screen.getByLabelText('Loading notebook')).toBeTruthy();
    expect(screen.queryByText('No files or artifacts yet')).toBeNull();

    // Mirror the provider's setter order, with a render between them rather than assuming batching.
    await act(async () => setWorkbench('session-A', [textFile('file-pinned')], false));
    await waitFor(() => expect(screen.getByTestId('text-viewer')).toBeTruthy());
    expect(useSessionLayout.getState().layoutRestoredOnLoad).toBe(true);
    expect(screen.queryByText('No files or artifacts yet')).toBeNull();

    await act(async () => setWorkbench('session-A', [textFile('file-pinned')], true));
    expect(useSessionLayout.getState().layoutRestoredOnLoad).toBe(false);
    expect(useSessionLayout.getState().layout).toBe('vertical');
    expect(screen.getByTestId('text-viewer')).toBeTruthy();
    expect(screen.queryByTestId(RESTORING_TESTID)).toBeNull();
    expect(screen.queryByText('No files or artifacts yet')).toBeNull();
  });

  it('finishes restoring when a successful workbench fetch returns no available files', async () => {
    await reloadWithStoredLayout('vertical');
    h.currentSession = { id: 'session-A', knowledgeIds: ['deleted-file'] };
    render(ui(settledClient('session-A')));
    await act(async () => {});
    expect(screen.getByTestId(RESTORING_TESTID)).toBeTruthy();
    expect(screen.queryByText('No files or artifacts yet')).toBeNull();

    // The IDs still exist on the session, but fetchFiles has successfully settled to [].
    await act(async () => setWorkbench('session-A', [], true));
    expect(useSessionLayout.getState().layoutRestoredOnLoad).toBe(false);
    expect(useSessionLayout.getState().layout).toBe('vertical');
    expect(screen.queryByTestId(RESTORING_TESTID)).toBeNull();
    expect(screen.getByTestId(EMPTY_STATE_TESTID)).toBeTruthy();
    expect(screen.getByText('No files or artifacts yet')).toBeTruthy();
  });

  it('does not finish restoring session A when only session B has hydrated', async () => {
    await reloadWithStoredLayout('vertical');
    h.currentSession = { id: 'session-A', knowledgeIds: ['file-pinned'] };
    render(ui(settledClient('session-A')));
    await act(async () => {});

    await act(async () => setWorkbench('session-B', [], true));
    expect(useSessionLayout.getState().layoutRestoredOnLoad).toBe(true);
    expect(screen.getByTestId(RESTORING_TESTID)).toBeTruthy();
    expect(screen.queryByText('No files or artifacts yet')).toBeNull();

    await act(async () => setWorkbench('session-A', [], true));
    expect(useSessionLayout.getState().layoutRestoredOnLoad).toBe(false);
    expect(screen.queryByTestId(RESTORING_TESTID)).toBeNull();
  });

  it('lets Close end restoration while pinned files are pending and does not reopen on completion', async () => {
    await reloadWithStoredLayout('vertical');
    h.currentSession = { id: 'session-A', knowledgeIds: ['file-pinned'] };
    render(ui(settledClient('session-A')));
    await act(async () => {});
    expect(screen.getByTestId(RESTORING_TESTID)).toBeTruthy();

    act(() => screen.getByTestId('knowledge-viewer-empty-close').click());
    expect(useSessionLayout.getState().layout).toBe('hide');
    expect(useSessionLayout.getState().layoutRestoredOnLoad).toBe(false);

    await act(async () => setWorkbench('session-A', [], true));
    expect(useSessionLayout.getState().layout).toBe('hide');
    expect(useSessionLayout.getState().layoutRestoredOnLoad).toBe(false);
  });

  it('keeps a restored pane open on an artifact reopened before the session files settle', async () => {
    await reloadWithStoredLayout('vertical');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(ui(client));
    await act(async () => {});

    await act(async () => {
      setSessionLayout({ layout: 'vertical', artifactData: flyer, selectedArtifactId: FLYER_ID });
    });
    await act(async () => {
      client.setQueryData(fabFileKeys.ownBySession('session-A'), []);
    });

    await waitFor(() => expect(useSessionLayout.getState().layoutRestoredOnLoad).toBe(false));
    expect(useSessionLayout.getState().layout).toBe('vertical');
    expect(screen.getAllByText('Plant swap flyer').length).toBeGreaterThan(0);
  });

  it('decides once per load: a later switch to an empty notebook keeps the in-app behaviour', async () => {
    await reloadWithStoredLayout('vertical');
    h.messageFiles = [textFile('file-a')];
    const client = settledClient('session-A');
    client.setQueryData(fabFileKeys.ownBySession('session-B'), []);
    const { rerender } = render(ui(client));
    await act(async () => {});
    expect(useSessionLayout.getState().layout).toBe('vertical');

    h.messageFiles = [];
    h.currentSessionId = 'session-B';
    h.currentSession = { id: 'session-B', knowledgeIds: [] };
    await act(async () => {
      rerender(ui(client));
    });

    expect(useSessionLayout.getState().layout).toBe('vertical');
    expect(screen.getByTestId(EMPTY_STATE_TESTID)).toBeTruthy();
  });

  it('leaves a restored pane alone where autoHideOnEmpty is off', async () => {
    await reloadWithStoredLayout('floatingChat');

    render(ui(settledClient('session-A'), { autoHideOnEmpty: false }));
    await act(async () => {});

    expect(useSessionLayout.getState().layout).toBe('floatingChat');
    expect(screen.getByTestId(EMPTY_STATE_TESTID)).toBeTruthy();
  });

  it('still shows the empty state when the pane is opened by hand on an empty notebook', async () => {
    await reloadWithStoredLayout('hide');
    expect(useSessionLayout.getState().layoutRestoredOnLoad).toBeFalsy();

    setSessionLayout({ layout: 'vertical' });
    render(ui(settledClient('session-A')));
    await act(async () => {});

    expect(useSessionLayout.getState().layout).toBe('vertical');
    expect(screen.getByTestId(EMPTY_STATE_TESTID)).toBeTruthy();
    expect(screen.queryByTestId(RESTORING_TESTID)).toBeNull();
  });

  it('still shows the empty state when a restored pane is moved to another layout before the files settle', async () => {
    await reloadWithStoredLayout('vertical');
    setSessionLayout({ layout: 'horizontal' });

    render(ui(settledClient('session-A')));
    await act(async () => {});

    expect(useSessionLayout.getState().layout).toBe('horizontal');
    expect(screen.getByTestId(EMPTY_STATE_TESTID)).toBeTruthy();
  });

  it('does not carry the previous session artifact into the next session', async () => {
    useSessionLayout.setState({ layout: 'hide', recentArtifacts: [], artifactData: undefined, previewFile: null });
    const client = settledClient('session-A');
    client.setQueryData(fabFileKeys.ownBySession('session-B'), []);
    setSessionLayout({ layout: 'vertical', artifactData: flyer, selectedArtifactId: FLYER_ID });
    const { rerender } = render(ui(client));
    await act(async () => {});
    expect(screen.getAllByText('Plant swap flyer').length).toBeGreaterThan(0);
    expect(screen.queryByTestId(EMPTY_STATE_TESTID)).toBeNull();

    h.currentSessionId = 'session-B';
    h.currentSession = { id: 'session-B', knowledgeIds: [] };
    await act(async () => {
      rerender(ui(client));
    });

    expect(screen.queryAllByText('Plant swap flyer')).toHaveLength(0);
    expect(screen.getByTestId(EMPTY_STATE_TESTID)).toBeTruthy();
    expect(useSessionLayout.getState().recentArtifacts).toEqual([]);
    expect(useSessionLayout.getState().artifactData).toBeUndefined();
  });
});

describe('KnowledgeViewer opened with a tab index from another notebook', () => {
  beforeEach(() => {
    useWorkBenchStore.setState({ sessionStates: {} });
    h.currentSessionId = 'session-B';
    h.currentSession = { id: 'session-B', knowledgeIds: [] };
    h.messageFiles = [];
    h.systemFilesLoading = false;
    useSessionLayout.setState({ layout: 'noAI', recentArtifacts: [], artifactData: undefined, previewFile: null });
    setKnowledgeViewer({ selectedTabIndex: 2, showLineNumbers: false });
  });

  afterEach(() => cleanup());

  const shownFile = () => screen.getByRole('combobox').textContent;

  it('shows a file of this notebook instead of a blank pane', async () => {
    h.messageFiles = [textFile('only-file')];
    render(ui(settledClient('session-B')));
    await act(async () => {});

    expect(shownFile()).toContain('only-file.txt');
    expect(screen.getByTestId('text-viewer')).toBeVisible();
  });

  it('returns to the selected file once the rest of the list has loaded', async () => {
    h.messageFiles = [textFile('file-1')];
    const client = settledClient('session-B');
    const { rerender } = render(ui(client));
    await act(async () => {});
    expect(shownFile()).toContain('file-1.txt');

    h.messageFiles = [textFile('file-1'), textFile('file-2'), textFile('file-3')];
    await act(async () => rerender(ui(client)));

    expect(shownFile()).toContain('file-3.txt');
  });
});

/**
 * The viewer reads whether the message-files query has answered; it must not attach options of its
 * own to that query, or a later invalidate (an upload, a delete) skips the real fetch.
 */
describe('KnowledgeViewer and the message-files query it reads', () => {
  beforeEach(() => {
    useWorkBenchStore.setState({ sessionStates: {} });
    h.currentSessionId = 'session-A';
    h.currentSession = { id: 'session-A', knowledgeIds: [] };
    h.messageFiles = [];
    h.systemFilesLoading = false;
    useSessionLayout.setState({ layout: 'vertical', recentArtifacts: [], artifactData: undefined, previewFile: null });
  });

  afterEach(() => cleanup());

  it('leaves the owning query enabled and refetchable after the viewer mounts', async () => {
    const queryKey = fabFileKeys.ownBySession('session-A');
    const queryFn = vi.fn(async () => [] as unknown[]);
    const Owner = () => {
      useQuery({ queryKey, queryFn });
      return null;
    };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={client}>
        <CssVarsProvider theme={appTheme}>
          <Owner />
          <KnowledgeViewer />
        </CssVarsProvider>
      </QueryClientProvider>
    );
    await waitFor(() => expect(queryFn).toHaveBeenCalledTimes(1));

    const query = client.getQueryCache().find({ queryKey });
    expect(query?.options.queryFn).not.toBe(skipToken);
    expect(query?.isDisabled()).toBe(false);

    await act(async () => {
      await client.invalidateQueries({ queryKey });
    });
    expect(queryFn).toHaveBeenCalledTimes(2);
  });
});
