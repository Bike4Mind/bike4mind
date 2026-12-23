// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, act, cleanup, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { SupportedFabFileMimeTypes, type IFabFileDocument } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';

const appTheme = extendTheme({ ...getThemeConfig() });

const h = vi.hoisted(() => ({
  post: vi.fn(),
  refetch: vi.fn(),
  noFiles: [] as IFabFileDocument[],
  systemFiles: [] as IFabFileDocument[],
}));

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: vi.fn(), post: h.post, put: vi.fn() } }));

vi.mock('@client/app/contexts/SessionsContext', () => ({
  useWorkBenchStore: (selector: (state: { sessionStates: Record<string, { hydrated: boolean }> }) => unknown) =>
    selector({ sessionStates: {} }),
  useSessions: () => ({ currentSession: null, currentSessionId: null }),
  useWorkBenchFiles: () => h.noFiles,
  useSystemPromptFiles: () => ({ systemFiles: h.systemFiles }),
  useWorkBenchActions: () => ({ setWorkBenchFiles: vi.fn() }),
}));
vi.mock('@client/app/hooks/useMessageFiles', () => ({ useMessageFiles: () => h.noFiles }));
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
vi.mock('@client/app/utils/fabFileUtils', () => ({
  getContentFromFabfile: vi.fn().mockResolvedValue(''),
  GetFileIcon: () => null,
}));
vi.mock('@client/app/utils/filesAPICalls', () => ({ getFabFileByIdFromServer: h.refetch }));

vi.mock('./EditFileDialog', () => ({
  default: ({ onSubmit }: { onSubmit: (instruction: string, options: Partial<EditOptions>) => Promise<void> }) => (
    <>
      <button
        data-testid="edit-dialog-preview-btn"
        onClick={() => onSubmit('fix it', { returnDiff: true }).catch(() => {})}
      />
      <button
        data-testid="edit-dialog-apply-now-btn"
        onClick={() => onSubmit('fix it', { applyImmediately: true }).catch(() => {})}
      />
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
import type { EditOptions } from './EditFileDialog';
import { MessageFileThumbnails } from '../Session/MessageFileThumbnails';
import useSessionLayout from '@client/app/hooks/useSessionLayout';

const OLD_TEXT = 'The sky is green today.';
const NEW_TEXT = 'The sky is blue today.';

const attach = (fileName: string, mimeType: string) => {
  const localFile = new File([OLD_TEXT], fileName);
  useSessionLayout.setState({
    pendingMessageFiles: [
      {
        fabFile: { id: 'file-1', fileName, mimeType, fileSize: 24 } as IFabFileDocument,
        uploadProgress: 100,
        status: 'complete',
        scope: 'message',
        localFile,
      },
    ],
  });
  return localFile;
};

const AttachedTiles = () => (
  <MessageFileThumbnails files={useSessionLayout(s => s.pendingMessageFiles)} onRemove={vi.fn()} />
);

const renderViewer = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <CssVarsProvider theme={appTheme}>
      <QueryClientProvider client={client}>
        <KnowledgeViewer />
        <AttachedTiles />
      </QueryClientProvider>
    </CssVarsProvider>
  );
  await act(async () => {});
};

const click = async (testId: string) => {
  await act(async () => {
    fireEvent.click(screen.getByTestId(testId));
  });
};

const expectTileText = (text: string) =>
  waitFor(() => expect(screen.getByTestId('message-file-local-preview')).toHaveTextContent(text));

describe('KnowledgeViewer: the attached file tile after an AI edit', () => {
  beforeEach(() => {
    h.post.mockReset().mockResolvedValue({ data: { original: OLD_TEXT, modified: NEW_TEXT } });
    h.refetch.mockReset().mockImplementation(async () => ({
      ...useSessionLayout.getState().pendingMessageFiles[0].fabFile,
      fileUrl: 'https://f.test/n',
    }));
    setKnowledgeViewer({ selectedTabIndex: 0, showLineNumbers: false });
    useSessionLayout.setState({
      layout: 'vertical',
      recentArtifacts: [],
      artifactData: undefined,
      selectedArtifactId: undefined,
      previewFile: null,
    });
    h.systemFiles = [];
    attach('edit-test.md', SupportedFabFileMimeTypes.TXT_MARKDOWN);
  });

  afterEach(() => {
    cleanup();
    useSessionLayout.setState({ pendingMessageFiles: [] });
  });

  it('shows the edited text once a previewed edit is applied, not before', async () => {
    await renderViewer();
    await click('edit-dialog-preview-btn');
    await expectTileText(OLD_TEXT);

    await click('diff-preview-apply-btn');

    await expectTileText(NEW_TEXT);
  });

  it('shows the edited text after an edit applied immediately', async () => {
    await renderViewer();
    await expectTileText(OLD_TEXT);

    await click('edit-dialog-apply-now-btn');

    await expectTileText(NEW_TEXT);
  });

  it.each([
    ['previewed', ['edit-dialog-preview-btn', 'diff-preview-apply-btn']],
    ['immediate', ['edit-dialog-apply-now-btn']],
  ])('shows the edited text when the refetch fails (%s edit)', async (_name, clicks) => {
    h.refetch.mockRejectedValue(new Error('network down'));
    await renderViewer();

    for (const testId of clicks) await click(testId);

    await expectTileText(NEW_TEXT);
  });

  it.each([
    ['previewed', ['edit-dialog-preview-btn', 'diff-preview-apply-btn']],
    ['immediate', ['edit-dialog-apply-now-btn']],
  ])('shows the edited text when the file is open as a system prompt tab (%s edit)', async (_name, clicks) => {
    h.systemFiles = [useSessionLayout.getState().pendingMessageFiles[0].fabFile];
    await renderViewer();
    expect(screen.getAllByText('[System] edit-test.md').length).toBeGreaterThan(0);

    for (const testId of clicks) await click(testId);

    await expectTileText(NEW_TEXT);
  });

  it('keeps the old text when applying the edit fails', async () => {
    const localFile = useSessionLayout.getState().pendingMessageFiles[0].localFile;
    await renderViewer();
    await click('edit-dialog-preview-btn');
    h.post.mockRejectedValueOnce(new Error('network down'));

    await click('diff-preview-apply-btn');

    expect(h.post).toHaveBeenCalledTimes(2);
    expect(useSessionLayout.getState().pendingMessageFiles[0].localFile).toBe(localFile);
    await expectTileText(OLD_TEXT);
  });

  it.each([
    ['previewed', ['edit-dialog-preview-btn', 'diff-preview-apply-btn']],
    ['immediate', ['edit-dialog-apply-now-btn']],
  ])('leaves the local copy of an Office file alone (%s edit)', async (_name, clicks) => {
    const localFile = attach('report.docx', SupportedFabFileMimeTypes.DOCX);
    await renderViewer();

    for (const testId of clicks) await click(testId);

    expect(h.refetch).toHaveBeenCalled();
    expect(useSessionLayout.getState().pendingMessageFiles[0].localFile).toBe(localFile);
  });
});
