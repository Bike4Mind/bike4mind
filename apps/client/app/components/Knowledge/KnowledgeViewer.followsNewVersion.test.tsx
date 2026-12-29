// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, renderHook, act, cleanup, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { HtmlArtifact, IMessageDataToClient } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import { parseArtifactsWithFallback } from '@bike4mind/server-utils/app/utils/artifactParser';
import transcript from '../../../../../packages/server-utils/src/tutorials/modules/artifacts/transcript.json';

const SESSION_ID = 'session-A';
const FLYER_ID = 'artifact_html_plant-swap-flyer_1700000000000_0';
const OTHER_ID = 'artifact_html_potluck-flyer_1700000000100_0';
const appTheme = extendTheme({ ...getThemeConfig() });

type Handler = (message: IMessageDataToClient) => Promise<void>;

const h = vi.hoisted(() => {
  const handlers = new Set<(message: unknown) => Promise<void>>();
  return {
    api: { get: vi.fn(), post: vi.fn(), put: vi.fn() },
    // What ArtifactIdResolver has resolved, keyed `${sessionId}|${type}|${identifier}`.
    cachedIds: new Map<string, string>(),
    useRealResolverCache: false,
    handlers,
    subscribeToAction: (action: string, callback: (message: unknown) => Promise<void>) => {
      if (action !== 'streamed_chat_completion') return () => undefined;
      handlers.add(callback);
      return () => {
        handlers.delete(callback);
      };
    },
  };
});

vi.mock('@client/app/components/explore/ArtifactSharePrompt', () => ({ ArtifactSharePrompt: () => null }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: h.api }));
vi.mock('@client/app/contexts/SessionsContext', () => ({
  useWorkBenchStore: (selector: (state: { sessionStates: Record<string, { hydrated: boolean }> }) => unknown) =>
    selector({ sessionStates: {} }),
  useSessions: () => ({ currentSession: { id: SESSION_ID }, currentSessionId: SESSION_ID }),
  useWorkBenchFiles: () => [],
  useSystemPromptFiles: () => ({ systemFiles: [] }),
  useWorkBenchActions: () => ({ setWorkBenchFiles: vi.fn() }),
}));
vi.mock('@client/app/hooks/useMessageFiles', () => ({ useMessageFiles: () => [] }));
vi.mock('@client/app/contexts/WebsocketContext', () => ({
  useWebsocket: () => ({ subscribeToAction: h.subscribeToAction }),
}));
vi.mock('@client/app/components/Session/artifacts/ArtifactIdResolver', async importOriginal => {
  const original = await importOriginal<typeof import('@client/app/components/Session/artifacts/ArtifactIdResolver')>();
  return {
    ...original,
    getCachedArtifactId: (type: string, identifier: string, sessionId?: string) =>
      h.useRealResolverCache
        ? original.getCachedArtifactId(type, identifier, sessionId)
        : (h.cachedIds.get(`${sessionId}|${type}|${identifier}`) ?? null),
  };
});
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
vi.mock('@client/app/hooks/useArtifactPersistence', () => ({ useArtifactPersistence: () => ({ isPersisted: true }) }));
vi.mock('@client/app/utils/fabFileUtils', () => ({ getContentFromFabfile: vi.fn().mockResolvedValue('') }));
vi.mock('@client/app/utils/filesAPICalls', () => ({ getFabFileByIdFromServer: vi.fn() }));

vi.mock('next/dynamic', () => ({
  // Every next/dynamic viewer renders the artifact it was handed, so a test can read the shown tab.
  default: () => (props: { artifact?: { id?: string; title?: string; content?: unknown } }) =>
    props.artifact ? (
      <div data-testid="viewer-artifact" data-id={props.artifact.id} data-title={props.artifact.title}>
        {String(props.artifact.content)}
      </div>
    ) : null,
}));
vi.mock('react-syntax-highlighter', () => ({ Prism: () => null }));
vi.mock('react-syntax-highlighter/dist/esm/styles/prism', () => ({ oneDark: {} }));
vi.mock('@client/app/components/ProfileModal/ContentPreviewModal', () => ({ default: () => null }));
vi.mock('./EditFileDialog', () => ({ default: () => null }));
vi.mock('./DiffPreview', () => ({ default: () => null }));
vi.mock('./TextViewer', () => ({ default: () => null }));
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
import {
  findArtifactIdForIdentifier,
  getCachedArtifactId,
  useArtifactIdResolver,
} from '@client/app/components/Session/artifacts/ArtifactIdResolver';
import useSessionLayout, { setSessionLayout } from '@client/app/hooks/useSessionLayout';

const page = (heading: string) => `<!DOCTYPE html><html><body><h1>${heading}</h1></body></html>`;
const V1 = page('Plant swap - Saturday');
const V2 = page('Plant swap - Sunday');
const V3 = page('Plant swap - Sunday at noon');

const htmlArtifact = (id: string, title: string, content: string): HtmlArtifact => ({
  id,
  type: 'html',
  title,
  content,
  metadata: { sanitized: true, allowedScripts: [] },
  createdAt: new Date(1700000000000),
  updatedAt: new Date(1700000000000),
});

/** What ArtifactPreviewCard's open-in-viewer button writes. */
const openInViewer = (artifact: HtmlArtifact) =>
  act(() =>
    setSessionLayout({
      layout: 'vertical',
      artifactData: { type: 'html', content: artifact, mimeType: 'text/html', id: artifact.id },
      selectedArtifactId: artifact.id,
    })
  );

/** What useSendMessage does on send: the open artifact is cleared, its tab stays on screen. */
const sendMessage = () => act(() => setSessionLayout({ selectedArtifactId: undefined, artifactData: undefined }));

const flyerBlock = (content: string, identifier = 'plant-swap-flyer', title = 'Plant swap flyer') =>
  `<artifact identifier="${identifier}" type="text/html" title="${title}">\n${content}\n</artifact>`;

/** Delivers a completion frame for quest `questId`, as the websocket does for a live or scripted reply. */
const deliverReply = async (
  questId: string,
  reply: string,
  { sessionId = SESSION_ID, status = 'done' }: { sessionId?: string; status?: 'running' | 'done' } = {}
) => {
  const message = {
    action: 'streamed_chat_completion',
    quest: { id: questId, sessionId, status, replies: [reply] },
  } as unknown as IMessageDataToClient;
  await act(async () => {
    await Promise.all([...h.handlers].map(handler => (handler as Handler)(message)));
  });
};

/** The artifact in the tab the viewer shows; the other tabs' panels stay mounted but hidden. */
const shownHtml = () => {
  const shown = within(screen.getByRole('tabpanel')).getByTestId('viewer-artifact');
  return { id: shown.dataset.id, title: shown.dataset.title, content: shown.textContent };
};

const flyerTab = () => useSessionLayout.getState().recentArtifacts.find(a => a.id === FLYER_ID);

const viewerTree = () => (
  <CssVarsProvider theme={appTheme}>
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <KnowledgeViewer />
    </QueryClientProvider>
  </CssVarsProvider>
);

describe('KnowledgeViewer following a new version of the open artifact', () => {
  beforeEach(() => {
    h.handlers.clear();
    h.cachedIds.clear();
    h.useRealResolverCache = false;
    h.cachedIds.set(`${SESSION_ID}|html|plant-swap-flyer`, FLYER_ID);
    h.cachedIds.set(`${SESSION_ID}|html|potluck-flyer`, OTHER_ID);
    setKnowledgeViewer({ selectedTabIndex: 0, showLineNumbers: false });
    useSessionLayout.setState({
      layout: 'vertical',
      recentArtifacts: [],
      artifactData: undefined,
      selectedArtifactId: undefined,
      previewFile: null,
    });
  });

  afterEach(() => cleanup());

  it('shows the new version when a later reply in the session carries the same artifact', async () => {
    render(viewerTree());
    openInViewer(htmlArtifact(FLYER_ID, 'Plant swap flyer', V1));
    expect(shownHtml()?.content).toBe(V1);
    sendMessage();

    await deliverReply(
      'quest-2',
      `Moved it to Sunday.\n${flyerBlock(V2, 'plant-swap-flyer', 'Plant swap flyer (Sunday)')}`
    );

    expect(shownHtml()).toMatchObject({ id: FLYER_ID, content: V2, title: 'Plant swap flyer (Sunday)' });
    expect(useSessionLayout.getState()).toMatchObject({
      layout: 'vertical',
      selectedArtifactId: FLYER_ID,
      artifactData: { id: FLYER_ID, content: { content: V2 } },
    });
    expect(useSessionLayout.getState().recentArtifacts).toHaveLength(1);
  });

  it('waits for the reply to finish before switching', async () => {
    render(viewerTree());
    openInViewer(htmlArtifact(FLYER_ID, 'Plant swap flyer', V1));
    sendMessage();

    await deliverReply('quest-2', flyerBlock(V2), { status: 'running' });
    expect(shownHtml()?.content).toBe(V1);

    await deliverReply('quest-2', flyerBlock(V2));
    expect(shownHtml()?.content).toBe(V2);
  });

  it('takes the last block when one reply carries the artifact twice', async () => {
    render(viewerTree());
    openInViewer(htmlArtifact(FLYER_ID, 'Plant swap flyer', V1));
    sendMessage();

    await deliverReply('quest-2', `${flyerBlock(V2)}\nOne more tweak:\n${flyerBlock(V3)}`);

    expect(shownHtml()?.content).toBe(V3);
  });

  it('leaves a closed viewer closed', async () => {
    render(viewerTree());
    openInViewer(htmlArtifact(FLYER_ID, 'Plant swap flyer', V1));
    sendMessage();
    act(() => setSessionLayout({ layout: 'hide' }));

    await deliverReply('quest-2', flyerBlock(V2));

    const state = useSessionLayout.getState();
    expect(state.layout).toBe('hide');
    expect(state.artifactData).toBeUndefined();
    expect((flyerTab()?.content as HtmlArtifact).content).toBe(V1);
  });

  it('does not move when the reply carries a different artifact', async () => {
    render(viewerTree());
    openInViewer(htmlArtifact(FLYER_ID, 'Plant swap flyer', V1));
    sendMessage();

    await deliverReply('quest-2', flyerBlock(page('Potluck'), 'potluck-flyer', 'Potluck flyer'));

    expect(shownHtml()).toMatchObject({ id: FLYER_ID, content: V1 });
    expect(useSessionLayout.getState().artifactData).toBeUndefined();
  });

  it('does not move the viewer off another tab the user is looking at', async () => {
    render(viewerTree());
    openInViewer(htmlArtifact(FLYER_ID, 'Plant swap flyer', V1));
    openInViewer(htmlArtifact(OTHER_ID, 'Potluck flyer', page('Potluck')));
    expect(shownHtml()?.id).toBe(OTHER_ID);
    sendMessage();

    await deliverReply('quest-2', flyerBlock(V2));

    expect(shownHtml()?.id).toBe(OTHER_ID);
    expect(useSessionLayout.getState().artifactData).toBeUndefined();
    expect((flyerTab()?.content as HtmlArtifact).content).toBe(V1);
  });

  it('ignores a reply from another session', async () => {
    h.cachedIds.set('session-B|html|plant-swap-flyer', FLYER_ID);
    render(viewerTree());
    openInViewer(htmlArtifact(FLYER_ID, 'Plant swap flyer', V1));
    sendMessage();

    await deliverReply('quest-2', flyerBlock(V2), { sessionId: 'session-B' });

    expect(shownHtml()?.content).toBe(V1);
  });

  it('keeps an older version opened by hand until a later reply arrives', async () => {
    render(viewerTree());
    openInViewer(htmlArtifact(FLYER_ID, 'Plant swap flyer', V1));
    sendMessage();
    await deliverReply('quest-2', flyerBlock(V2));
    expect(shownHtml()?.content).toBe(V2);

    // The first reply's card opened again: same id, older content.
    openInViewer(htmlArtifact(FLYER_ID, 'Plant swap flyer', V1));
    await deliverReply('quest-2', flyerBlock(V2));
    expect(shownHtml()?.content).toBe(V1);

    sendMessage();
    await deliverReply('quest-3', flyerBlock(V3));
    expect(shownHtml()?.content).toBe(V3);
  });
});

/** The flyer block a recorded tutorial reply carries. */
const recordedFlyer = (turn: number) => {
  const [flyer] = parseArtifactsWithFallback(transcript[turn].reply).artifacts;
  return { title: flyer.title, content: flyer.content };
};

/** A row id that does not carry its identifier, as a row saved outside the chat card has. */
const ROW_ID = 'flyer-row-1';

describe('KnowledgeViewer following a reply before any card has resolved its identifier', () => {
  beforeEach(() => {
    h.cachedIds.clear();
    h.useRealResolverCache = false;
    h.api.get.mockReset();
    h.api.get.mockResolvedValue({ data: {} });
    const win = window as Window & { __artifactIdCache?: unknown; __artifactIdLookups?: unknown };
    delete win.__artifactIdCache;
    delete win.__artifactIdLookups;
  });

  afterEach(() => cleanup());

  /** Answers the by-identifier lookup with `id`, or with no row. */
  const rowLookup = (id: string | null) =>
    h.api.get.mockImplementation((url: string) =>
      Promise.resolve({ data: url === '/api/artifacts/by-identifier' ? { artifact: id ? { id } : null } : {} })
    );

  const openUncachedSavedViewer = async (identifier: string, rowId: string) => {
    h.useRealResolverCache = true;
    h.api.get.mockImplementation((url: string, options?: { params?: { identifier?: string } }) =>
      Promise.resolve({
        data:
          url === '/api/artifacts/by-identifier'
            ? {
                artifact: {
                  id: options?.params?.identifier === identifier ? rowId : `saved-${options?.params?.identifier}`,
                },
              }
            : {},
      })
    );
    const resolver = renderHook(() => useArtifactIdResolver());
    const resolvedId = await resolver.result.current.resolveArtifactId(
      'html',
      identifier,
      V1,
      'message-1',
      0,
      SESSION_ID
    );
    expect(resolvedId).toBe(rowId);
    resolver.unmount();

    const viewer = render(viewerTree());
    openInViewer(htmlArtifact(resolvedId, 'Saved flyer', V1));
    // The resolver cache can evict an entry independently of the viewer's retained tabs.
    await Promise.all(
      Array.from({ length: 501 }, (_, index) =>
        findArtifactIdForIdentifier('html', `other-saved-row-${index}`, SESSION_ID)
      )
    );
    expect(getCachedArtifactId('html', identifier, SESSION_ID)).toBeNull();
    expect(shownHtml()).toMatchObject({ id: rowId, content: V1 });

    return viewer;
  };

  it('follows the recorded tutorial reply for step 3 into the open viewer', async () => {
    const first = recordedFlyer(0);
    const updated = recordedFlyer(1);
    render(viewerTree());
    // Step 2: the first card resolved before its row was saved, so the tab carries the minted id
    // and nothing is cached for the identifier.
    openInViewer(htmlArtifact(FLYER_ID, first.title, first.content));
    sendMessage();

    // Step 3: the recorded reply lands whole, running then done, before its card looks anything up.
    await deliverReply('quest-3', transcript[1].reply, { status: 'running' });
    await deliverReply('quest-3', transcript[1].reply);
    h.cachedIds.set(`${SESSION_ID}|html|plant-swap-flyer`, FLYER_ID);

    expect(shownHtml()).toMatchObject({ id: FLYER_ID, title: updated.title, content: updated.content });
    expect(updated.content).not.toBe(first.content);
  });

  it('looks the identifier up when the tab id does not carry it, and follows the row it names', async () => {
    rowLookup(ROW_ID);
    render(viewerTree());
    openInViewer(htmlArtifact(ROW_ID, 'Plant swap flyer', V1));
    sendMessage();

    await deliverReply('quest-2', flyerBlock(V2));

    expect(shownHtml()).toMatchObject({ id: ROW_ID, content: V2 });
  });

  it('stays put when the lookup names another row', async () => {
    rowLookup('another-row');
    render(viewerTree());
    openInViewer(htmlArtifact(ROW_ID, 'Plant swap flyer', V1));
    sendMessage();

    await deliverReply('quest-2', flyerBlock(V2));

    expect(shownHtml()).toMatchObject({ id: ROW_ID, content: V1 });
    expect(useSessionLayout.getState().artifactData).toBeUndefined();
  });

  it('keeps a version opened by hand while the lookup was in flight', async () => {
    let answer: (value: { data: { artifact: { id: string } } }) => void = () => undefined;
    h.api.get.mockImplementation((url: string) =>
      url === '/api/artifacts/by-identifier'
        ? new Promise(resolve => {
            answer = resolve;
          })
        : Promise.resolve({ data: {} })
    );
    render(viewerTree());
    openInViewer(htmlArtifact(ROW_ID, 'Plant swap flyer', V1));
    sendMessage();

    const message = {
      action: 'streamed_chat_completion',
      quest: { id: 'quest-2', sessionId: SESSION_ID, status: 'done', replies: [flyerBlock(V2)] },
    } as unknown as IMessageDataToClient;
    const handled = Promise.all([...h.handlers].map(handler => (handler as Handler)(message)));
    await vi.waitFor(() => expect(h.api.get).toHaveBeenCalledWith('/api/artifacts/by-identifier', expect.anything()));
    openInViewer(htmlArtifact(ROW_ID, 'Plant swap flyer', V1));
    await act(async () => {
      answer({ data: { artifact: { id: ROW_ID } } });
      await handled;
    });

    expect(shownHtml()).toMatchObject({ id: ROW_ID, content: V1 });
  });

  it.each(['vertical', 'dockRight', 'dockBottom'] as const)(
    'follows the lookup when an unrelated store write lands during it, in the %s layout',
    async layout => {
      let answer: (value: { data: { artifact: { id: string } } }) => void = () => undefined;
      h.api.get.mockImplementation((url: string) =>
        url === '/api/artifacts/by-identifier'
          ? new Promise(resolve => {
              answer = resolve;
            })
          : Promise.resolve({ data: {} })
      );
      render(viewerTree());
      openInViewer(htmlArtifact(ROW_ID, 'Plant swap flyer', V1));
      act(() => setSessionLayout({ layout }));
      sendMessage();

      const message = {
        action: 'streamed_chat_completion',
        quest: { id: 'quest-2', sessionId: SESSION_ID, status: 'done', replies: [flyerBlock(V2)] },
      } as unknown as IMessageDataToClient;
      const handled = Promise.all([...h.handlers].map(handler => (handler as Handler)(message)));
      await vi.waitFor(() => expect(h.api.get).toHaveBeenCalledWith('/api/artifacts/by-identifier', expect.anything()));
      act(() => setSessionLayout({ knowledgeViewerWidth: 512 }));
      await act(async () => {
        answer({ data: { artifact: { id: ROW_ID } } });
        await handled;
      });

      expect(shownHtml()).toMatchObject({ id: ROW_ID, content: V2 });
    }
  );

  it.each([
    ['vertical', 'horizontal'],
    ['horizontal', 'vertical'],
  ] as const)('follows a pending lookup when the visible viewer changes from %s to %s', async (from, to) => {
    const lookup = Promise.withResolvers<{ data: { artifact: { id: string } } }>();
    h.api.get.mockImplementation((url: string) =>
      url === '/api/artifacts/by-identifier' ? lookup.promise : Promise.resolve({ data: {} })
    );
    render(viewerTree());
    openInViewer(htmlArtifact(ROW_ID, 'Plant swap flyer', V1));
    act(() => setSessionLayout({ layout: from }));
    sendMessage();
    const message = {
      action: 'streamed_chat_completion',
      quest: { id: 'visible-layout-reply', sessionId: SESSION_ID, status: 'done', replies: [flyerBlock(V2)] },
    } as unknown as IMessageDataToClient;
    const handled = Promise.all([...h.handlers].map(handler => (handler as Handler)(message)));
    await vi.waitFor(() => expect(h.api.get).toHaveBeenCalledWith('/api/artifacts/by-identifier', expect.anything()));
    act(() => setSessionLayout({ layout: to }));
    await act(async () => {
      lookup.resolve({ data: { artifact: { id: ROW_ID } } });
      await handled;
    });
    expect(useSessionLayout.getState().layout).toBe(to);
    expect(shownHtml()).toMatchObject({ id: ROW_ID, content: V2 });
  });

  it('leaves the reply unhandled while no row exists, so a later frame for it can still move the viewer', async () => {
    rowLookup(null);
    render(viewerTree());
    openInViewer(htmlArtifact(ROW_ID, 'Plant swap flyer', V1));
    sendMessage();

    await deliverReply('quest-2', flyerBlock(V2));
    expect(shownHtml()?.content).toBe(V1);

    h.cachedIds.set(`${SESSION_ID}|html|plant-swap-flyer`, ROW_ID);
    await deliverReply('quest-2', flyerBlock(V2));
    expect(shownHtml()?.content).toBe(V2);
  });

  it.each(['reopened viewer', 'same viewer'] as const)(
    'ignores an old lookup after a manual choice and another send in the %s',
    async viewerLifetime => {
      const identifier = 'retained-saved-row';
      const rowId = 'saved-row-for-lifetime-regression';
      const originalViewer = await openUncachedSavedViewer(identifier, rowId);

      const pendingLookup = Promise.withResolvers<{ data: { artifact: { id: string } } }>();
      h.api.get.mockClear();
      h.api.get.mockImplementation((url: string) =>
        url === '/api/artifacts/by-identifier' ? pendingLookup.promise : Promise.resolve({ data: {} })
      );
      sendMessage();
      const message = {
        action: 'streamed_chat_completion',
        quest: { id: 'old-viewer-reply', sessionId: SESSION_ID, status: 'done', replies: [flyerBlock(V2, identifier)] },
      } as unknown as IMessageDataToClient;
      const obsoleteCompletion = Promise.all([...h.handlers].map(handler => (handler as Handler)(message)));
      await vi.waitFor(() =>
        expect(h.api.get).toHaveBeenCalledWith('/api/artifacts/by-identifier', {
          params: { sessionId: SESSION_ID, type: 'html', identifier },
        })
      );

      if (viewerLifetime === 'reopened viewer') {
        // SessionContainer removes KnowledgeViewer on hide; recent tabs survive that close.
        act(() => setSessionLayout({ layout: 'hide' }));
        originalViewer.unmount();
        expect(h.handlers.size).toBe(0);
      }
      openInViewer(htmlArtifact(rowId, 'Manually chosen version', V1));
      if (viewerLifetime === 'reopened viewer') render(viewerTree());
      sendMessage();
      await deliverReply('new-viewer-reply', flyerBlock(V3, identifier), { status: 'running' });
      await act(async () => {
        pendingLookup.resolve({ data: { artifact: { id: rowId } } });
        await obsoleteCompletion;
      });

      expect(shownHtml()).toMatchObject({ id: rowId, content: V1, title: 'Manually chosen version' });
      expect(useSessionLayout.getState().artifactData).toBeUndefined();
      await deliverReply('new-viewer-reply', flyerBlock(V3, identifier));
      expect(shownHtml()).toMatchObject({ id: rowId, content: V3 });
    }
  );

  it('shows the newest of overlapping finished replies sharing one pending lookup', async () => {
    const identifier = 'overlapping-reply-artifact';
    const rowId = 'overlapping-reply-row';
    await openUncachedSavedViewer(identifier, rowId);
    const lookup = Promise.withResolvers<{ data: { artifact: { id: string } } }>();
    h.api.get.mockClear();
    h.api.get.mockImplementation((url: string) =>
      url === '/api/artifacts/by-identifier' ? lookup.promise : Promise.resolve({ data: {} })
    );
    sendMessage();
    const startReply = (id: string, content: string) => {
      const message = {
        action: 'streamed_chat_completion',
        quest: { id, sessionId: SESSION_ID, status: 'done', replies: [flyerBlock(content, identifier)] },
      } as unknown as IMessageDataToClient;
      return Promise.all([...h.handlers].map(handler => (handler as Handler)(message)));
    };
    const first = startReply('earlier-finished-reply', V2);
    const second = startReply('later-finished-reply', V3);
    await vi.waitFor(() => expect(h.api.get).toHaveBeenCalledTimes(1));
    await act(async () => {
      lookup.resolve({ data: { artifact: { id: rowId } } });
      await Promise.all([first, second]);
    });
    expect(shownHtml()).toMatchObject({ id: rowId, content: V3 });
  });

  it('does not roll back a newer reply when an older reply lookup completes last', async () => {
    const identifier = 'reordered-reply-artifact';
    const rowId = 'reordered-reply-row';
    await openUncachedSavedViewer(identifier, rowId);
    const shownLookup = Promise.withResolvers<{ data: { artifact: { id: string } } }>();
    const otherLookup = Promise.withResolvers<{ data: { artifact: { id: string } } }>();
    h.api.get.mockClear();
    h.api.get.mockImplementation((url: string, options?: { params?: { identifier?: string } }) => {
      if (url !== '/api/artifacts/by-identifier') return Promise.resolve({ data: {} });
      return options?.params?.identifier === identifier ? shownLookup.promise : otherLookup.promise;
    });
    sendMessage();
    const message = {
      action: 'streamed_chat_completion',
      quest: {
        id: 'older-multiple-artifacts',
        sessionId: SESSION_ID,
        status: 'done',
        replies: [flyerBlock(V2, identifier) + '\n' + flyerBlock(page('Other artifact'), 'another-artifact')],
      },
    } as unknown as IMessageDataToClient;
    const older = Promise.all([...h.handlers].map(handler => (handler as Handler)(message)));
    await vi.waitFor(() => expect(h.api.get).toHaveBeenCalledTimes(2));
    await act(async () => {
      shownLookup.resolve({ data: { artifact: { id: rowId } } });
      await vi.waitFor(() => expect(getCachedArtifactId('html', identifier, SESSION_ID)).toBe(rowId));
    });
    expect(shownHtml()).toMatchObject({ id: rowId, content: V1 });
    await deliverReply('newer-matching-reply', flyerBlock(V3, identifier));
    expect(shownHtml()).toMatchObject({ id: rowId, content: V3 });
    await act(async () => {
      otherLookup.resolve({ data: { artifact: { id: 'unrelated-row' } } });
      await older;
    });
    expect(shownHtml()).toMatchObject({ id: rowId, content: V3 });
  });

  it('still applies an older matching reply when a newer unrelated lookup finishes first', async () => {
    const identifier = 'matching-before-unrelated';
    const rowId = 'matching-before-unrelated-row';
    await openUncachedSavedViewer(identifier, rowId);
    const shownLookup = Promise.withResolvers<{ data: { artifact: { id: string } } }>();
    const otherLookup = Promise.withResolvers<{ data: { artifact: { id: string } } }>();
    h.api.get.mockClear();
    h.api.get.mockImplementation((url: string, options?: { params?: { identifier?: string } }) => {
      if (url !== '/api/artifacts/by-identifier') return Promise.resolve({ data: {} });
      return options?.params?.identifier === identifier ? shownLookup.promise : otherLookup.promise;
    });
    sendMessage();
    const startReply = (id: string, reply: string) => {
      const message = {
        action: 'streamed_chat_completion',
        quest: { id, sessionId: SESSION_ID, status: 'done', replies: [reply] },
      } as unknown as IMessageDataToClient;
      return Promise.all([...h.handlers].map(handler => (handler as Handler)(message)));
    };
    const matching = startReply('older-matching', flyerBlock(V2, identifier));
    const unrelated = startReply('newer-unrelated', flyerBlock(page('Other artifact'), 'unrelated-later'));
    await vi.waitFor(() => expect(h.api.get).toHaveBeenCalledTimes(2));
    await act(async () => {
      otherLookup.resolve({ data: { artifact: { id: 'other-row' } } });
      await unrelated;
    });
    expect(shownHtml()).toMatchObject({ id: rowId, content: V1 });
    await act(async () => {
      shownLookup.resolve({ data: { artifact: { id: rowId } } });
      await matching;
    });
    expect(shownHtml()).toMatchObject({ id: rowId, content: V2 });
  });
});
