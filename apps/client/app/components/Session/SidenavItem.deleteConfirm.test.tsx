import React, { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createInstance } from 'i18next';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { ISessionDocument } from '@bike4mind/common';
import enTranslations from '@client/app/locales/en.json';

/** The delete confirmation must show the notebook title as typed, not with HTML entities. */

// --- contexts / data hooks ---------------------------------------------------
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: () => ({ currentUser: { id: 'user-1' }, isAdmin: false }),
}));
vi.mock('@client/app/contexts/SessionsContext', () => ({
  useSessions: () => ({ currentSessionId: null }),
}));
const mutation = () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false });
const deleteAsync = vi.fn();
const hasOnlyLowSignalPrompts = vi.fn();
vi.mock('@client/app/hooks/data/sessions', () => ({
  useSessionHasOnlyLowSignalPrompts: (...args: unknown[]) => hasOnlyLowSignalPrompts(...args),
  useAutoRenameSession: () => mutation(),
  useCloneSession: () => mutation(),
  useCopySessionAsMarkdown: () => mutation(),
  useDeleteSession: () => ({ mutateAsync: deleteAsync, isPending: false }),
  useDownloadSession: () => mutation(),
  useMoveSession: () => mutation(),
  useExportSessionToExcel: () => mutation(),
  useExportSessionToWord: () => mutation(),
  useExportSessionToHtml: () => mutation(),
  useSendSessionToDataLake: () => mutation(),
  useSummarizeSession: () => mutation(),
  useToggleFavoriteSession: () => mutation(),
  useUpdateSessionTags: () => mutation(),
}));
vi.mock('@client/app/hooks/useWorkspaceTargets', () => ({
  useWorkspaceTargets: () => ({ current: undefined, copyTargets: [], moveTargets: [] }),
}));
vi.mock('@client/app/hooks/data/agentProactiveMessaging', () => ({
  useTriggerProactiveMessages: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock('@client/app/hooks/useUnreadProactiveMessages', () => ({
  useSessionUnreadCount: () => 0,
}));
vi.mock('@client/app/hooks/useJobStatus', () => ({
  useJobStatus: () => ({ isJobRunning: () => false, getRunningJobs: () => [] }),
}));
vi.mock('@client/app/components/Project/ProjectAddToModal', () => ({
  useProjectAddToModal: () => ({ openModal: vi.fn() }),
}));
// Real English strings with i18next's default interpolation, which entity-escapes values.
const i18n = createInstance();
void i18n.init({ lng: 'en', resources: { en: { translation: enTranslations } }, initAsync: false });
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: i18n.t.bind(i18n) }),
}));
const navigate = vi.fn();
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigate,
}));

// --- heavy child components (not under test) --------------------------------
vi.mock('@client/app/components/common/SessionMetadataModal', () => ({ default: () => null }));
vi.mock('@client/app/components/common/ShareModal', () => ({ default: () => null }));
vi.mock('@client/app/components/Session/RenameInput', () => ({ default: () => null }));
vi.mock('@client/app/components/ProfileModal/NotebookCurationModal', () => ({ default: () => null }));

const isFeatureEnabled = vi.fn();
vi.mock('@client/app/hooks/useAdminSettingsCache', () => ({
  useAdminSettingsCache: () => ({ isFeatureEnabled }),
}));

import { markDeleting, useDeletingSessions } from '@client/app/hooks/data/deletingSessions';
import SidenavItem from './SidenavItem';

const appTheme = extendTheme({ ...getThemeConfig() });
const queryClient = new QueryClient();
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>
    <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
  </QueryClientProvider>
);

const TITLE = 'A/B & "C" <D> it\'s';

describe('SidenavItem - delete notebook confirmation', () => {
  beforeEach(() => {
    isFeatureEnabled.mockReturnValue(true);
    hasOnlyLowSignalPrompts.mockReturnValue(false);
  });

  it('shows a title with special characters as typed, without HTML entities', async () => {
    const session = {
      id: 'session-1',
      name: TITLE,
      userId: 'user-1',
      users: [],
      firstCreated: new Date(Date.now() - 3_600_000),
      messageCount: 2,
    } as unknown as ISessionDocument;
    render(
      <TestWrapper>
        <SidenavItem session={session} />
      </TestWrapper>
    );

    fireEvent.click(screen.getByTestId('sidenav-item-menu-btn'));
    fireEvent.click(await screen.findByTestId('sidenav-item-menuitem-delete'));

    await waitFor(() => expect(screen.getByTestId('confirm-delete-modal')).toBeInTheDocument());
    const dialogText = screen.getByTestId('confirm-delete-modal').textContent ?? '';
    expect(dialogText).toContain(`delete "${TITLE}"?`);
    expect(dialogText).not.toContain('&#x2F;');
    expect(dialogText).not.toContain('&amp;');
    expect(dialogText).not.toContain('&quot;');
    expect(dialogText).not.toContain('&lt;');
    expect(dialogText).not.toContain('&#39;');
  });
});

describe('SidenavItem - leaving a deleted notebook', () => {
  it.each([
    ['session-2', '/notebooks/session-2'],
    [null, '/new'],
  ])('leaves before forgetting the notebook when the next one is %s', async (newLastNotebookId, to) => {
    navigate.mockClear();
    isFeatureEnabled.mockReturnValue(true);
    window.history.pushState({}, '', '/notebooks/session-1');
    queryClient.setQueryData(['sessions', 'session-1'], { id: 'session-1' });
    markDeleting(['session-1']);
    let arrive = () => {};
    navigate.mockReturnValueOnce(new Promise<void>(resolve => (arrive = resolve)));
    deleteAsync.mockResolvedValue({ deletedNotebookId: 'session-1', newLastNotebookId });
    const session = { id: 'session-1', name: 'Notes', userId: 'user-1', users: [] } as unknown as ISessionDocument;
    render(
      <TestWrapper>
        <SidenavItem session={session} />
      </TestWrapper>
    );

    fireEvent.click(screen.getByTestId('sidenav-item-menu-btn'));
    fireEvent.click(await screen.findByTestId('sidenav-item-menuitem-delete'));
    fireEvent.click(await screen.findByTestId('confirm-modal-confirm-btn'));

    await waitFor(() => expect(navigate).toHaveBeenCalledExactlyOnceWith({ to }));
    expect(queryClient.getQueryData(['sessions', 'session-1'])).toBeDefined();
    expect(useDeletingSessions.getState().ids.has('session-1')).toBe(true);

    arrive();
    await waitFor(() => expect(useDeletingSessions.getState().ids.has('session-1')).toBe(false));
    expect(queryClient.getQueryData(['sessions', 'session-1'])).toBeUndefined();
    window.history.pushState({}, '', '/');
  });
});
