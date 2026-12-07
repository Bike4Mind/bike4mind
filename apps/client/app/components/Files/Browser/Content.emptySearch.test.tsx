import { type ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { IFabFileDocument } from '@bike4mind/common';

/**
 * A search that matches nothing must not read as "you have no files": the empty state names the term
 * and offers Clear search, and the header says it is counting matches rather than all files.
 */

const testFiles = [
  { id: 'f1', fileName: 'cat.png', fileSize: 100, userId: 'u1', mimeType: 'image/png', type: 'file' },
] as unknown as IFabFileDocument[];

const searchParams: (string | undefined)[] = [];

vi.mock('./Item', () => ({ default: () => null }));

vi.mock('@client/app/hooks/data/fabFiles', () => ({
  usePaginatedSearchFabFiles: (params?: { search?: string }) => {
    searchParams.push(params?.search);
    const matches = params?.search ? [] : testFiles;
    return { data: { data: matches, total: matches.length }, isLoading: false, isPlaceholderData: false };
  },
  useSearchFabFiles: () => ({ data: { data: [], total: 0 }, isLoading: false }),
  useBulkDeleteFiles: () => ({ mutateAsync: vi.fn() }),
  useCreateFabFile: () => ({ mutate: vi.fn(), isPending: false }),
  useUpdateFabFile: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock('@client/app/hooks/data/tag', () => ({
  useGetFileTags: () => ({ data: [] }),
  useToggleTagToFiles: () => ({ mutateAsync: vi.fn() }),
  useCreateFileTag: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock('@client/app/hooks/data/sessions', () => ({ useUpdateSession: () => ({ mutate: vi.fn() }) }));
vi.mock('@client/app/hooks/data/useModelInfo', () => ({ useModelInfo: () => ({ data: [] }) }));
vi.mock('@client/app/hooks/useConfirmation', () => ({ useConfirmation: () => vi.fn() }));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: { id: 'u1' } }) }));
vi.mock('@client/app/contexts/LLMContext', () => ({
  useLLM: (selector: (s: { model: string }) => unknown) => selector({ model: 'gpt' }),
}));
vi.mock('@client/app/contexts/SessionsContext', () => ({
  useSessions: () => ({ currentSessionId: 's1', currentSession: null }),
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

// Heavy children not under test - Filter and List are deliberately NOT mocked.
// The browser opens on the Overview tab, which renders no paginated list; this stub is just a
// switch into List view (the real ViewActions pulls in chrome this test does not exercise).
vi.mock('./ViewActions', () => ({
  default: ({ value, onChange }: { value: { viewMode?: string }; onChange: (v: { viewMode: string }) => void }) => (
    <button
      data-testid="stub-view-mode-list"
      data-view-mode={value.viewMode}
      onClick={() => onChange({ ...value, viewMode: 'list' })}
    >
      list view
    </button>
  ),
}));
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

const renderContent = ({ switchToList = true } = {}) => {
  const value: FileBrowserInstanceValue = {
    selectedIds: new Set(),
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
  // Content renders the view switcher twice (mobile + desktop); either one drives the same state.
  if (switchToList) fireEvent.click(screen.getAllByTestId('stub-view-mode-list')[0]);
};

/**
 * Type a term and run out Filter's 500ms debounce on fake timers. The clock must pass it fully before
 * going back to real timers, or its pending timer is lost.
 */
const search = async (term: string) => {
  const input = screen.getByTestId('file-browser-search-input').querySelector('input');
  vi.useFakeTimers();
  try {
    fireEvent.change(input as HTMLInputElement, { target: { value: term } });
    await act(() => vi.advanceTimersByTimeAsync(500));
  } finally {
    vi.useRealTimers();
  }
  // The query gets the trimmed term; a spaces-only box sends no search at all.
  expect(searchParams).toContain(term.trim() || undefined);
};

describe('FileBrowserContent - no-match search empty state', () => {
  beforeEach(() => {
    searchParams.length = 0;
  });

  it('names the search term instead of claiming there are no files', async () => {
    renderContent();
    expect(screen.queryByTestId('file-browser-clear-search-btn')).not.toBeInTheDocument();

    await search('zzqq');

    expect(screen.getByTestId('file-browser-empty-state')).toHaveTextContent('No files match "zzqq"');
    expect(screen.getByText(/Matching Files - 0/)).toBeInTheDocument();
    expect(screen.queryByText(/You have no files/)).not.toBeInTheDocument();
  });

  it('searches for the trimmed term when the query has surrounding spaces', async () => {
    renderContent();

    await search(' zzqq ');

    expect(searchParams).not.toContain(' zzqq ');
    expect(screen.getByTestId('file-browser-empty-state')).toHaveTextContent('No files match "zzqq"');
  });

  it('treats a spaces-only query as no search: full list and the Total Files header', async () => {
    renderContent();

    await search('   ');

    expect(searchParams).not.toContain('   ');
    expect(screen.queryByTestId('file-browser-empty-state')).not.toBeInTheDocument();
    expect(screen.getByText(/Total Files - 1/)).toBeInTheDocument();
  });

  it('stays on Overview for a spaces-only query and switches to List for a real term', async () => {
    renderContent({ switchToList: false });
    const viewMode = () => screen.getAllByTestId('stub-view-mode-list')[0].getAttribute('data-view-mode');
    const initial = viewMode();
    expect(initial).not.toBe('list');

    await search('   ');
    expect(viewMode()).toBe(initial);

    await search('pdf');
    expect(viewMode()).toBe('list');
  });

  it('Clear search restores the list, the search box and the total', async () => {
    renderContent();
    await search('zzqq');

    fireEvent.click(screen.getByTestId('file-browser-clear-search-btn'));

    expect(screen.queryByTestId('file-browser-empty-state')).not.toBeInTheDocument();
    expect(screen.getByText(/Total Files - 1/)).toBeInTheDocument();
    const input = screen.getByTestId('file-browser-search-input').querySelector('input') as HTMLInputElement;
    expect(input.value).toBe('');
  });
});
