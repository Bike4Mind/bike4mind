// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, act, cleanup, screen, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { IFabFileDocument } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import { fabFileKeys } from '@client/app/hooks/data/fabFileKeys';

const appTheme = extendTheme({ ...getThemeConfig() });
const OLD_URL = 'https://f.test/v1';
const NEW_URL = 'https://f.test/v2';

const h = vi.hoisted(() => ({
  sessionId: { current: 'session-A' as string | null },
  fetchFile: vi.fn(),
  readText: vi.fn(),
  post: vi.fn(),
}));

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: vi.fn(), post: h.post, put: vi.fn() } }));

// The real sources are a store keyed by session and two query cache entries; only their reads are stubbed.
vi.mock('@client/app/contexts/SessionsContext', async () => {
  const { create } = await import('zustand');
  const { useQuery } = await import('@tanstack/react-query');
  type Files = { id: string }[];
  const EMPTY: Files = [];
  const useFiles = create<Record<string, Files>>(() => ({}));
  const setWorkBenchFiles = (id: string, next: Files | ((prev: Files) => Files)) =>
    useFiles.setState(state => ({ [id]: typeof next === 'function' ? next(state[id] ?? EMPTY) : next }));
  return {
    useWorkBenchStore: (selector: (state: { sessionStates: Record<string, never> }) => unknown) =>
      selector({ sessionStates: {} }),
    useSessions: () => ({
      currentSession: h.sessionId.current ? { id: h.sessionId.current } : null,
      currentSessionId: h.sessionId.current,
    }),
    useWorkBenchFiles: (id?: string | null) => useFiles(state => state[id ?? ''] ?? EMPTY),
    useSystemPromptFiles: () => ({
      systemFiles:
        useQuery({ queryKey: ['system-prompt-files', ['file-1']], queryFn: () => EMPTY, enabled: false }).data ?? EMPTY,
      isLoading: false,
    }),
    useWorkBenchActions: () => ({ setWorkBenchFiles }),
  };
});
vi.mock('@client/app/hooks/useMessageFiles', async () => {
  const { useQuery } = await import('@tanstack/react-query');
  const EMPTY: never[] = [];
  return {
    useMessageFiles: (sessionId: string | null) =>
      useQuery({ queryKey: ['fabFiles', 'own', { sessionId: sessionId ?? '' }], queryFn: () => EMPTY, enabled: false })
        .data ?? EMPTY,
  };
});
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
vi.mock('@client/app/utils/fabFileUtils', () => ({ getContentFromFabfile: h.readText }));
vi.mock('@client/app/utils/filesAPICalls', () => ({ getFabFileByIdFromServer: h.fetchFile }));

vi.mock('./EditFileDialog', () => ({
  default: ({ onSubmit }: { onSubmit: (instruction: string, options: object) => Promise<void> }) => (
    <>
      <button data-testid="edit-preview-btn" onClick={() => onSubmit('fix it', { returnDiff: true })} />
      <button data-testid="edit-apply-now-btn" onClick={() => onSubmit('fix it', { applyImmediately: true })} />
    </>
  ),
}));
vi.mock('./DiffPreview', () => ({
  default: ({ onApply }: { onApply: () => void }) => <button data-testid="diff-preview-apply-btn" onClick={onApply} />,
}));

vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('react-syntax-highlighter', () => ({ Prism: () => null }));
vi.mock('react-syntax-highlighter/dist/esm/styles/prism', () => ({ oneDark: {} }));
vi.mock('@client/app/components/ProfileModal/ContentPreviewModal', () => ({ default: () => null }));
vi.mock('./TextViewer', () => ({ default: () => null }));
vi.mock('./MarkdownViewer', () => ({ default: () => null, UnmarkedCitedPassage: () => null }));
vi.mock('./DOCXViewer', () => ({
  default: ({ fileUrl }: { fileUrl: string }) => <div data-testid="docx-url">{fileUrl}</div>,
}));
vi.mock('./CSVViewer', () => ({ default: () => null }));
vi.mock('./JSONViewer', () => ({ default: () => null }));
vi.mock('./XLSXViewer', () => ({
  default: ({ fileUrl }: { fileUrl: string }) => <div data-testid="xlsx-url">{fileUrl}</div>,
}));
vi.mock('../Charts/MermaidChart', () => ({ default: () => null }));
vi.mock('../Charts/RechartsRenderer', () => ({ default: () => null }));
vi.mock('../Chess/ChessBoard', () => ({ default: () => null }));
vi.mock('../Chess/InteractiveChessBoard', () => ({ default: () => null }));
vi.mock('../common/DownloadMenu', () => ({
  default: ({ content, disabled }: { content: string; disabled?: boolean }) => (
    <button data-testid="markdown-download" disabled={disabled}>
      {content}
    </button>
  ),
  downloadFile: vi.fn(),
  copyToClipboard: vi.fn(async () => true),
}));

import { toast } from 'sonner';
import KnowledgeViewer, { setKnowledgeViewer } from './KnowledgeViewer';
import { useWorkBenchActions } from '@client/app/contexts/SessionsContext';
import { copyToClipboard } from '../common/DownloadMenu';
import useSessionLayout from '@client/app/hooks/useSessionLayout';

const docx = (fileUrl: string) =>
  ({
    id: 'file-1',
    fileName: 'notes.docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    fileSize: 10,
    moderationStatus: 'clean',
    fileUrl,
  }) as unknown as IFabFileDocument;

let client: QueryClient;

const click = async (testId: string) => {
  await act(async () => {
    fireEvent.click(screen.getByTestId(testId));
  });
};

const openIn = async (seed: () => void) => {
  seed();
  render(
    <CssVarsProvider theme={appTheme}>
      <QueryClientProvider client={client}>
        <KnowledgeViewer />
      </QueryClientProvider>
    </CssVarsProvider>
  );
  await act(async () => {});
  expect(screen.getByTestId('docx-url').textContent).toBe(OLD_URL);
};

// eslint-disable-next-line react-hooks/rules-of-hooks -- the stub is a plain accessor
const seedWorkBench = (id: string, files: IFabFileDocument[]) => useWorkBenchActions().setWorkBenchFiles(id, files);

const SOURCES: [string, string | null, () => void][] = [
  ['notebook', 'session-A', () => seedWorkBench('session-A', [docx(OLD_URL)])],
  ['new chat', null, () => seedWorkBench('', [docx(OLD_URL)])],
  ['message', 'session-A', () => client.setQueryData(fabFileKeys.ownBySession('session-A'), [docx(OLD_URL)])],
  ['system prompt', 'session-A', () => client.setQueryData(['system-prompt-files', ['file-1']], [docx(OLD_URL)])],
  [
    'pending upload',
    'session-A',
    () =>
      useSessionLayout.setState({
        pendingMessageFiles: [{ fabFile: docx(OLD_URL), uploadProgress: 100, status: 'complete' }],
      }),
  ],
  ['preview', 'session-A', () => useSessionLayout.setState({ previewFile: docx(OLD_URL) })],
];

describe('KnowledgeViewer after an AI edit that moves the file', () => {
  beforeEach(() => {
    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.error).mockClear();
    vi.mocked(copyToClipboard).mockClear();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    h.post.mockReset().mockResolvedValue({ data: { modified: 'new text' } });
    h.fetchFile.mockReset().mockResolvedValue(docx(NEW_URL));
    h.readText.mockReset().mockResolvedValue('');
    seedWorkBench('session-A', []);
    seedWorkBench('', []);
    setKnowledgeViewer({ selectedTabIndex: 0, showLineNumbers: false });
    useSessionLayout.setState({
      layout: 'vertical',
      recentArtifacts: [],
      artifactData: undefined,
      selectedArtifactId: undefined,
      previewFile: null,
      pendingMessageFiles: [],
    });
  });

  afterEach(() => cleanup());

  it('updates the Markdown download while the saved file stays open in the same tab', async () => {
    const markdown = { ...docx(OLD_URL), fileName: 'notes.md', mimeType: 'text/markdown' };
    h.readText.mockImplementation(async ({ fileUrl }: { fileUrl: string }) =>
      fileUrl === OLD_URL ? 'old download' : 'new download'
    );
    h.sessionId.current = 'session-A';
    useSessionLayout.setState({ previewFile: markdown });
    render(
      <CssVarsProvider theme={appTheme}>
        <QueryClientProvider client={client}>
          <KnowledgeViewer />
        </QueryClientProvider>
      </CssVarsProvider>
    );
    expect(await screen.findByText('old download')).toBeTruthy();

    act(() => useSessionLayout.setState({ previewFile: { ...markdown, fileUrl: NEW_URL } }));

    expect(await screen.findByText('new download')).toBeTruthy();
  });

  describe('Markdown download', () => {
    const markdown = { ...docx(OLD_URL), fileName: 'notes.md', mimeType: 'text/markdown' } as IFabFileDocument;
    const openMarkdown = async () => {
      h.sessionId.current = 'session-A';
      useSessionLayout.setState({ previewFile: markdown });
      render(
        <CssVarsProvider theme={appTheme}>
          <QueryClientProvider client={client}>
            <KnowledgeViewer />
          </QueryClientProvider>
        </CssVarsProvider>
      );
      await act(async () => {});
    };
    const download = () => screen.getByTestId<HTMLButtonElement>('markdown-download');

    it('is disabled until the text for the current link has loaded', async () => {
      const newText = Promise.withResolvers<string>();
      h.readText.mockImplementation(({ fileUrl }: { fileUrl: string }) =>
        fileUrl === OLD_URL ? Promise.resolve('old download') : newText.promise
      );
      await openMarkdown();
      expect(download().disabled).toBe(false);

      act(() => useSessionLayout.setState({ previewFile: { ...markdown, fileUrl: NEW_URL } }));
      expect(download().disabled).toBe(true);

      await act(async () => newText.resolve('new download'));
      expect(download().disabled).toBe(false);
      expect(download().textContent).toBe('new download');
    });

    it('is enabled for an empty file', async () => {
      await openMarkdown();
      expect(download().disabled).toBe(false);
      expect(download().textContent).toBe('');
    });

    it('stays disabled when the text cannot be loaded', async () => {
      h.readText.mockRejectedValue(new Error('network down'));
      await openMarkdown();
      expect(download().disabled).toBe(true);
    });

    it('holds the new text when the edited file came back without a link', async () => {
      h.readText.mockImplementation(async ({ fileUrl }: { fileUrl: string }) =>
        fileUrl === OLD_URL ? 'old download' : 'new download'
      );
      await openMarkdown();
      vi.useFakeTimers();
      try {
        h.fetchFile.mockResolvedValue({ ...markdown, fileUrl: undefined, moderationStatus: 'scanning' });
        await click('edit-apply-now-btn');
        expect(download().disabled).toBe(true);

        h.fetchFile.mockResolvedValue({ ...markdown, fileUrl: NEW_URL });
        await act(async () => void (await vi.advanceTimersByTimeAsync(1_000)));
        expect(download().disabled).toBe(false);
        expect(download().textContent).toBe('new download');
      } finally {
        vi.useRealTimers();
      }
    });

    it('retries copy through the new link when the viewer could not read the old one', async () => {
      h.readText.mockRejectedValue(new Error('Initial download failed'));
      await openMarkdown();
      h.fetchFile.mockResolvedValue({ ...markdown, fileUrl: NEW_URL });
      h.readText.mockImplementation(async ({ fileUrl }: { fileUrl: string }) => {
        if (fileUrl === NEW_URL) return 'new text';
        throw Object.assign(new Error('Not ready'), { isAxiosError: true, response: { status: 404 } });
      });
      await click('knowledgeviewer-copy-btn');
      expect(copyToClipboard).toHaveBeenCalledExactlyOnceWith('new text');
      expect(toast.success).toHaveBeenCalledOnce();
    });

    it('copies a file that has no link yet', async () => {
      await openMarkdown();
      act(() => useSessionLayout.setState({ previewFile: { ...markdown, fileUrl: undefined } }));
      h.fetchFile.mockResolvedValue({ ...markdown, fileUrl: NEW_URL });
      h.readText.mockResolvedValue('new text');
      await click('knowledgeviewer-copy-btn');
      expect(copyToClipboard).toHaveBeenCalledExactlyOnceWith('new text');
    });

    it('says so when the browser refuses the copy', async () => {
      await openMarkdown();
      vi.mocked(copyToClipboard).mockResolvedValueOnce(false);
      await click('knowledgeviewer-copy-btn');
      expect(toast.error).toHaveBeenCalledExactlyOnceWith('Failed to copy content');
      expect(toast.success).not.toHaveBeenCalled();
    });

    it('reports a copy only once the clipboard write succeeds', async () => {
      await openMarkdown();
      const write = Promise.withResolvers<boolean>();
      vi.mocked(copyToClipboard).mockReturnValueOnce(write.promise);
      await click('knowledgeviewer-copy-btn');
      expect(screen.queryByTestId('CheckIcon')).toBeNull();
      await act(async () => write.resolve(true));
      expect(screen.getByTestId('CheckIcon')).toBeTruthy();
    });

    it('drops the old text when the refresh after an edit fails', async () => {
      h.readText.mockResolvedValue('old download');
      await openMarkdown();
      const newText = Promise.withResolvers<string>();
      h.readText.mockReturnValue(newText.promise);
      h.fetchFile.mockRejectedValue(new Error('network down'));
      await click('edit-apply-now-btn');
      expect(download().disabled).toBe(true);

      await act(async () => newText.resolve('new download'));
      expect(download().textContent).toBe('new download');
    });

    it('stops asking for the link once the viewer closes', async () => {
      h.readText.mockRejectedValue(
        Object.assign(new Error('Not ready'), { isAxiosError: true, response: { status: 404 } })
      );
      h.fetchFile.mockResolvedValue({ ...markdown, fileUrl: undefined, moderationStatus: 'scanning' });
      await openMarkdown();
      const asked = h.fetchFile.mock.calls.length;
      expect(asked).toBeGreaterThan(0);
      cleanup();
      await new Promise(resolve => setTimeout(resolve, 1_200));
      expect(h.fetchFile).toHaveBeenCalledTimes(asked);
    });
  });

  it.each([
    ['applied from the preview', ['edit-preview-btn', 'diff-preview-apply-btn']],
    ['applied immediately', ['edit-apply-now-btn']],
  ])('reports an edit %s once the viewer has the saved file', async (_, buttons) => {
    h.sessionId.current = null;
    await openIn(() => seedWorkBench('', [docx(OLD_URL)]));
    const saved = Promise.withResolvers<IFabFileDocument>();
    h.fetchFile.mockReturnValue(saved.promise);
    for (const button of buttons) await click(button);
    expect(toast.success).not.toHaveBeenCalled();

    await act(async () => saved.resolve(docx(NEW_URL)));
    expect(toast.success).toHaveBeenCalledOnce();
  });

  it('does not report a saved edit as failed when only the refresh fails', async () => {
    h.sessionId.current = null;
    await openIn(() => seedWorkBench('', [docx(OLD_URL)]));
    h.fetchFile.mockRejectedValue(new Error('network down'));
    await click('edit-preview-btn');
    await click('diff-preview-apply-btn');
    expect(toast.success).toHaveBeenCalledOnce();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each(SOURCES)('shows the new version of a %s file once changes are applied', async (_, sessionId, seed) => {
    h.sessionId.current = sessionId;
    await openIn(seed);
    await click('edit-preview-btn');
    await click('diff-preview-apply-btn');
    expect(screen.getByTestId('docx-url').textContent).toBe(NEW_URL);
  });

  it.each(SOURCES)('shows the new version of a %s file edited without a preview', async (_, sessionId, seed) => {
    h.sessionId.current = sessionId;
    await openIn(seed);
    await click('edit-apply-now-btn');
    expect(screen.getByTestId('docx-url').textContent).toBe(NEW_URL);
  });

  it.each([
    ['applied from the preview', ['edit-preview-btn', 'diff-preview-apply-btn']],
    ['applied immediately', ['edit-apply-now-btn']],
  ])('marks the cached file list stale after an edit %s', async (_, buttons) => {
    const listKey = fabFileKeys.ownList({ search: '', filters: {}, sort: 'asc', sortField: 'createdAt' });
    h.sessionId.current = null;
    await openIn(() => {
      seedWorkBench('', [docx(OLD_URL)]);
      client.setQueryData(listKey, { pages: [{ data: [docx(OLD_URL)] }], pageParams: [1] });
    });
    for (const button of buttons) await click(button);
    expect(client.getQueryState(listKey)?.isInvalidated).toBe(true);
    expect(screen.getByTestId('docx-url').textContent).toBe(NEW_URL);
  });

  describe('while the new version is still being scanned', () => {
    const held = (moderationStatus: string) =>
      ({ ...docx(NEW_URL), fileUrl: undefined, moderationStatus }) as unknown as IFabFileDocument;
    const applyEdit = async () => {
      h.sessionId.current = null;
      await openIn(() => seedWorkBench('', [docx(OLD_URL)]));
      vi.useFakeTimers();
      await click('edit-preview-btn');
      await click('diff-preview-apply-btn');
      expect(screen.queryByTestId('docx-url')).toBeNull();
    };
    const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

    afterEach(() => vi.useRealTimers());

    it('shows the new version once its link is ready', async () => {
      h.fetchFile.mockResolvedValue(held('scanning'));
      await applyEdit();
      await wait(2_500);
      h.fetchFile.mockResolvedValue(docx(NEW_URL));
      await wait(1_000);
      expect(screen.getByTestId('docx-url').textContent).toBe(NEW_URL);
    });

    it('keeps loading instead of reporting the file missing while a long scan runs', async () => {
      h.fetchFile.mockResolvedValue(held('pending'));
      await applyEdit();
      await wait(15_000);
      expect(screen.queryByText('Error: DOCX content not available')).toBeNull();
      expect(screen.getByRole('progressbar')).toBeTruthy();
      h.fetchFile.mockResolvedValue(docx(NEW_URL));
      await wait(1_000);
      expect(screen.getByTestId('docx-url').textContent).toBe(NEW_URL);
    });

    it('ends the wait when a metadata request stalls past the deadline', async () => {
      h.fetchFile.mockResolvedValue(held('pending'));
      await applyEdit();
      const response = Promise.withResolvers<IFabFileDocument>();
      h.fetchFile.mockReturnValue(response.promise);

      await wait(59_000);
      expect(screen.getByRole('progressbar')).toBeTruthy();
      await wait(1_000);

      expect(screen.getByText('Error: DOCX content not available')).toBeTruthy();
      expect(screen.queryByRole('progressbar')).toBeNull();
      await act(async () => response.resolve(docx(NEW_URL)));
      expect(screen.queryByTestId('docx-url')).toBeNull();
    });

    it.each([
      ['the scan blocks the file', 'blocked', 5_000],
      ['the file is clean but has no stored content', 'clean', 2_000],
      ['the scan never finishes', 'scanning', 70_000],
    ])('stops asking when %s', async (_, status, ms) => {
      h.fetchFile.mockResolvedValue(held(status));
      await applyEdit();
      await wait(ms);
      const calls = h.fetchFile.mock.calls.length;
      await wait(30_000);
      expect(h.fetchFile.mock.calls.length).toBe(calls);
      expect(screen.getByText('Error: DOCX content not available')).toBeTruthy();
    });
  });
});

describe('KnowledgeViewer opening a freshly uploaded file', () => {
  const xlsx = {
    ...docx(NEW_URL),
    fileName: 'sheet.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  } as unknown as IFabFileDocument;
  const scanning = (file: IFabFileDocument) =>
    ({ ...file, fileUrl: undefined, moderationStatus: 'pending' }) as unknown as IFabFileDocument;
  const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

  beforeEach(() => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    h.sessionId.current = null;
    seedWorkBench('', []);
    setKnowledgeViewer({ selectedTabIndex: 0, showLineNumbers: false });
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it.each([
    ['DOCX', docx(NEW_URL), 'docx-url'],
    ['Excel', xlsx, 'xlsx-url'],
  ])('keeps loading a %s file until its scan is done, then shows it', async (kind, file, viewerTestId) => {
    h.fetchFile.mockReset().mockResolvedValue(scanning(file));
    useSessionLayout.setState({
      layout: 'vertical',
      recentArtifacts: [],
      previewFile: null,
      pendingMessageFiles: [{ fabFile: scanning(file), uploadProgress: 100, status: 'complete' }],
    });
    render(
      <CssVarsProvider theme={appTheme}>
        <QueryClientProvider client={client}>
          <KnowledgeViewer />
        </QueryClientProvider>
      </CssVarsProvider>
    );
    await wait(20_000);
    expect(screen.queryByTestId(viewerTestId)).toBeNull();
    expect(screen.queryByText(`Error: ${kind} content not available`)).toBeNull();
    expect(screen.getByRole('progressbar')).toBeTruthy();

    h.fetchFile.mockResolvedValue(file);
    await wait(1_000);
    expect(screen.getByTestId(viewerTestId).textContent).toBe(NEW_URL);
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByText(`Error: ${kind} content not available`)).toBeNull();
  });
});
