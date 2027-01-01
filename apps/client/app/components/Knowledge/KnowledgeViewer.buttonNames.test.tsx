// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, act, cleanup, fireEvent, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const appTheme = extendTheme({ ...getThemeConfig() });

const h = vi.hoisted(() => ({
  file: { fileName: '', mimeType: '', fileSize: 10 },
  copyToClipboard: vi.fn().mockResolvedValue(true),
}));
const markdownFile = { fileName: 'notes.md', mimeType: 'text/markdown', fileSize: 10 };

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn() } }));

vi.mock('@client/app/contexts/SessionsContext', () => ({
  useWorkBenchStore: (selector: (state: { sessionStates: Record<string, { hydrated: boolean }> }) => unknown) =>
    selector({ sessionStates: {} }),
  useSessions: () => ({ currentSession: { id: 'session-A' }, currentSessionId: 'session-A' }),
  useWorkBenchFiles: () => [{ id: 'file-1', fileUrl: 'https://f.test/n', ...h.file }],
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
vi.mock('@client/app/utils/fabFileUtils', () => ({ getContentFromFabfile: vi.fn().mockResolvedValue('# Notes') }));
vi.mock('@client/app/utils/filesAPICalls', () => ({
  getFabFileByIdFromServer: vi.fn().mockResolvedValue({ id: 'file-1', fileUrl: 'https://f.test/n' }),
}));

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

import KnowledgeViewer, { setKnowledgeViewer } from './KnowledgeViewer';
import useSessionLayout from '@client/app/hooks/useSessionLayout';

const renderViewer = async (file: typeof h.file) => {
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

describe('KnowledgeViewer toolbar button names', () => {
  beforeEach(() => {
    h.copyToClipboard.mockClear();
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
    vi.unstubAllGlobals();
  });

  it.each(['desktop', 'phone'])('names both buttons for an editable file on %s', async viewport => {
    const matchMedia = window.matchMedia;
    const phoneQuery = appTheme.breakpoints.down('sm').replace(/^@media\s*/, '');
    vi.stubGlobal('matchMedia', (query: string) => ({
      ...matchMedia(query),
      matches: viewport === 'phone' && query === phoneQuery,
    }));

    await renderViewer(markdownFile);

    const editButton = screen.getByRole('button', { name: 'Edit with AI' });
    expect(editButton).toBe(screen.getByTestId('knowledgeviewer-ai-edit-btn'));
    expect(editButton).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Copy content' })).toBe(screen.getByTestId('knowledgeviewer-copy-btn'));
  });

  it.each([
    [{ fileName: 'notes.txt', mimeType: 'text/plain', fileSize: 10 }, 'This file type is not supported.'],
    [{ ...markdownFile, fileSize: 50 * 1024 }, 'File is too large.'],
  ])('keeps the Edit with AI name when disabled (%#)', async (file, reason) => {
    await renderViewer(file);

    const editButton = screen.getByRole('button', { name: 'Edit with AI' });
    expect(editButton).toBe(screen.getByTestId('knowledgeviewer-ai-edit-btn'));
    expect(editButton).toBeDisabled();
    expect(screen.getByLabelText(`Edit with AI disabled. ${reason}`)).toContainElement(editButton);
  });

  it('offers no AI edit for a listing-only file', async () => {
    await renderViewer({ ...markdownFile, listingOnly: true } as typeof h.file);

    expect(screen.getByTestId('knowledgeviewer-copy-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('knowledgeviewer-ai-edit-btn')).not.toBeInTheDocument();
  });

  it('copies Markdown and keeps the Copy content name through the confirmation', async () => {
    await renderViewer(markdownFile);
    vi.useFakeTimers();

    const copyButton = screen.getByRole('button', { name: 'Copy content' });
    await act(async () => {
      fireEvent.click(copyButton);
    });

    expect(h.copyToClipboard).toHaveBeenCalledExactlyOnceWith('# Notes');
    expect(screen.getByRole('button', { name: 'Copy content' })).toBe(copyButton);
    expect(screen.getByLabelText('Copied!')).toContainElement(copyButton);

    act(() => {
      vi.advanceTimersByTime(2000);
    });

    expect(screen.getByRole('button', { name: 'Copy content' })).toBe(copyButton);
    expect(screen.getByLabelText('Copy Content')).toContainElement(copyButton);
  });
});
