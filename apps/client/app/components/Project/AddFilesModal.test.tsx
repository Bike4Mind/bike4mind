import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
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

function renderModal() {
  const queryClient = new QueryClient();
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <CssVarsProvider theme={theme}>{children}</CssVarsProvider>
    </QueryClientProvider>
  );
  const utils = render(<ProjectAddFilesModal projectId="" onAdd={vi.fn()} />, { wrapper: Wrapper });
  fireEvent.click(screen.getByText('projects.modals.files.button_label', { exact: false }));
  return utils;
}

describe('ProjectAddFilesModal empty state', () => {
  beforeEach(() => {
    filesState.files = [];
    createFabFileOnServerWithUpload.mockReset();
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

  it('keeps the plain message once a search term is entered', async () => {
    renderModal();
    fireEvent.change(screen.getByTestId('generic-add-items-search-input').querySelector('input')!, {
      target: { value: 'zzz' },
    });
    await waitFor(() => expect(screen.queryByTestId('add-files-modal-upload-btn')).toBeNull());
  });
});
