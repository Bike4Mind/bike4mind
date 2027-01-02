import React, { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { ISessionDocument } from '@bike4mind/common';

/** The open notebook's row carries a marker, so the First steps card rings it and not a favorite above it. */

const currentSession = vi.hoisted(() => ({ id: 'tour-notebook' as string | null }));

// --- contexts / data hooks ---------------------------------------------------
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: () => ({ currentUser: { id: 'user-1' }, isAdmin: false }),
}));
vi.mock('@client/app/contexts/SessionsContext', () => ({
  useSessions: () => ({ currentSessionId: currentSession.id }),
}));
const mutation = () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false });
vi.mock('@client/app/hooks/data/sessions', () => ({
  useAutoRenameSession: () => mutation(),
  useSessionHasOnlyLowSignalPrompts: () => false,
  useCloneSession: () => mutation(),
  useCopySessionAsMarkdown: () => mutation(),
  useDeleteSession: () => mutation(),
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
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
}));

// --- heavy child components (not under test) --------------------------------
vi.mock('@client/app/components/common/SessionMetadataModal', () => ({ default: () => null }));
vi.mock('@client/app/components/common/ShareModal', () => ({ default: () => null }));
vi.mock('@client/app/components/Session/RenameInput', () => ({ default: () => null }));
vi.mock('@client/app/components/ConfirmActionModal', () => ({ default: () => null }));
vi.mock('@client/app/components/ProfileModal/NotebookCurationModal', () => ({ default: () => null }));

const isFeatureEnabled = vi.fn();
vi.mock('@client/app/hooks/useAdminSettingsCache', () => ({
  useAdminSettingsCache: () => ({ isFeatureEnabled }),
}));

import SidenavItem from './SidenavItem';
import { FIRST_STEPS_STEPS } from '@bike4mind/server-utils/tutorials/modules/first-steps/steps';

const appTheme = extendTheme({ ...getThemeConfig() });
const queryClient = new QueryClient();
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>
    <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
  </QueryClientProvider>
);

const session = (id: string) => ({ id, name: id, userId: 'user-1', users: [] }) as unknown as ISessionDocument;

const rowFor = (id: string) => (
  <div key={id} data-testid="notebook-list-item">
    <SidenavItem session={session(id)} isEditMode={false} />
  </div>
);

describe('SidenavItem - current notebook marker', () => {
  beforeEach(() => {
    isFeatureEnabled.mockReturnValue(true);
    currentSession.id = 'tour-notebook';
  });

  it('marks only the open notebook, even with favorites listed above it', () => {
    const { container } = render(
      <TestWrapper>{['favorite-1', 'favorite-2', 'tour-notebook'].map(rowFor)}</TestWrapper>
    );
    const marked = container.querySelectorAll('[data-current-notebook="true"]');
    expect(marked).toHaveLength(1);
    expect(marked[0].closest('[data-testid="notebook-list-item"]')).toBe(
      container.querySelectorAll('[data-testid="notebook-list-item"]')[2]
    );
  });

  it('marks nothing when no notebook is open', () => {
    currentSession.id = null;
    const { container } = render(<TestWrapper>{['favorite-1', 'tour-notebook'].map(rowFor)}</TestWrapper>);
    expect(container.querySelector('[data-current-notebook]')).toBeNull();
  });

  it('is what the First steps notebook step resolves to', () => {
    const step = FIRST_STEPS_STEPS.find(s => s.id === 'first-steps-notebooks')!;
    const { container } = render(<TestWrapper>{['favorite-1', 'tour-notebook'].map(rowFor)}</TestWrapper>);
    const hit = container.querySelector(`${step.anchorScope} [data-testid="${step.anchor}"]`);
    expect(hit).not.toBeNull();
    expect(hit!.closest('[data-testid="notebook-list-item"]')).toBe(
      container.querySelectorAll('[data-testid="notebook-list-item"]')[1]
    );
  });
});
