// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, act, cleanup, fireEvent, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const appTheme = extendTheme({ ...getThemeConfig() });

type TestFile = { id?: string; fileName: string; mimeType: string; fileSize: number; fileUrl?: string };

const h = vi.hoisted(() => ({
  files: [] as TestFile[],
  copyToClipboard: vi.fn(),
  getContentFromFabfile: vi.fn(),
  getFabFileByIdFromServer: vi.fn(),
  toast: { error: vi.fn(), success: vi.fn() },
  realGetContentFromFabfile: undefined as
    typeof import('@client/app/utils/fabFileUtils').getContentFromFabfile | undefined,
  realCopyToClipboard: undefined as typeof import('../common/DownloadMenu').copyToClipboard | undefined,
}));

vi.mock('sonner', () => ({ toast: h.toast }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn() } }));

vi.mock('@client/app/contexts/SessionsContext', () => ({
  useWorkBenchStore: (selector: (state: { sessionStates: Record<string, { hydrated: boolean }> }) => unknown) =>
    selector({ sessionStates: {} }),
  useSessions: () => ({ currentSession: { id: 'session-A' }, currentSessionId: 'session-A' }),
  useWorkBenchFiles: () => h.files.map(file => ({ id: 'file-1', ...file })),
  useSystemPromptFiles: () => ({ systemFiles: [] }),
  useWorkBenchActions: () => ({ setWorkBenchFiles: vi.fn() }),
}));
vi.mock('@client/app/hooks/useMessageFiles', () => ({ useMessageFiles: () => [] }));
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
vi.mock('@client/app/hooks/data/artifacts', () => ({ useArtifact: () => ({ data: undefined }) }));
vi.mock('@client/app/hooks/useArtifactPersistence', () => ({ useArtifactPersistence: () => ({ isPersisted: false }) }));
vi.mock('@client/app/utils/fabFileUtils', async importOriginal => {
  const actual = await importOriginal<typeof import('@client/app/utils/fabFileUtils')>();
  h.realGetContentFromFabfile = actual.getContentFromFabfile;
  return { getContentFromFabfile: h.getContentFromFabfile };
});
vi.mock('@client/app/utils/filesAPICalls', () => ({ getFabFileByIdFromServer: h.getFabFileByIdFromServer }));

vi.mock('./EditFileDialog', () => ({ default: () => null }));
vi.mock('./DiffPreview', () => ({ default: () => null }));

vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('react-syntax-highlighter', () => ({ Prism: () => null }));
vi.mock('react-syntax-highlighter/dist/esm/styles/prism', () => ({ oneDark: {} }));
vi.mock('@client/app/components/ProfileModal/ContentPreviewModal', () => ({ default: () => null }));
vi.mock('./TextViewer', () => ({ default: ({ content }: { content: string }) => <pre>{content}</pre> }));
vi.mock('./MarkdownViewer', () => ({
  default: ({ content }: { content: string }) => <pre>{content}</pre>,
  UnmarkedCitedPassage: () => null,
}));
vi.mock('./DOCXViewer', () => ({ default: () => null }));
vi.mock('./CSVViewer', () => ({ default: () => null }));
vi.mock('./JSONViewer', () => ({ default: () => null }));
vi.mock('./XLSXViewer', () => ({ default: () => null }));
vi.mock('../Charts/MermaidChart', () => ({ default: () => null }));
vi.mock('../Charts/RechartsRenderer', () => ({ default: () => null }));
vi.mock('../Chess/ChessBoard', () => ({ default: () => null }));
vi.mock('../Chess/InteractiveChessBoard', () => ({ default: () => null }));
vi.mock('../common/DownloadMenu', async importOriginal => {
  const actual = await importOriginal<typeof import('../common/DownloadMenu')>();
  h.realCopyToClipboard = actual.copyToClipboard;
  return { default: () => null, downloadFile: vi.fn(), copyToClipboard: h.copyToClipboard };
});

import axios from 'axios';
import KnowledgeViewer, { setKnowledgeViewer } from './KnowledgeViewer';
import useSessionLayout from '@client/app/hooks/useSessionLayout';

const FILE_URL = 'https://f.test/n';
// A fresh upload: the chat's copy of the file has no link while the scan runs.
const freshNotes: TestFile = { fileName: 'notes.md', mimeType: 'text/markdown', fileSize: 10 };

const renderViewer = async (...files: TestFile[]) => {
  h.files = files;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <CssVarsProvider theme={appTheme}>
      <QueryClientProvider client={client}>
        <KnowledgeViewer />
      </QueryClientProvider>
    </CssVarsProvider>
  );
  await act(async () => {});
};

const clickCopy = async () => {
  const copyButton = screen.getByTestId('knowledgeviewer-copy-btn');
  await act(async () => {
    fireEvent.click(copyButton);
  });
  return copyButton;
};

const selectFile = async (name: string) => {
  fireEvent.click(screen.getByRole('combobox'));
  const option = await screen.findByRole('option', { name });
  await act(async () => {
    fireEvent.click(option);
  });
};

const expectNoCheckMark = (copyButton: HTMLElement) => {
  expect(screen.queryByLabelText('Copied!')).toBeNull();
  expect(screen.getByLabelText('Copy Content')).toContainElement(copyButton);
  expect(screen.queryByTestId('CheckIcon')).toBeNull();
};

describe('KnowledgeViewer copy button', () => {
  beforeEach(() => {
    h.copyToClipboard.mockReset().mockResolvedValue(true);
    h.getContentFromFabfile.mockReset().mockResolvedValue('# Notes');
    h.getFabFileByIdFromServer.mockReset().mockResolvedValue({ id: 'file-1', moderationStatus: 'pending' });
    h.toast.error.mockReset();
    h.toast.success.mockReset();
    setKnowledgeViewer({ selectedTabIndex: 0, showLineNumbers: false });
    useSessionLayout.setState({
      layout: 'vertical',
      recentArtifacts: [],
      artifactData: undefined,
      selectedArtifactId: undefined,
      previewFile: null,
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('copies a fresh upload once the server hands out its link', async () => {
    h.getFabFileByIdFromServer.mockResolvedValue({ id: 'file-1', moderationStatus: 'clean', fileUrl: FILE_URL });
    await renderViewer(freshNotes);
    vi.useFakeTimers();

    const copyButton = await clickCopy();

    expect(h.copyToClipboard).toHaveBeenCalledExactlyOnceWith('# Notes');
    expect(h.toast.success).toHaveBeenCalledWith('Content copied to clipboard');
    expect(h.toast.error).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Copied!')).toContainElement(copyButton);
    expect(screen.getByTestId('CheckIcon')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expectNoCheckMark(copyButton);
  });

  it('copies the loaded upload even when storage and link lookups are unavailable on click', async () => {
    vi.useFakeTimers();
    h.getFabFileByIdFromServer.mockResolvedValue({ id: 'file-1', moderationStatus: 'clean', fileUrl: FILE_URL });
    await renderViewer(freshNotes);
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(screen.getByText('# Notes')).toBeInTheDocument();
    h.getFabFileByIdFromServer.mockClear().mockRejectedValue(new Error('link lookup unavailable'));
    h.getContentFromFabfile.mockClear().mockRejectedValue(new Error('storage unavailable'));

    await clickCopy();

    expect(h.getFabFileByIdFromServer).not.toHaveBeenCalled();
    expect(h.getContentFromFabfile).not.toHaveBeenCalled();
    expect(h.copyToClipboard).toHaveBeenCalledExactlyOnceWith('# Notes');
  });

  it('copies the selected file and ignores an earlier file read that finishes after the switch', async () => {
    const slowText = Promise.withResolvers<string>();
    const otherUrl = 'https://f.test/other';
    h.getContentFromFabfile.mockImplementation(({ fileUrl }: { fileUrl: string }) =>
      fileUrl === FILE_URL ? slowText.promise : Promise.resolve('Other file')
    );
    await renderViewer(
      { fileName: 'slow.txt', mimeType: 'text/plain', fileSize: 10, fileUrl: FILE_URL },
      { id: 'file-2', fileName: 'other.txt', mimeType: 'text/plain', fileSize: 10, fileUrl: otherUrl }
    );
    await clickCopy();
    expect(h.copyToClipboard).not.toHaveBeenCalled();

    await selectFile('other.txt');
    expect(screen.getByText('Other file')).toBeInTheDocument();
    await clickCopy();
    await act(async () => slowText.resolve('Earlier file'));

    expect(h.copyToClipboard).toHaveBeenCalledExactlyOnceWith('Other file');
    expect(h.toast.success).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Earlier file')).toBeNull();

    await selectFile('slow.txt');
    expect(screen.getByText('Earlier file')).toBeInTheDocument();
    expectNoCheckMark(screen.getByTestId('knowledgeviewer-copy-btn'));
  });

  it('shows the error and no check mark when the server has no link for the file', async () => {
    h.getFabFileByIdFromServer.mockResolvedValue({ ...freshNotes, moderationStatus: 'approved' });
    await renderViewer(freshNotes);

    const copyButton = await clickCopy();

    expect(h.toast.error).toHaveBeenCalledExactlyOnceWith('Failed to fetch file content');
    expect(h.toast.success).not.toHaveBeenCalled();
    expect(h.copyToClipboard).not.toHaveBeenCalled();
    expectNoCheckMark(copyButton);
  });

  it('shows no check mark when the clipboard rejects the write', async () => {
    h.copyToClipboard.mockResolvedValue(false);
    await renderViewer({ ...freshNotes, fileUrl: FILE_URL });

    const copyButton = await clickCopy();

    expect(h.copyToClipboard).toHaveBeenCalledExactlyOnceWith('# Notes');
    expect(h.toast.error).toHaveBeenCalledExactlyOnceWith('Failed to copy content');
    expect(h.toast.success).not.toHaveBeenCalled();
    expectNoCheckMark(copyButton);
  });

  it('clears a previous success and ignores an older completion after a rejected copy', async () => {
    const olderWrite = Promise.withResolvers<boolean>();
    h.copyToClipboard.mockResolvedValueOnce(true).mockReturnValueOnce(olderWrite.promise).mockResolvedValueOnce(false);
    await renderViewer({ ...freshNotes, fileUrl: FILE_URL });
    await clickCopy();
    expect(screen.getByTestId('CheckIcon')).toBeInTheDocument();

    await clickCopy();
    const copyButton = await clickCopy();
    await act(async () => olderWrite.resolve(true));

    expect(h.toast.error).toHaveBeenCalledExactlyOnceWith('Failed to copy content');
    expect(h.toast.success).toHaveBeenCalledTimes(1);
    expectNoCheckMark(copyButton);
  });

  it('copies a code artifact and reports a denied native clipboard write', async () => {
    const code = 'const answer = 42;';
    useSessionLayout.setState({
      recentArtifacts: [
        {
          id: 'artifact_code_answer_1',
          type: 'code',
          mimeType: 'text/javascript',
          content: { title: 'Answer', description: '', language: 'javascript', code, lineCount: 1 },
        },
      ],
    });
    h.copyToClipboard.mockImplementation(h.realCopyToClipboard!);
    const writeText = vi
      .fn<Clipboard['writeText']>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new DOMException('Write denied', 'NotAllowedError'));
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await renderViewer();
      await clickCopy();
      expect(screen.getByTestId('CheckIcon')).toBeInTheDocument();

      const copyButton = await clickCopy();

      expect(writeText.mock.calls).toEqual([[code], [code]]);
      expect(h.toast.success).toHaveBeenCalledTimes(1);
      expect(h.toast.error).toHaveBeenCalledExactlyOnceWith('Failed to copy content');
      expectNoCheckMark(copyButton);
    } finally {
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('shows no check mark when the file text cannot be fetched', async () => {
    h.getContentFromFabfile.mockRejectedValue(new Error('network down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await renderViewer({ fileName: 'notes.txt', mimeType: 'text/plain', fileSize: 10, fileUrl: FILE_URL });

    const copyButton = await clickCopy();

    expect(h.toast.error).toHaveBeenCalledExactlyOnceWith('Failed to fetch file content');
    expect(h.copyToClipboard).not.toHaveBeenCalled();
    expectNoCheckMark(copyButton);
  });

  describe('image whose bytes cannot be copied', () => {
    const image: TestFile = { fileName: 'cat.png', mimeType: 'image/png', fileSize: 10, fileUrl: FILE_URL };

    beforeEach(() => {
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'));
      vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    it('copies the image link instead and shows the check mark', async () => {
      await renderViewer(image);

      const copyButton = await clickCopy();

      expect(h.copyToClipboard).toHaveBeenCalledExactlyOnceWith(FILE_URL);
      expect(h.toast.success).toHaveBeenCalledExactlyOnceWith('Image URL copied to clipboard');
      expect(screen.getByLabelText('Copied!')).toContainElement(copyButton);
    });

    it('shows the error and no check mark when the clipboard also rejects the link', async () => {
      h.copyToClipboard.mockResolvedValue(false);
      await renderViewer(image);

      const copyButton = await clickCopy();

      expect(h.toast.error).toHaveBeenCalledExactlyOnceWith('Failed to copy content');
      expect(h.toast.success).not.toHaveBeenCalled();
      expectNoCheckMark(copyButton);
    });
  });

  describe('with the real download', () => {
    const textFile: TestFile = { fileName: 'notes.txt', mimeType: 'text/plain', fileSize: 10, fileUrl: FILE_URL };
    const bytes = (text: string) => ({ data: new TextEncoder().encode(text).buffer });

    beforeEach(() => {
      h.getContentFromFabfile.mockImplementation(args => h.realGetContentFromFabfile!(args));
      vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    it('downloads again on copy when the viewer could not download the file', async () => {
      const get = vi
        .spyOn(axios, 'get')
        .mockRejectedValueOnce(new Error('network down'))
        .mockResolvedValueOnce(bytes('real notes'));
      await renderViewer(textFile);
      expect(get).toHaveBeenCalledTimes(1);

      const copyButton = await clickCopy();

      expect(get).toHaveBeenCalledTimes(2);
      expect(h.copyToClipboard).toHaveBeenCalledExactlyOnceWith('real notes');
      expect(h.toast.error).not.toHaveBeenCalled();
      expect(screen.getByLabelText('Copied!')).toContainElement(copyButton);
    });

    it('shows the fetch error and no check mark when both downloads fail', async () => {
      vi.spyOn(axios, 'get').mockRejectedValue(new Error('network down'));
      await renderViewer(textFile);

      const copyButton = await clickCopy();

      expect(h.toast.error).toHaveBeenCalledExactlyOnceWith('Failed to fetch file content');
      expect(h.copyToClipboard).not.toHaveBeenCalled();
      expectNoCheckMark(copyButton);
    });

    it('copies a successfully loaded empty file without downloading it again', async () => {
      const get = vi.spyOn(axios, 'get').mockResolvedValueOnce(bytes(''));
      await renderViewer(textFile);

      const copyButton = await clickCopy();

      expect(get).toHaveBeenCalledTimes(1);
      expect(h.copyToClipboard).toHaveBeenCalledExactlyOnceWith('');
      expect(h.toast.error).not.toHaveBeenCalled();
      expect(screen.getByLabelText('Copied!')).toContainElement(copyButton);
    });
  });

  it('pretty-prints JSON before copying it', async () => {
    h.getContentFromFabfile.mockResolvedValue('{"a":1}');
    await renderViewer({ fileName: 'data.json', mimeType: 'application/json', fileSize: 10, fileUrl: FILE_URL });

    await clickCopy();

    expect(h.copyToClipboard).toHaveBeenCalledExactlyOnceWith('{\n  "a": 1\n}');
  });
});
