import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';
import useSessionLayout, { setSessionLayout } from '@client/app/hooks/useSessionLayout';
import { fabFileKeys } from '@client/app/hooks/data/fabFileKeys';
import KnowledgeModal, { useKnowledgeModal } from './KnowledgeModal';
import { getFabFileByIdFromServer, updateFileUtility } from '@client/app/utils/filesAPICalls';
import { getContentFromFabfile } from '@client/app/utils/fabFileUtils';

const {
  addToNotebookContext,
  createFabFileOnServerWithUpload,
  activeNotebook,
  toastSuccess,
  toastError,
  invalidateQueries,
  setQueryData,
  setQueriesData,
  setWorkBenchFiles,
} = vi.hoisted(() => ({
  addToNotebookContext: vi.fn(),
  createFabFileOnServerWithUpload: vi.fn(),
  activeNotebook: { value: { onScreen: true, sessionId: 's1' } as { onScreen: boolean; sessionId?: string | null } },
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  invalidateQueries: vi.fn(),
  setQueryData: vi.fn(),
  setQueriesData: vi.fn(),
  setWorkBenchFiles: vi.fn(),
}));

vi.mock('@client/app/hooks/useActiveNotebook', () => ({ useActiveNotebook: () => activeNotebook.value }));
vi.mock('@client/app/hooks/useNotebookContextFiles', () => ({
  useNotebookContextFiles: () => ({ addToNotebookContext }),
}));
vi.mock('@client/app/utils/filesAPICalls', () => ({
  createFabFileOnServerWithUpload,
  updateFileUtility: vi.fn(),
  getFabFileByIdFromServer: vi.fn(),
}));
vi.mock('@client/app/utils/userAPICalls', () => ({ updateUserToServer: vi.fn() }));
vi.mock('@client/app/utils/fabFileUtils', () => ({ getContentFromFabfile: vi.fn() }));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: () => ({ currentUser: { id: 'user-1', systemFiles: [] } }),
}));
vi.mock('@client/app/contexts/SessionsContext', () => ({
  useSessions: () => ({ setFilesMetaDataVersion: vi.fn(), currentSessionId: 's1' }),
  useWorkBenchActions: () => ({ setWorkBenchFiles }),
}));
vi.mock('@client/app/contexts/WebsocketContext', () => ({
  useWebsocket: () => ({ subscribeToAction: () => () => {} }),
}));
vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries, setQueryData, setQueriesData }),
}));
vi.mock('@tanstack/react-router', () => ({ useParams: () => ({}) }));
vi.mock('@client/app/components/help', () => ({ ContextHelpButton: () => null }));
vi.mock('sonner', () => ({ toast: { success: toastSuccess, error: toastError, info: vi.fn() } }));
vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const appTheme = extendTheme({ ...getThemeConfig() });
const createdFile = { id: 'created-1', fileName: 'Notes.md', mimeType: 'text/markdown' };

const renderCreateModal = async () => {
  render(
    <CssVarsProvider theme={appTheme}>
      <KnowledgeModal />
    </CssVarsProvider>
  );
  act(() => {
    useKnowledgeModal.setState({ open: true, selectedFabFileId: null, viewOnly: false });
  });
  fireEvent.change(await screen.findByTestId('knowledge-modal-name-input'), { target: { value: 'Notes.md' } });
};

const save = () => fireEvent.click(screen.getByTestId('knowledge-modal-save-btn'));

describe('KnowledgeModal create-save attach', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useKnowledgeModal.setState({ open: false, selectedFabFileId: null, viewOnly: false });
    createFabFileOnServerWithUpload.mockResolvedValue(createdFile);
    addToNotebookContext.mockResolvedValue(true);
  });

  it.each([
    { name: 'an existing notebook', notebook: { onScreen: true, sessionId: 's1' }, expectedId: 's1' },
    { name: '/new with no session yet', notebook: { onScreen: true, sessionId: null }, expectedId: null },
  ])('attaches the created file notebook-scoped on $name', async ({ notebook, expectedId }) => {
    activeNotebook.value = notebook;
    await renderCreateModal();
    save();
    await waitFor(() =>
      expect(addToNotebookContext).toHaveBeenCalledWith(expectedId, expect.objectContaining({ id: 'created-1' }), {
        propagateToProjects: false,
      })
    );
    expect(setWorkBenchFiles).not.toHaveBeenCalled();
  });

  it('does not attach when no notebook is on screen', async () => {
    activeNotebook.value = { onScreen: false };
    await renderCreateModal();
    save();
    await waitFor(() => expect(toastSuccess).toHaveBeenCalled());
    expect(createFabFileOnServerWithUpload).toHaveBeenCalled();
    expect(addToNotebookContext).not.toHaveBeenCalled();
  });

  it('still completes the save when the attach fails', async () => {
    activeNotebook.value = { onScreen: true, sessionId: 's1' };
    addToNotebookContext.mockRejectedValueOnce(new Error('PUT failed'));
    await renderCreateModal();
    save();
    await waitFor(() => expect(toastSuccess).toHaveBeenCalled());
    expect(addToNotebookContext).toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
    // Flush the rejected promise; an uncontained rejection fails the run.
    await new Promise(resolve => setTimeout(resolve, 0));
  });
});

// Audio and video open as a player with their generation details; the text editor, format picker and
// system-instruction controls are for text files, and fetching a song as text would download it for nothing.
describe('KnowledgeModal media files', () => {
  const song = {
    id: 'song-1',
    fileName: 'Sea Song.mp3',
    mimeType: 'audio/mpeg',
    fileUrl: 'https://files.example.test/song.mp3',
    fileUrlExpireAt: new Date(Date.now() + 60 * 60 * 1000),
    sourceMetadata: {
      generation: { generator: 'music', provider: 'elevenlabs', modelId: 'music_v2', prompt: 'A folk song' },
    },
  };

  const openFile = async (file: object) => {
    vi.mocked(getFabFileByIdFromServer).mockResolvedValue(file as never);
    render(
      <CssVarsProvider theme={appTheme}>
        <KnowledgeModal />
      </CssVarsProvider>
    );
    act(() => {
      useKnowledgeModal.setState({ open: true, selectedFabFileId: (file as { id: string }).id, viewOnly: false });
    });
  };

  beforeEach(() => {
    vi.mocked(getContentFromFabfile).mockReset();
  });

  it('plays a song with its generation details, without fetching it as text', async () => {
    await openFile(song);
    expect(await screen.findByTestId('media-player-audio')).toBeTruthy();
    expect(screen.getByTestId('generation-details-model').textContent).toBe('music_v2');
    expect(getContentFromFabfile).not.toHaveBeenCalled();
    expect(screen.queryByTestId('knowledge-modal-name-input')).toBeNull();
    expect(screen.queryByText('System Instructions')).toBeNull();
    expect(screen.queryByTestId('knowledge-modal-save-btn')).toBeNull();
    expect(screen.getByText('Viewing: Sea Song.mp3')).toBeTruthy();
  });

  it('plays a video', async () => {
    await openFile({ ...song, id: 'clip-1', fileName: 'clip.mp4', mimeType: 'video/mp4' });
    expect(await screen.findByTestId('media-player-video')).toBeTruthy();
  });

  const image = {
    ...song,
    id: 'img-1',
    fileName: 'fox.png',
    mimeType: 'image/png',
    fileUrl: 'https://files.example.test/fox.png',
  };

  it('shows generation details for a generated image', async () => {
    await openFile({
      ...image,
      sourceMetadata: { generation: { generator: 'image', provider: 'test', prompt: 'a red fox' } },
    });
    expect(await screen.findByTestId('generation-details')).toBeTruthy();
    expect(screen.getByTestId('generation-details-prompt').textContent).toContain('a red fox');
  });

  it('shows no generation details for an image without generation metadata', async () => {
    await openFile({ ...image, sourceMetadata: undefined });
    expect(await screen.findByText('Editing: fox.png')).toBeTruthy();
    expect(screen.queryByTestId('generation-details')).toBeNull();
  });
});

// A manual edit goes through PUT /api/files/[id], which refuses a rewrite that would exceed storage.
describe('KnowledgeModal save refusal', () => {
  const textFile = { id: 'doc-1', fileName: 'notes.txt', mimeType: 'text/plain' };
  const axiosError = (status: number, data: unknown) =>
    Object.assign(new Error('Request failed'), { isAxiosError: true, response: { status, data } });

  const editAndSave = async () => {
    vi.mocked(getFabFileByIdFromServer).mockResolvedValue(textFile as never);
    vi.mocked(getContentFromFabfile).mockResolvedValue('hello' as never);
    render(
      <CssVarsProvider theme={appTheme}>
        <KnowledgeModal />
      </CssVarsProvider>
    );
    act(() => {
      useKnowledgeModal.setState({ open: true, selectedFabFileId: textFile.id, viewOnly: false });
    });
    fireEvent.change(await screen.findByTestId('knowledge-modal-name-input'), { target: { value: 'notes2.txt' } });
    save();
  };

  beforeEach(() => {
    vi.clearAllMocks();
    useKnowledgeModal.setState({ open: false, selectedFabFileId: null, viewOnly: false });
  });

  it('shows the server storage-limit message when the save is refused for storage', async () => {
    vi.mocked(updateFileUtility).mockRejectedValue(
      axiosError(400, {
        error: 'Storage limit exceeded',
        errorCode: 'storage_limit_exceeded',
        used_bytes: 800_000,
        limit_bytes: 1_000_000,
        requested_bytes: 300_000,
        owner: 'user',
      })
    );
    await editAndSave();
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        'Not enough storage: you are using 800 kB of 1 MB, and this upload needs 300 kB. Free up at least 100 kB to continue.'
      )
    );
  });

  it('swaps the saved file into an open preview of it, and leaves another preview alone', async () => {
    const saved = { ...textFile, fileUrl: 'https://files.test/new' };
    vi.mocked(updateFileUtility).mockResolvedValue(saved as never);
    setSessionLayout({ previewFile: { ...textFile, fileUrl: 'https://files.test/old' } as never });
    await editAndSave();
    await waitFor(() => expect(useSessionLayout.getState().previewFile).toEqual(saved));

    const other = { ...textFile, id: 'doc-2' };
    setSessionLayout({ previewFile: other as never });
    save();
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(2));
    expect(useSessionLayout.getState().previewFile).toEqual(other);
    setSessionLayout({ previewFile: null as never });
  });

  it('updates attached copies before invalidating their queries on a manual save', async () => {
    const saved = { ...textFile, filePath: 'new/key', fileUrl: 'https://files.test/new' };
    vi.mocked(updateFileUtility).mockResolvedValue(saved as never);

    await editAndSave();

    await waitFor(() => expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: fabFileKeys.all }));
    const [, swap] = setQueryData.mock.calls.find(([key]) => key[1] === 'own') ?? [];
    expect(swap?.([textFile])).toEqual([saved]);
    expect(setQueriesData).toHaveBeenCalledWith({ queryKey: ['system-prompt-files'] }, expect.any(Function));
    expect(setQueryData.mock.invocationCallOrder[0]).toBeLessThan(invalidateQueries.mock.invocationCallOrder[0]);
  });

  it('keeps the generic message for any other save failure', async () => {
    vi.mocked(updateFileUtility).mockRejectedValue(axiosError(500, { error: 'boom' }));
    await editAndSave();
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Failed to save file content'));
  });
});
