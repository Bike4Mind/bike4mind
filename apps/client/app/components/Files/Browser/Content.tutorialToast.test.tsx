import { useState } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createInstance } from 'i18next';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { IFabFileDocument } from '@bike4mind/common';
import enTranslations from '@client/app/locales/en.json';
import esTranslations from '@client/public/locales/es.json';

// The add toast's placement while a tour walks: a step right after adding a file says "Press Send", and the
// default bottom-right toast lands on Send. Also its text: names must show as typed, not with HTML entities.
// Content's data hooks and heavy children are mocked as in Content.embedded.test.tsx; the real bottom bar is
// kept so its Add button is clicked. The session save is a real mutation that settles after the modal has
// closed and unmounted Content, as it does in the app.

const testFile = {
  id: 'f1',
  fileName: 'File 1',
  fileSize: 100,
  userId: 'u1',
  mimeType: 'text/plain',
  type: 'file',
  createdAt: '2026-01-01T00:00:00Z',
} as unknown as IFabFileDocument;

const otherFile = { ...testFile, id: 'f2', fileName: 'File 2' };
const sessionSave = vi.hoisted(() => vi.fn<(session: unknown) => Promise<{ id: string; knowledgeIds: string[] }>>());
const setWorkBenchFiles = vi.hoisted(() => vi.fn());
const bulkDeleteMutate = vi.fn();
const confirmRun = vi.fn();
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
const mockWalk = vi.hoisted(() => ({ active: false }));
const mockSession = vi.hoisted(() => ({ current: null as { id: string; name: string } | null, id: 's1' }));
const workBenchBySession = new Map<string, IFabFileDocument[]>();
vi.mock('sonner', () => ({ toast: mockToast }));

// Real locale resources with i18next's default interpolation, which entity-escapes values.
const i18n = createInstance();
void i18n.init({
  lng: 'en',
  fallbackLng: 'en',
  resources: { en: { translation: enTranslations }, es: { translation: esTranslations } },
  initAsync: false,
});
let language = 'en';
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: i18n.getFixedT(language) }),
}));

vi.mock('../../tutorial/core/walkActive', () => ({ isCoreTutorialWalkActive: () => mockWalk.active }));

vi.mock('@client/app/hooks/data/fabFiles', () => ({
  usePaginatedSearchFabFiles: () => ({
    data: { data: [testFile, otherFile], total: 2 },
    isLoading: false,
    isPlaceholderData: false,
  }),
  useSearchFabFiles: () => ({ data: { data: [], total: 0 }, isLoading: false }),
  useBulkDeleteFiles: () => ({ mutateAsync: bulkDeleteMutate }),
  useCreateFabFile: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock('@client/app/hooks/data/tag', () => ({
  useGetFileTags: () => ({ data: [] }),
  useToggleTagToFiles: () => ({ mutateAsync: vi.fn() }),
  useCreateFileTag: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock('@client/app/hooks/data/sessions', async () => {
  const { useMutation } = await import('@tanstack/react-query');
  return { useUpdateSession: () => useMutation({ mutationFn: (session: unknown) => sessionSave(session) }) };
});
vi.mock('@client/app/hooks/data/useModelInfo', () => ({ useModelInfo: () => ({ data: [] }) }));
vi.mock('@client/app/hooks/useConfirmation', () => ({ useConfirmation: () => confirmRun }));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: { id: 'u1' } }) }));
vi.mock('@client/app/contexts/LLMContext', () => ({
  useLLM: (selector: (s: { model: string }) => unknown) => selector({ model: 'gpt' }),
}));
vi.mock('@client/app/contexts/SessionsContext', () => ({
  useSessions: () => ({
    currentSessionId: mockSession.id,
    currentSession: mockSession.current,
    setCurrentSession: vi.fn(),
  }),
  useWorkBenchFiles: (id: string) => workBenchBySession.get(id) ?? [],
  useWorkBenchStore: {
    getState: () => ({
      setWorkBenchFiles,
      getWorkBenchFiles: (id: string) => workBenchBySession.get(id) ?? [],
      isWorkBenchHydrated: () => true,
    }),
  },
}));
vi.mock('@client/app/contexts/WebsocketContext', () => ({
  useWebsocket: () => ({ subscribeToAction: () => () => {} }),
}));
vi.mock('@client/app/hooks/useAdminSettingsCache', () => ({
  useAdminSettingsCache: () => ({ isFeatureEnabled: () => false }),
}));
vi.mock('@client/app/hooks/useFeatureEnabled', () => ({
  useFeatureEnabled: () => ({ isFeatureEnabled: () => false }),
}));
vi.mock('@client/app/stores/useDataLakeWizardStore', () => ({
  useDataLakeWizardStore: (selector: (s: { openManager: () => void }) => unknown) => selector({ openManager: vi.fn() }),
}));
vi.mock('../../Knowledge/KnowledgeModal', () => {
  const state = { setOpen: vi.fn(), setSelectedFabFileId: vi.fn(), setViewOnly: vi.fn() };
  return { useKnowledgeModal: (selector: (s: typeof state) => unknown) => selector(state) };
});

// Heavy children not under test - stub to nothing.
vi.mock('./Filter', () => ({ default: () => null }));
vi.mock('./List', () => ({ default: () => null }));
vi.mock('./ViewActions', () => ({ default: () => null }));
vi.mock('./TagSidebar', () => ({ default: () => null }));
vi.mock('./TagView', () => ({ TagViewPanel: () => null }));
vi.mock('./HomeView', () => ({ HomeViewPanel: () => null }));
vi.mock('./MobileSearchFilter', () => ({ MobileSearchFilter: () => null }));
vi.mock('./UploadActionsSelect', () => ({ UploadActionsSelect: () => null }));
vi.mock('../../common/FileStorageBar', () => ({ default: () => null }));
vi.mock('../../common/StorageBreakdown', () => ({ default: () => null }));
vi.mock('../../common/ShareModal', () => ({ default: () => null }));
vi.mock('../../Knowledge/CreateKnowledgeFromUrl', () => ({ default: () => null }));
vi.mock('../../Tag/Form', () => ({ default: () => null }));
vi.mock('../../ResarchEngine/Modal', () => ({ default: () => null }));
vi.mock('@client/app/components/MobileTopBar', () => ({ MobileTopBar: () => null }));
vi.mock('@client/app/components/help', () => ({ FieldTooltip: () => null }));

import FileBrowserContent from './Content';
import { FileBrowserInstanceProvider, FileBrowserInstanceValue } from './instanceContext';

const appTheme = extendTheme({ ...getThemeConfig() });

// `inline` is a browser rendered in place, whose setOpen does nothing; otherwise closing unmounts Content.
function Host({ inline, selectedFileIds }: { inline: boolean; selectedFileIds: string[] }) {
  const [open, setOpen] = useState(true);
  const value: FileBrowserInstanceValue = {
    selectedIds: new Set(selectedFileIds),
    setSelectedIds: vi.fn(),
    open,
    setOpen: inline ? vi.fn() : setOpen,
    fileToShare: null,
    setFileToShare: vi.fn(),
    config: {},
  };
  return (
    <FileBrowserInstanceProvider value={value}>
      {open && <FileBrowserContent />}
      <button onClick={() => setOpen(false)}>Cancel</button>
      <button onClick={() => setOpen(true)}>Reopen</button>
    </FileBrowserInstanceProvider>
  );
}

let saved: (knowledgeIds?: string[]) => void;
let saveFailed: (error: Error) => void;

const renderBrowser = ({ inline = false, selectedFileIds = ['f1'] } = {}) => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CssVarsProvider theme={appTheme}>
        <Host inline={inline} selectedFileIds={selectedFileIds} />
      </CssVarsProvider>
    </QueryClientProvider>
  );
};

const clickAdd = () => fireEvent.click(screen.getByTestId('file-browser-add-files-btn'));

const addFile = (options?: Parameters<typeof renderBrowser>[0]) => {
  renderBrowser(options);
  clickAdd();
};

async function finishSessionUpdate(requestedIds = ['f1'], savedIds = requestedIds) {
  await waitFor(() =>
    expect(sessionSave).toHaveBeenCalledExactlyOnceWith({
      id: 's1',
      knowledgeIds: requestedIds,
      knowledgeIdsMode: 'add',
      propagateToProjects: true,
    })
  );
  await act(async () => saved(savedIds));
}

describe('FileBrowserContent add toast', () => {
  beforeEach(() => {
    mockToast.success.mockReset();
    mockToast.error.mockReset();
    workBenchBySession.clear();
    setWorkBenchFiles.mockReset();
    setWorkBenchFiles.mockImplementation(
      (id: string, files: IFabFileDocument[] | ((current: IFabFileDocument[]) => IFabFileDocument[])) => {
        workBenchBySession.set(id, typeof files === 'function' ? files(workBenchBySession.get(id) ?? []) : files);
      }
    );
    sessionSave.mockReset();
    sessionSave.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          saved = (knowledgeIds = ['f1']) => resolve({ id: 's1', knowledgeIds });
          saveFailed = reject;
        })
    );
    mockWalk.active = false;
    mockSession.current = null;
    mockSession.id = 's1';
    testFile.fileName = 'File 1';
    language = 'en';
  });

  // Writes of one file queue behind each other across tests, so a save left pending would block the next test.
  afterEach(async () => {
    if (sessionSave.mock.calls.length > 0) await act(async () => saved());
  });

  it('raises the add toast at the top during a tour, off the Send button the next step names', () => {
    mockWalk.active = true;
    addFile();
    expect(mockToast.success).toHaveBeenCalledWith(expect.any(String), { position: 'top-center' });
  });

  // The tour always runs in a saved notebook, so this is the add that actually happens at its attach step:
  // one toast from the session update, one unconditional. Both have to clear Send.
  it('raises both add toasts at the top when the notebook is saved, as it is during a tour', async () => {
    mockWalk.active = true;
    mockSession.current = { id: 's1', name: 'Tutorial' };
    addFile();
    expect(mockToast.success).toHaveBeenCalledTimes(1);
    await finishSessionUpdate();
    expect(mockToast.success).toHaveBeenCalledTimes(2);
    for (const [, options] of mockToast.success.mock.calls) expect(options).toEqual({ position: 'top-center' });
  });

  it("keeps the toaster's own placement outside a tour", () => {
    addFile();
    expect(mockToast.success).toHaveBeenCalledWith(expect.any(String), undefined);
  });

  it('shows file and notebook names as typed', async () => {
    testFile.fileName = 'Q&A notes.pdf';
    mockSession.current = { id: 's1', name: 'A/B' };
    addFile();
    expect(mockToast.success).toHaveBeenCalledExactlyOnceWith('Adding file: Q&A notes.pdf', undefined);

    await finishSessionUpdate();
    expect(mockToast.success).toHaveBeenNthCalledWith(2, 'Adding file: Q&A notes.pdf to A/B', undefined);
  });

  it('preserves plain file names and the empty notebook title fallback in a translated toast', async () => {
    language = 'es';
    testFile.fileName = 'Q&A notes.pdf';
    mockSession.current = { id: 's1', name: '   ' };
    addFile();
    expect(mockToast.success).toHaveBeenCalledExactlyOnceWith('Agregando archivo: Q&A notes.pdf', undefined);

    await finishSessionUpdate();
    expect(mockToast.success).toHaveBeenNthCalledWith(
      2,
      'Agregando archivo: Q&A notes.pdf a Untitled session',
      undefined
    );
  });

  it('names the notebook after the modal has closed, only once the save lands', async () => {
    mockSession.current = { id: 's1', name: 'Research' };
    addFile();
    expect(screen.queryByTestId('file-browser-add-files-btn')).not.toBeInTheDocument();
    expect(mockToast.success).toHaveBeenCalledExactlyOnceWith('Adding file: File 1', undefined);
    mockSession.id = 's2';
    mockSession.current = { id: 's2', name: 'Planning' };

    await finishSessionUpdate();
    expect(mockToast.success).toHaveBeenNthCalledWith(2, 'Adding file: File 1 to Research', undefined);
    expect(workBenchBySession.get('s2')).toBeUndefined();
  });

  it('keeps the attachment and skips a repeat add in the inline browser', async () => {
    mockSession.current = { id: 's1', name: 'Research' };
    addFile({ inline: true });

    await finishSessionUpdate();
    clickAdd();

    expect(workBenchBySession.get('s1')).toEqual([testFile]);
    expect(sessionSave).toHaveBeenCalledOnce();
    expect(mockToast.success).toHaveBeenCalledTimes(2);
    expect(mockToast.success).toHaveBeenNthCalledWith(2, 'Adding file: File 1 to Research', undefined);
  });

  it('names only saved files and clears refused ones from the workbench', async () => {
    mockSession.current = { id: 's1', name: 'Research' };
    mockWalk.active = true;
    addFile({ selectedFileIds: ['f1', 'f2'] });

    await finishSessionUpdate(['f1', 'f2'], ['f1']);

    expect(mockToast.success).toHaveBeenNthCalledWith(2, 'Adding file: File 1 to Research', { position: 'top-center' });
    expect(mockToast.error).toHaveBeenCalledExactlyOnceWith('Could not add File 2 to Research', {
      position: 'top-center',
    });
    expect(workBenchBySession.get('s1')).toEqual([testFile]);
  });

  it('reports a rejected save, leaves other notebooks alone, and allows retry', async () => {
    mockSession.current = { id: 's1', name: 'Research' };
    addFile();
    await waitFor(() => expect(sessionSave).toHaveBeenCalledOnce());
    workBenchBySession.set('s2', [otherFile]);
    mockSession.id = 's2';
    mockSession.current = { id: 's2', name: 'Planning' };

    await act(async () => saveFailed(new Error('save failed')));

    expect(mockToast.success).toHaveBeenCalledExactlyOnceWith('Adding file: File 1', undefined);
    expect(mockToast.error).toHaveBeenCalledExactlyOnceWith('Could not add File 1 to Research', undefined);
    expect(workBenchBySession.get('s1')).toEqual([]);
    expect(workBenchBySession.get('s2')).toEqual([otherFile]);

    mockSession.id = 's1';
    mockSession.current = { id: 's1', name: 'Research' };
    sessionSave.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Reopen' }));
    clickAdd();
    await finishSessionUpdate();
    expect(mockToast.success).toHaveBeenLastCalledWith('Adding file: File 1 to Research', undefined);
  });

  it('does not save or notify when the modal is cancelled before adding', () => {
    mockSession.current = { id: 's1', name: 'Research' };
    renderBrowser();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(screen.queryByTestId('file-browser-add-files-btn')).not.toBeInTheDocument();
    expect(sessionSave).not.toHaveBeenCalled();
    expect(mockToast.success).not.toHaveBeenCalled();
    expect(mockToast.error).not.toHaveBeenCalled();
  });
});
