// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const appTheme = extendTheme({ ...getThemeConfig() });

type TestFile = { fileName: string; mimeType: string; fileSize: number; fileUrl?: string };

const h = vi.hoisted(() => ({
  file: { fileName: '', mimeType: '', fileSize: 10 } as TestFile,
  copyToClipboard: vi.fn(),
  getContentFromFabfile: vi.fn(),
  getFabFileByIdFromServer: vi.fn(),
  toast: { error: vi.fn(), success: vi.fn() },
  realGetContentFromFabfile: undefined as undefined | ((args: { fileUrl?: string; mimeType?: string }) => Promise<string>),
}));

vi.mock('sonner', () => ({ toast: h.toast }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn() } }));

vi.mock('@client/app/contexts/SessionsContext', () => ({
  useWorkBenchStore: (selector: (state: { sessionStates: Record<string, { hydrated: boolean }> }) => unknown) =>
    selector({ sessionStates: {} }),
  useSessions: () => ({ currentSession: { id: 'session-A' }, currentSessionId: 'session-A' }),
  useWorkBenchFiles: () => [{ id: 'file-1', ...h.file }],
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
vi.mock('../common/DownloadMenu', () => ({
  default: () => null,
  downloadFile: vi.fn(),
  copyToClipboard: h.copyToClipboard,
}));

import axios from 'axios';
import KnowledgeViewer, { FileContent, setKnowledgeViewer } from './KnowledgeViewer';
import type { IFabFileDocument } from '@bike4mind/common';
import useSessionLayout from '@client/app/hooks/useSessionLayout';

const FILE_URL = 'https://f.test/n';
// A fresh upload: the chat's copy of the file has no link while the scan runs.
const freshNotes: TestFile = { fileName: 'notes.md', mimeType: 'text/markdown', fileSize: 10 };

const renderViewer = async (file: TestFile) => {
  h.file = file;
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

  it('copies the text the viewer loaded for a fresh upload that has no link of its own', async () => {
    h.getFabFileByIdFromServer.mockResolvedValue({ id: 'file-1', moderationStatus: 'clean', fileUrl: FILE_URL });
    await renderViewer(freshNotes);
    // The viewer polls for the link once a second, then loads the text with it.
    await waitFor(() => expect(h.getContentFromFabfile).toHaveBeenCalledWith(expect.objectContaining({ fileUrl: FILE_URL })), {
      timeout: 3000,
    });
    await act(async () => {});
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

  it('shows the error and no check mark when there is neither loaded text nor a link', async () => {
    await renderViewer(freshNotes);

    const copyButton = await clickCopy();

    expect(h.toast.error).toHaveBeenCalledExactlyOnceWith('No file URL available');
    expect(h.toast.success).not.toHaveBeenCalled();
    expect(h.copyToClipboard).not.toHaveBeenCalled();
    expectNoCheckMark(copyButton);
  });

  it('shows no check mark when the clipboard rejects the write', async () => {
    h.copyToClipboard.mockResolvedValue(false);
    await renderViewer({ ...freshNotes, fileUrl: FILE_URL });

    const copyButton = await clickCopy();

    expect(h.copyToClipboard).toHaveBeenCalledExactlyOnceWith('# Notes');
    expect(h.toast.error).toHaveBeenCalledExactlyOnceWith('Failed to copy to clipboard');
    expect(h.toast.success).not.toHaveBeenCalled();
    expectNoCheckMark(copyButton);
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
  });

  it('copies the loaded text of a file with a link without fetching it again', async () => {
    h.getContentFromFabfile.mockResolvedValue('plain notes');
    await renderViewer({ fileName: 'notes.txt', mimeType: 'text/plain', fileSize: 10, fileUrl: FILE_URL });
    expect(h.getContentFromFabfile).toHaveBeenCalledTimes(1);

    const copyButton = await clickCopy();

    expect(h.getContentFromFabfile).toHaveBeenCalledTimes(1);
    expect(h.copyToClipboard).toHaveBeenCalledExactlyOnceWith('plain notes');
    expect(screen.getByLabelText('Copied!')).toContainElement(copyButton);
  });

  it('pretty-prints loaded JSON before copying it', async () => {
    h.getContentFromFabfile.mockResolvedValue('{"a":1}');
    await renderViewer({ fileName: 'data.json', mimeType: 'application/json', fileSize: 10, fileUrl: FILE_URL });

    await clickCopy();

    expect(h.copyToClipboard).toHaveBeenCalledExactlyOnceWith('{\n  "a": 1\n}');
  });
});

describe('FileContent text report', () => {
  beforeEach(() => {
    h.getContentFromFabfile.mockReset().mockResolvedValue('# Notes');
  });

  afterEach(() => {
    cleanup();
  });

  const renderFileContent = async (mimeType: string, onTextLoaded: (fileId: string, text: string | null) => void) => {
    const file = { id: 'file-1', fileName: 'notes', mimeType, fileUrl: FILE_URL } as IFabFileDocument;
    render(
      <CssVarsProvider theme={appTheme}>
        <FileContent file={file} signedUrl={FILE_URL} fetching={false} onTextLoaded={onTextLoaded} />
      </CssVarsProvider>
    );
    await act(async () => {});
  };

  it('clears the text before a load and reports it once shown', async () => {
    const onTextLoaded = vi.fn();
    await renderFileContent('text/markdown', onTextLoaded);

    expect(onTextLoaded.mock.calls).toEqual([
      ['file-1', null],
      ['file-1', '# Notes'],
    ]);
  });

  it('reports no text for a file whose viewer loads its own bytes', async () => {
    const onTextLoaded = vi.fn();
    await renderFileContent('application/pdf', onTextLoaded);

    expect(onTextLoaded.mock.calls).toEqual([['file-1', null]]);
  });
});
