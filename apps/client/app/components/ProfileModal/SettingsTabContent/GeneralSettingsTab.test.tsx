import React from 'react';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { useAccessToken } from '@client/app/hooks/useAccessToken';
import GeneralSettingsTab from './GeneralSettingsTab';

const mutation = { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false };
vi.mock('sonner', () => ({ toast: { info: vi.fn(), error: vi.fn(), success: vi.fn() } }));

// Separate handles so a test can tell which delete fired; a shared mock cannot.
const deleteSessionsMutation = { mutate: vi.fn(), isPending: false };
const deleteFilesMutation = { mutate: vi.fn(), isPending: false };
const deleteOptions: { sessions?: { onSuccess?: () => unknown }; files?: { onSuccess?: () => unknown } } = {};

vi.mock('@tanstack/react-router', () => ({ useSearch: () => ({}), useNavigate: () => vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
const userSettings: Record<string, unknown> = {};
vi.mock('@client/app/contexts/UserSettingsContext', () => ({
  useUserSettings: () => ({ settings: userSettings, updatePreferences: vi.fn() }),
}));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: vi.fn(), post: vi.fn() } }));
vi.mock('@client/app/hooks/data/settings', () => ({
  useSettingsFromServer: () => ({ isLoading: true }),
  useExperimentalFeatureSettings: () => ({ data: undefined }),
}));
vi.mock('@client/app/hooks/data/fabFiles', () => ({
  useDeleteAllFiles: (options: { onSuccess?: () => unknown }) => {
    deleteOptions.files = options;
    return deleteFilesMutation;
  },
  useGetFabFiles: () => ({ data: undefined }),
}));
vi.mock('@client/app/hooks/data/sessions', () => ({
  useDeleteAllSessions: (options: { onSuccess?: () => unknown }) => {
    deleteOptions.sessions = options;
    return deleteSessionsMutation;
  },
  useOwnSessionCount: () => ({ data: undefined }),
}));
vi.mock('@client/app/hooks/useDownload', () => ({ useDownload: () => mutation }));
vi.mock('@client/app/components/LanguageSelector', () => ({ default: () => null }));
vi.mock('@client/app/components/help', () => ({ ContextHelpButton: () => null }));
vi.mock('@/app/components/ProfileModal/UploadImportHistoryModal', () => ({ default: () => null }));
vi.mock('@/app/components/ProfileModal/NotebookExportModal', () => ({ default: () => null }));
vi.mock('@/app/components/ProfileModal/NotebookImportModal', () => ({ default: () => null }));
vi.mock('@/app/components/ProfileModal/NotebookCurationModal', () => ({ default: () => null }));
vi.mock('@/app/components/ProfileModal/ImportHistoryJobsList', () => ({ default: () => null }));
vi.mock('./VoicePreferenceSection', () => ({ default: () => null }));
vi.mock('./DocxTemplateSection', () => ({ default: () => null }));
vi.mock('./WorkspaceVisibilitySection', () => ({ default: () => null }));
vi.mock('./LakeDigestSection', () => ({ default: () => null }));
vi.mock('./EmailPreferencesSection', () => ({ default: () => null }));
vi.mock('./DownloadAccountDataRow', () => ({ default: () => <div data-testid="download-account-data-stub" /> }));
vi.mock('../ExperimentalFeatureToggle', () => ({ default: () => null }));

const appTheme = extendTheme({ ...getThemeConfig() });
const renderTab = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <GeneralSettingsTab />
    </CssVarsProvider>
  );

describe('GeneralSettingsTab danger zone', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders the danger zone with both delete-all buttons', () => {
    renderTab();
    expect(screen.getByTestId('settings-danger-zone')).toBeTruthy();
    expect(screen.getByTestId('settings-delete-all-notebooks-btn').textContent).toContain('Delete all notebooks');
    expect(screen.getByTestId('settings-delete-all-files-btn').textContent).toContain('Delete all knowledge files');
  });

  it('opens the notebooks confirm modal', () => {
    renderTab();
    expect(screen.queryByTestId('delete-all-notebooks-confirm')).toBeNull();
    fireEvent.click(screen.getByTestId('settings-delete-all-notebooks-btn'));
    expect(screen.getByTestId('delete-all-notebooks-confirm')).toBeTruthy();
    expect(screen.queryByTestId('delete-all-files-confirm')).toBeNull();
  });

  it('opens the knowledge files confirm modal', () => {
    renderTab();
    expect(screen.queryByTestId('delete-all-files-confirm')).toBeNull();
    fireEvent.click(screen.getByTestId('settings-delete-all-files-btn'));
    expect(screen.getByTestId('delete-all-files-confirm')).toBeTruthy();
    expect(screen.queryByTestId('delete-all-notebooks-confirm')).toBeNull();
  });

  it('confirming the notebooks delete runs only the sessions mutation', () => {
    renderTab();
    fireEvent.click(screen.getByTestId('settings-delete-all-notebooks-btn'));
    fireEvent.change(screen.getByTestId('delete-all-confirm-input'), { target: { value: 'DELETE' } });
    fireEvent.click(screen.getByTestId('confirm-modal-confirm-btn'));
    expect(deleteSessionsMutation.mutate).toHaveBeenCalledTimes(1);
    expect(deleteFilesMutation.mutate).not.toHaveBeenCalled();
  });

  it('confirming the knowledge files delete runs only the files mutation', () => {
    renderTab();
    fireEvent.click(screen.getByTestId('settings-delete-all-files-btn'));
    fireEvent.change(screen.getByTestId('delete-all-confirm-input'), { target: { value: 'DELETE' } });
    fireEvent.click(screen.getByTestId('confirm-modal-confirm-btn'));
    expect(deleteFilesMutation.mutate).toHaveBeenCalledTimes(1);
    expect(deleteSessionsMutation.mutate).not.toHaveBeenCalled();
  });

  it.each([['settings-delete-all-notebooks-btn'], ['settings-delete-all-files-btn']])(
    'reopening the %s dialog starts with an empty field and a disabled delete',
    openBtn => {
      renderTab();
      fireEvent.click(screen.getByTestId(openBtn));
      fireEvent.change(screen.getByTestId('delete-all-confirm-input'), { target: { value: 'DELETE' } });
      fireEvent.click(screen.getByTestId('confirm-modal-cancel-btn'));
      fireEvent.click(screen.getByTestId(openBtn));
      expect((screen.getByTestId('delete-all-confirm-input') as HTMLInputElement).value).toBe('');
      expect((screen.getByTestId('confirm-modal-confirm-btn') as HTMLButtonElement).disabled).toBe(true);
    }
  );

  it('a delete that succeeds after its dialog was closed does not reopen it', async () => {
    renderTab();
    fireEvent.click(screen.getByTestId('settings-delete-all-notebooks-btn'));
    fireEvent.click(screen.getByTestId('confirm-modal-cancel-btn'));
    fireEvent.click(screen.getByTestId('settings-delete-all-files-btn'));
    fireEvent.click(screen.getByTestId('confirm-modal-cancel-btn'));
    await act(async () => {
      await deleteOptions.sessions?.onSuccess?.();
      await deleteOptions.files?.onSuccess?.();
    });
    expect(screen.queryByTestId('delete-all-notebooks-confirm')).toBeNull();
    expect(screen.queryByTestId('delete-all-files-confirm')).toBeNull();
  });
});

describe('GeneralSettingsTab delete account', () => {
  afterEach(() => useAccessToken.setState({ impersonating: false }));

  it('shows the delete account button for the account owner', () => {
    renderTab();
    expect(screen.getByTestId('settings-delete-account-btn')).toBeTruthy();
    expect(screen.getByTestId('download-account-data-stub')).toBeTruthy();
    expect(screen.getByTestId('settings-danger-zone').textContent).toContain('first use Download your data above');
  });

  it('hides the delete account button while impersonating', () => {
    useAccessToken.setState({ impersonating: true });
    renderTab();
    expect(screen.queryByTestId('settings-delete-account-btn')).toBeNull();
    expect(screen.queryByTestId('download-account-data-stub')).toBeNull();
    expect(screen.getByTestId('settings-delete-all-notebooks-btn')).toBeTruthy();
    expect(screen.getByTestId('settings-danger-zone').textContent).not.toContain('Download your data');
  });
});

describe('GeneralSettingsTab switch names', () => {
  it('names the splash cards and auto-collapse switches after their titles', () => {
    renderTab();
    expect(screen.getByRole('switch', { name: 'Splash Screen Cards' })).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Auto-collapse Long Content' })).toBeTruthy();
  });

  it('names the max visible lines and scrollbar width inputs after their titles', () => {
    userSettings.autoCollapseContent = true;
    try {
      renderTab();
      expect(screen.getByRole('spinbutton', { name: 'Max Visible Lines' })).toBeTruthy();
      expect(screen.getByRole('spinbutton', { name: 'Scrollbar Width' })).toBeTruthy();
    } finally {
      delete userSettings.autoCollapseContent;
    }
  });

  // jsdom does no layout, so this pins the styles that keep the number clear of the "lines" suffix.
  it.each([25, 100])('gives the max visible lines input room for %i', value => {
    userSettings.autoCollapseContent = true;
    userSettings.maxVisibleLines = value;
    try {
      renderTab();
      const input = screen.getByRole('spinbutton', { name: 'Max Visible Lines' }) as HTMLInputElement;
      expect(input.value).toBe(String(value));
      expect(getComputedStyle(input).minWidth).toBe('5ch');
      expect(getComputedStyle(input.parentElement!).width).toBe('auto');
      const text = screen.getByTestId('settings-max-visible-lines-text');
      expect(getComputedStyle(text).flexBasis).toBe('12rem');
      expect(getComputedStyle(text.parentElement!).flexWrap).toBe('wrap');
    } finally {
      delete userSettings.autoCollapseContent;
      delete userSettings.maxVisibleLines;
    }
  });

  it('gives the scrollbar width text a 12rem basis so the box can wrap below it', () => {
    renderTab();
    const text = screen.getByTestId('settings-scrollbar-width-text');
    expect(getComputedStyle(text).flexBasis).toBe('12rem');
    expect(getComputedStyle(text.parentElement!).flexWrap).toBe('wrap');
  });
});
