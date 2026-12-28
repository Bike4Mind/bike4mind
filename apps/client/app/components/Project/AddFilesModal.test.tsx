import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { fabFileKeys } from '@client/app/hooks/data/fabFileKeys';
import { toast } from 'sonner';
import ProjectAddFilesModal from './AddFilesModal';

const filesState = vi.hoisted(() => ({ files: [] as { id: string; fileName: string }[] }));
const createFabFileOnServerWithUpload = vi.hoisted(() => vi.fn());

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@client/app/hooks/data/fabFiles', () => ({
  useGetFabFiles: () => ({
    data: { pages: [{ data: filesState.files }] },
    fetchNextPage: vi.fn(),
    hasNextPage: false,
    isFetchingNextPage: false,
  }),
}));
vi.mock('@client/app/hooks/data/projects', () => ({
  useAddFilesToProject: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock('@client/app/utils/fabFileUtils', () => ({ GetFileIcon: () => null }));
vi.mock('@client/app/utils/filesAPICalls', () => ({ createFabFileOnServerWithUpload }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const theme = extendTheme({ ...getThemeConfig() });

function renderModal(onAdd: (ids: string[]) => void = vi.fn(), queryClient = new QueryClient()) {
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <CssVarsProvider theme={theme}>{children}</CssVarsProvider>
    </QueryClientProvider>
  );
  const utils = render(<ProjectAddFilesModal projectId="" onAdd={onAdd} />, { wrapper: Wrapper });
  fireEvent.click(screen.getByText('projects.modals.files.button_label', { exact: false }));
  return utils;
}

describe('ProjectAddFilesModal empty state', () => {
  beforeEach(() => {
    filesState.files = [];
    createFabFileOnServerWithUpload.mockReset();
    vi.mocked(toast.error).mockClear();
  });

  it('offers an upload action when the user has no files', () => {
    renderModal();
    expect(screen.getByText('projects.modals.files.no_files_upload_hint')).toBeTruthy();
    expect(screen.getByTestId('add-files-modal-upload-btn')).toBeTruthy();
  });

  it('uploads the picked file and pre-selects it', async () => {
    createFabFileOnServerWithUpload.mockResolvedValue({ id: 'new-file', fileName: 'notes.txt' });
    const { rerender } = renderModal();

    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    fireEvent.change(screen.getByTestId('add-files-modal-file-input'), { target: { files: [file] } });

    await waitFor(() => expect(createFabFileOnServerWithUpload).toHaveBeenCalledTimes(1));
    expect(createFabFileOnServerWithUpload.mock.calls[0][0]).toMatchObject({ fileName: 'notes.txt' });

    filesState.files = [{ id: 'new-file', fileName: 'notes.txt' }];
    rerender(<ProjectAddFilesModal projectId="" onAdd={vi.fn()} />);

    await waitFor(() =>
      expect(screen.getByTestId('generic-add-items-submit-btn').textContent).toContain(
        'projects.modals.generic.add_items'
      )
    );
    expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(true);
  });

  it('marks cached file search lists stale after an upload', async () => {
    createFabFileOnServerWithUpload.mockResolvedValue({ id: 'new-file', fileName: 'notes.txt' });
    const listKey = fabFileKeys.searchPaginated({ page: 1 });
    const queryClient = new QueryClient();
    queryClient.setQueryData(listKey, { data: [], total: 0 });
    renderModal(vi.fn(), queryClient);

    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    fireEvent.change(screen.getByTestId('add-files-modal-file-input'), { target: { files: [file] } });

    await waitFor(() => expect(queryClient.getQueryState(listKey)?.isInvalidated).toBe(true));
  });

  it('toasts the error and selects nothing when the upload fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    createFabFileOnServerWithUpload.mockRejectedValue(new Error('upload exploded'));
    renderModal();

    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    fireEvent.change(screen.getByTestId('add-files-modal-file-input'), { target: { files: [file] } });

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect((screen.getByTestId('add-files-modal-upload-btn') as HTMLButtonElement).disabled).toBe(false)
    );
  });

  it('uploads every picked file and selects only the ones that succeed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    createFabFileOnServerWithUpload
      .mockResolvedValueOnce({ id: 'file-a', fileName: 'a.txt' })
      .mockRejectedValueOnce(new Error('nope'))
      .mockResolvedValueOnce({ id: 'file-c', fileName: 'c.txt' });
    const onAdd = vi.fn();
    const { rerender } = renderModal(onAdd);

    const files = ['a.txt', 'b.txt', 'c.txt'].map(name => new File(['x'], name, { type: 'text/plain' }));
    fireEvent.change(screen.getByTestId('add-files-modal-file-input'), { target: { files } });

    await waitFor(() => expect(createFabFileOnServerWithUpload).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));

    filesState.files = [
      { id: 'file-a', fileName: 'a.txt' },
      { id: 'file-c', fileName: 'c.txt' },
    ];
    rerender(<ProjectAddFilesModal projectId="" onAdd={onAdd} />);

    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(2));
    screen.getAllByRole('checkbox').forEach(box => expect((box as HTMLInputElement).checked).toBe(true));
    fireEvent.click(screen.getByTestId('generic-add-items-submit-btn'));
    expect(onAdd).toHaveBeenCalledWith(['file-a', 'file-c']);
  });

  it('shows the uploading label while uploads are in flight', async () => {
    createFabFileOnServerWithUpload.mockReturnValue(new Promise(() => {}));
    renderModal();

    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    fireEvent.change(screen.getByTestId('add-files-modal-file-input'), { target: { files: [file] } });

    await waitFor(() =>
      expect(screen.getByTestId('add-files-modal-upload-btn').textContent).toContain('projects.modals.files.uploading')
    );
  });

  it('keeps the plain message once a search term is entered', async () => {
    renderModal();
    fireEvent.change(screen.getByTestId('generic-add-items-search-input').querySelector('input')!, {
      target: { value: 'zzz' },
    });
    await waitFor(() => expect(screen.queryByTestId('add-files-modal-upload-btn')).toBeNull());
  });
});

describe('ProjectAddFilesModal row checkboxes', () => {
  it('names each row checkbox with its file name and toggles through it', () => {
    filesState.files = [
      { id: 'file-a', fileName: 'report.pdf' },
      { id: 'file-b', fileName: 'notes.txt' },
    ];
    const onAdd = vi.fn();
    renderModal(onAdd);

    const report = screen.getByRole('checkbox', { name: 'report.pdf' }) as HTMLInputElement;
    expect(screen.getByRole('checkbox', { name: 'notes.txt' })).toBeTruthy();
    fireEvent.click(report);
    expect(report.checked).toBe(true);
    fireEvent.click(screen.getByTestId('generic-add-items-submit-btn'));
    expect(onAdd).toHaveBeenCalledWith(['file-a']);
  });
});
