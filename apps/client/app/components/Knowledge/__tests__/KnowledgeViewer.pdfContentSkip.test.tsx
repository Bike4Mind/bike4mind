// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, act, screen } from '@testing-library/react';
import type { IFabFileDocument } from '@bike4mind/common';

const h = vi.hoisted(() => ({
  getContentFromFabfile: vi.fn(() => Promise.resolve('fetched content')),
  getFabFileByIdFromServer: vi.fn(),
}));

vi.mock('@client/app/utils/fabFileUtils', () => ({
  getContentFromFabfile: h.getContentFromFabfile,
}));
vi.mock('@client/app/utils/filesAPICalls', () => ({ getFabFileByIdFromServer: h.getFabFileByIdFromServer }));

vi.mock('@client/app/hooks/useSessionLayout', () => ({
  default: (selector?: (s: { citedPassage: unknown }) => unknown) =>
    selector ? selector({ citedPassage: null }) : { citedPassage: null },
}));

// Shallow: none of these participate in the branch under test (PdfViewer is dynamic()-loaded,
// so it is stubbed out the same way next/dynamic is below).
vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('react-syntax-highlighter', () => ({ Prism: () => null }));
vi.mock('react-syntax-highlighter/dist/esm/styles/prism', () => ({ oneDark: {} }));
vi.mock('../MarkdownViewer', () => ({
  default: ({ content }: { content: string }) => <div data-testid="markdown-viewer">{content}</div>,
  UnmarkedCitedPassage: () => null,
}));
vi.mock('@client/app/components/Charts/MermaidChart', () => ({ default: () => null }));
vi.mock('../TextViewer', () => ({ default: () => null }));
vi.mock('../DOCXViewer', () => ({ default: () => null }));
vi.mock('../CSVViewer', () => ({ default: () => null }));
vi.mock('../JSONViewer', () => ({ default: () => null }));
vi.mock('../XLSXViewer', () => ({ default: () => null }));
vi.mock('../DiffPreview', () => ({ default: () => null }));
vi.mock('../EditFileDialog', () => ({ default: () => null }));
vi.mock('@client/app/components/Charts/RechartsRenderer', () => ({ default: () => null }));
vi.mock('@client/app/components/Chess/ChessBoard', () => ({ default: () => null }));
vi.mock('@client/app/components/Chess/InteractiveChessBoard', () => ({ default: () => null }));
vi.mock('@client/app/components/common/DownloadMenu', () => ({
  default: () => null,
  downloadFile: vi.fn(),
  copyToClipboard: vi.fn(),
}));
vi.mock('@client/app/components/ProfileModal/ContentPreviewModal', () => ({ default: () => null }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn() } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { FileContent } from '../KnowledgeViewer';

const pdfFile = {
  id: 'file-pdf',
  fileName: 'contract.pdf',
  mimeType: 'application/pdf',
  fileUrl: 'https://files.example.test/contract.pdf',
} as IFabFileDocument;

const markdownFile = {
  id: 'file-md',
  fileName: 'notes.md',
  mimeType: 'text/markdown',
  fileUrl: 'https://files.example.test/notes.md',
} as IFabFileDocument;

const renderFile = async (file: IFabFileDocument) => {
  const result = render(<FileContent file={file} signedUrl={file.fileUrl} fetching={false} />);
  // The (skipped-for-PDF) content fetch is async; let pending microtasks flush.
  await act(async () => {});
  return result;
};

/**
 * #3785 lazily loads unpdf's ~1.6 MB pdf.js bundle inside getContentFromFabfile. The PDF branch
 * of FileContent renders PdfViewer straight off the signed URL and never reads `content`, so
 * calling getContentFromFabfile for a PDF re-downloads the file and parses it on the main thread
 * for nothing. Guards against that regressing silently.
 */
describe('FileContent skips content fetch for PDFs', () => {
  beforeEach(() => {
    h.getContentFromFabfile.mockClear();
  });
  afterEach(() => cleanup());

  it('does NOT call getContentFromFabfile for a PDF', async () => {
    await renderFile(pdfFile);

    expect(h.getContentFromFabfile).not.toHaveBeenCalled();
  });

  it('still calls getContentFromFabfile for a non-PDF file (markdown)', async () => {
    await renderFile(markdownFile);

    expect(h.getContentFromFabfile).toHaveBeenCalledTimes(1);
    expect(h.getContentFromFabfile).toHaveBeenCalledWith(
      expect.objectContaining({ fileUrl: markdownFile.fileUrl, mimeType: 'text/markdown' })
    );
  });
});

// Audio and video play straight off the signed URL through MediaPlayer; their bytes are never text.
describe('FileContent plays media without fetching it as text', () => {
  beforeEach(() => {
    h.getContentFromFabfile.mockClear();
  });
  afterEach(() => cleanup());

  it.each([
    ['audio', 'audio/mpeg', 'media-player-audio'],
    ['video', 'video/mp4', 'media-player-video'],
  ])('%s', async (_kind, mimeType, testId) => {
    await renderFile({
      id: 'file-media',
      fileName: 'media',
      mimeType,
      fileUrl: 'https://files.example.test/media',
      sourceMetadata: { generation: { generator: 'music', provider: 'elevenlabs', prompt: 'A folk song' } },
    } as IFabFileDocument);

    expect(screen.getByTestId(testId).getAttribute('src')).toBe('https://files.example.test/media');
    expect(screen.getByTestId('generation-details')).toBeTruthy();
    expect(h.getContentFromFabfile).not.toHaveBeenCalled();
  });
});

describe('FileContent follows a Markdown save', () => {
  const saved = { ...markdownFile, fileUrl: 'https://files.example.test/saved.md' };
  const missing = Object.assign(new Error('Retired file URL'), { isAxiosError: true, response: { status: 404 } });

  afterEach(() => {
    cleanup();
    vi.resetAllMocks();
  });

  it('ignores a retired link response that arrives after the new text', async () => {
    const oldRead = Promise.withResolvers<string>();
    h.getContentFromFabfile.mockImplementationOnce(() => oldRead.promise).mockResolvedValueOnce('new text');
    h.getFabFileByIdFromServer.mockResolvedValue(markdownFile);
    const { rerender } = render(<FileContent file={markdownFile} signedUrl={markdownFile.fileUrl} fetching={false} />);

    rerender(<FileContent file={saved} signedUrl={saved.fileUrl} fetching={false} />);
    expect(await screen.findByText('new text')).toBeTruthy();

    await act(async () => oldRead.reject(missing));
    expect(screen.getByText('new text')).toBeTruthy();
  });

  it('loads fresh text when the open copy still has a retired link', async () => {
    h.getContentFromFabfile.mockRejectedValueOnce(missing).mockResolvedValueOnce('new text');
    h.getFabFileByIdFromServer.mockResolvedValue(saved);

    await renderFile(markdownFile);

    expect(await screen.findByText('new text')).toBeTruthy();
    expect(h.getFabFileByIdFromServer).toHaveBeenCalledExactlyOnceWith(markdownFile.id, expect.any(AbortSignal));
  });

  it('shows the new text when the new link itself is not ready yet', async () => {
    h.getContentFromFabfile.mockRejectedValueOnce(missing).mockResolvedValueOnce('new text');
    h.getFabFileByIdFromServer.mockResolvedValue(saved);

    await renderFile(saved);

    expect(await screen.findByText('new text')).toBeTruthy();
  });

  it('reads a listing-only file through its listed link, even one about to expire', async () => {
    const listed = { ...saved, listingOnly: true, fileUrlExpireAt: new Date() } as IFabFileDocument;
    h.getContentFromFabfile.mockResolvedValueOnce('listed text');

    await renderFile(listed);

    expect(await screen.findByText('listed text')).toBeTruthy();
    expect(h.getContentFromFabfile).toHaveBeenCalledWith(expect.objectContaining({ fileUrl: listed.fileUrl }));
    expect(h.getFabFileByIdFromServer).not.toHaveBeenCalled();
  });

  it('stops asking for the link once the preview closes', async () => {
    vi.useFakeTimers();
    try {
      h.getContentFromFabfile.mockRejectedValue(missing);
      h.getFabFileByIdFromServer.mockResolvedValue({ ...saved, fileUrl: undefined, moderationStatus: 'scanning' });
      const { unmount } = await renderFile(saved);
      expect(h.getFabFileByIdFromServer).toHaveBeenCalledOnce();

      unmount();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.getFabFileByIdFromServer).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});
