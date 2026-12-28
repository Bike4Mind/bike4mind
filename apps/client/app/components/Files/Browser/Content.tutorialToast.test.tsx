import { type ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createInstance } from 'i18next';
import { render, screen, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { IFabFileDocument } from '@bike4mind/common';
import enTranslations from '@client/app/locales/en.json';
import esTranslations from '@client/public/locales/es.json';

// The add toast's placement while a tour walks: a step right after adding a file says "Press Send", and the
// default bottom-right toast lands on Send. Also its text: names must show as typed, not with HTML entities.
// Content's data hooks and heavy children are mocked as in Content.embedded.test.tsx; the real bottom bar is
// kept so its Add button is clicked.

const testFile = {
  id: 'f1',
  fileName: 'File 1',
  fileSize: 100,
  userId: 'u1',
  mimeType: 'text/plain',
  type: 'file',
  createdAt: '2026-01-01T00:00:00Z',
} as unknown as IFabFileDocument;

const updateSessionMutate = vi.fn<(session: unknown, options: { onSuccess: () => void }) => void>();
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
vi.mock('@client/app/hooks/data/sessions', () => ({ useUpdateSession: () => ({ mutate: updateSessionMutate }) }));
vi.mock('@client/app/hooks/data/useModelInfo', () => ({ useModelInfo: () => ({ data: [] }) }));
vi.mock('@client/app/hooks/useConfirmation', () => ({ useConfirmation: () => confirmRun }));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: { id: 'u1' } }) }));
vi.mock('@client/app/contexts/LLMContext', () => ({
  useLLM: (selector: (s: { model: string }) => unknown) => selector({ model: 'gpt' }),
}));
vi.mock('@client/app/contexts/SessionsContext', () => ({
  useSessions: () => ({ currentSessionId: 's1', currentSession: mockSession.current }),
  useWorkBenchFiles: () => [],
  useWorkBenchStore: { getState: () => ({ setWorkBenchFiles: vi.fn() }) },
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

const addFile = () => {
  const value: FileBrowserInstanceValue = {
    selectedIds: new Set(['f1']),
    setSelectedIds: vi.fn(),
    open: true,
    setOpen: vi.fn(),
    fileToShare: null,
    setFileToShare: vi.fn(),
    config: {},
  };
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={new QueryClient()}>
      <CssVarsProvider theme={appTheme}>
        <FileBrowserInstanceProvider value={value}>{children}</FileBrowserInstanceProvider>
      </CssVarsProvider>
    </QueryClientProvider>
  );
  render(<FileBrowserContent />, { wrapper });
  fireEvent.click(screen.getByTestId('file-browser-add-files-btn'));
};

function finishSessionUpdate() {
  expect(updateSessionMutate).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: 's1', knowledgeIds: ['f1'] }),
    expect.objectContaining({ onSuccess: expect.any(Function) })
  );
  updateSessionMutate.mock.lastCall?.[1].onSuccess();
}

describe('FileBrowserContent add toast', () => {
  beforeEach(() => {
    mockToast.success.mockReset();
    updateSessionMutate.mockClear();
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
  it('raises both add toasts at the top when the notebook is saved, as it is during a tour', () => {
    mockWalk.active = true;
    mockSession.current = { id: 's1', name: 'Tutorial' };
    addFile();
    expect(mockToast.success).toHaveBeenCalledTimes(1);
    finishSessionUpdate();
    expect(mockToast.success).toHaveBeenCalledTimes(2);
    for (const [, options] of mockToast.success.mock.calls) expect(options).toEqual({ position: 'top-center' });
  });

  it("keeps the toaster's own placement outside a tour", () => {
    addFile();
    expect(mockToast.success).toHaveBeenCalledWith(expect.any(String), undefined);
  });

  it('shows file and notebook names as typed', () => {
    testFile.fileName = 'Q&A notes.pdf';
    mockSession.current = { id: 's1', name: 'A/B' };
    addFile();
    expect(mockToast.success).toHaveBeenCalledExactlyOnceWith('Adding file: Q&A notes.pdf', undefined);

    finishSessionUpdate();
    expect(mockToast.success).toHaveBeenNthCalledWith(2, 'Adding file: Q&A notes.pdf to A/B', undefined);
  });

  it('preserves plain file names and the empty notebook title fallback in a translated toast', () => {
    language = 'es';
    testFile.fileName = 'Q&A notes.pdf';
    mockSession.current = { id: 's1', name: '   ' };
    addFile();
    expect(mockToast.success).toHaveBeenCalledExactlyOnceWith('Agregando archivo: Q&A notes.pdf', undefined);

    finishSessionUpdate();
    expect(mockToast.success).toHaveBeenNthCalledWith(
      2,
      'Agregando archivo: Q&A notes.pdf a Untitled session',
      undefined
    );
  });
});
