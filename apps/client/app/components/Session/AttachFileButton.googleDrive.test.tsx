import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { fabFileKeys } from '@client/app/hooks/data/fabFileKeys';
import { getThemeConfig } from '@client/app/utils/themes';

const hoisted = vi.hoisted(() => ({ openPicker: vi.fn() }));

vi.mock('axios', async importOriginal => {
  const actual = await importOriginal<typeof import('axios')>();
  const get = vi.fn().mockResolvedValue({ data: new Blob(['x'], { type: 'application/pdf' }) });
  return { ...actual, default: { ...actual.default, get } };
});
vi.mock('@client/app/contexts/ApiContext', () => ({
  api: { get: vi.fn().mockResolvedValue({ data: { accessToken: 'token' } }) },
}));
vi.mock('@client/app/hooks/data/settings', () => ({ useConfig: () => ({ data: { googleClientId: 'client-id' } }) }));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ googleDrive: {} }) }));
vi.mock('@client/app/hooks/data/googleDrive', () => ({ useConnectGoogleDrive: () => vi.fn() }));
vi.mock('@client/app/hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('@client/app/utils/filesAPICalls', () => ({
  createFabFileOnServerWithUpload: vi.fn().mockResolvedValue({ id: 'f1', fileName: 'report.pdf' }),
}));
vi.mock('react-google-drive-picker', () => ({ default: () => [hoisted.openPicker] }));
vi.mock('@client/app/hooks/data/analytics', () => ({ useLogEvent: () => vi.fn() }));
vi.mock('@client/app/hooks/data/sessions', () => ({
  useCreateNewSession: () => vi.fn(),
  useUpdateSession: () => vi.fn(),
}));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }));
vi.mock('@client/app/contexts/SessionsContext', () => ({
  useSessions: () => ({ workBenchAgents: [], currentSessionId: undefined }),
  useWorkBenchActions: () => ({ setWorkBenchFiles: vi.fn() }),
}));
vi.mock('@client/app/hooks/useSessionLayout', () => ({ setSessionLayout: vi.fn() }));
vi.mock('@client/app/hooks/data/agents', () => ({ useGetSessionAgents: () => ({ data: [] }) }));
vi.mock('@client/app/components/Session/AISettings/useActiveTools', () => ({
  useActiveTools: () => ({ activeToolsCount: 0, toolMode: 'smart' }),
}));
vi.mock('@client/app/contexts/LLMContext', () => ({ useLLM: () => [[]] }));
vi.mock('@client/app/components/Session/AdvancedAISettings', () => ({
  useAdvancedAISettings: () => vi.fn(),
}));
vi.mock('@client/app/hooks/useFeatureEnabled', () => ({
  useFeatureEnabled: () => ({ isFeatureEnabled: () => false }),
}));
vi.mock('@client/app/contexts/UserSettingsContext', () => ({
  useUserSettings: () => ({ settings: {} }),
}));
vi.mock('@client/app/components/commands/RollCommand', () => ({ handleRollCommand: vi.fn() }));
vi.mock('@client/app/components/common/CountBadge', () => ({ default: () => null }));
vi.mock('@client/app/utils/googleDrivePickerStyles', () => ({ ensureGoogleDrivePickerStyles: vi.fn() }));

import AttachFileButton from './AttachFileButton';

const theme = extendTheme({ ...getThemeConfig() });

describe('AttachFileButton Google Drive upload', () => {
  it('refreshes file lists without inserting the download into unrelated filters', async () => {
    const listKey = fabFileKeys.searchPaginated({ page: 1 });
    const queryClient = new QueryClient();
    const imagesKey = fabFileKeys.ownList({
      search: '',
      filters: { type: 'image' },
      sort: 'desc',
      sortField: 'createdAt',
    });
    const imageList = { pages: [{ data: [], total: 0 }], pageParams: [{ page: 1 }] };
    queryClient.setQueryData(listKey, { data: [], total: 0 });
    queryClient.setQueryData(imagesKey, imageList);
    const onAddFromGoogleDrive = vi.fn();
    render(
      <QueryClientProvider client={queryClient}>
        <CssVarsProvider theme={theme}>
          <AttachFileButton
            onUploadFromComputer={vi.fn()}
            onAddFromGoogleDrive={onAddFromGoogleDrive}
            onAddFromFileBrowser={vi.fn()}
            attachScopeMode="auto"
            onAttachScopeModeChange={vi.fn()}
          />
        </CssVarsProvider>
      </QueryClientProvider>
    );

    fireEvent.click(screen.getByTestId('attach-files-btn'));
    fireEvent.click(screen.getByText('Upload from Google Drive'));
    await waitFor(() => expect(hoisted.openPicker).toHaveBeenCalled());
    await act(async () => {
      await hoisted.openPicker.mock.calls[0]![0].callbackFunction({
        action: 'picked',
        docs: [{ id: 'd1', name: 'report.pdf', mimeType: 'application/pdf' }],
      });
    });

    expect(onAddFromGoogleDrive).toHaveBeenCalledWith(expect.objectContaining({ id: 'f1' }));
    expect(queryClient.getQueryState(listKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(imagesKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryData(imagesKey)).toEqual(imageList);
  });
});
