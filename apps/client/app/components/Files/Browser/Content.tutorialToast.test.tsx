import { useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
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

const sessionSave = vi.hoisted(() => vi.fn<(session: unknown) => Promise<unknown>>());
const setWorkBenchFiles = vi.hoisted(() => vi.fn());
const bulkDeleteMutate = vi.fn();
const confirmRun = vi.fn();
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
const mockWalk = vi.hoisted(() => ({ active: false }));
const mockSession = vi.hoisted(() => ({ current: null as { id: string; name: string } | null }));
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
    data: { data: [testFile], total: 1 },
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
  return { useUpdateSession: () => useMutation({ mutationFn: sessionSave }) };
});
vi.mock('@client/app/hooks/data/useModelInfo', () => ({ useModelInfo: () => ({ data: [] }) }));
vi.mock('@client/app/hooks/useConfirmation', () => ({ useConfirmation: () => confirmRun }));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: { id: 'u1' } }) }));
vi.mock('@client/app/contexts/LLMContext', () => ({
  useLLM: (selector: (s: { model: string }) => unknown) => selector({ model: 'gpt' }),
}));
vi.mock('@client/app/contexts/SessionsContext', () => ({
  useSessions: () => ({ currentSessionId: 's1', currentSession: mockSession.current }),
  useWorkBenchFiles: () => [],
  useWorkBenchStore: { getState: () => ({ setWorkBenchFiles }) },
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
function Host({ inline }: { inline: boolean }) {
  const [open, setOpen] = useState(true);
  const value: FileBrowserInstanceValue = {
    selectedIds: new Set(['f1']),
    setSelectedIds: vi.fn(),
    open,
    setOpen: inline ? vi.fn() : setOpen,
    fileToShare: null,
    setFileToShare: vi.fn(),
    config: {},
  };
  return (
    <FileBrowserInstanceProvider value={value}>{open ? <FileBrowserContent /> : null}</FileBrowserInstanceProvider>
  );
}

let saved: () => void;
let saveFailed: (error: Error) => void;

const addFile = ({ inline = false } = {}) => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CssVarsProvider theme={appTheme}>
        <Host inline={inline} />
      </CssVarsProvider>
    </QueryClientProvider>
  );
  fireEvent.click(screen.getByTestId('file-browser-add-files-btn'));
};

async function finishSessionUpdate() {
  await waitFor(() => expect(sessionSave).toHaveBeenCalledOnce());
  expect(sessionSave.mock.lastCall?.[0]).toEqual(expect.objectContaining({ id: 's1', knowledgeIds: ['f1'] }));
  await act(async () => saved());
}

describe('FileBrowserContent add toast', () => {
  beforeEach(() => {
    mockToast.success.mockReset();
    setWorkBenchFiles.mockClear();
    sessionSave.mockReset();
    sessionSave.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          saved = () => resolve({ id: 's1' });
          saveFailed = reject;
        })
    );
    mockWalk.active = false;
    mockSession.current = null;
    testFile.fileName = 'File 1';
    language = 'en';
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

    await finishSessionUpdate();
    expect(mockToast.success).toHaveBeenNthCalledWith(2, 'Adding file: File 1 to Research', undefined);
  });

  it('re-applies the attached files when an inline browser is still on screen at save time', async () => {
    mockSession.current = { id: 's1', name: 'Research' };
    addFile({ inline: true });
    expect(setWorkBenchFiles).toHaveBeenCalledOnce();

    await finishSessionUpdate();
    await waitFor(() => expect(setWorkBenchFiles).toHaveBeenCalledTimes(2));
    expect(setWorkBenchFiles).toHaveBeenLastCalledWith('s1', [testFile]);
    expect(mockToast.success).toHaveBeenNthCalledWith(2, 'Adding file: File 1 to Research', undefined);
  });

  it('raises no notebook toast when the save fails', async () => {
    mockSession.current = { id: 's1', name: 'Research' };
    addFile();
    await waitFor(() => expect(sessionSave).toHaveBeenCalledOnce());

    await act(async () => saveFailed(new Error('save failed')));
    expect(mockToast.success).toHaveBeenCalledExactlyOnceWith('Adding file: File 1', undefined);
  });
});
