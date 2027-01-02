import React, { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { ISessionDocument } from '@bike4mind/common';

/**
 * Gating coverage for the sidenav session menu's "Send to Data Lake" item: it
 * must be hidden when EnableDataLakes is off, in BOTH menu variants (the
 * default sidenav row menu and the location="header" dropdown), matching the
 * other gated entry points (SessionExportMenu, MessageContent).
 */

// --- contexts / data hooks ---------------------------------------------------
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: () => ({ currentUser: { id: 'user-1' }, isAdmin: false }),
}));
vi.mock('@client/app/contexts/SessionsContext', () => ({
  useSessions: () => ({ currentSessionId: null }),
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

// --- the flag under test -----------------------------------------------------
const isFeatureEnabled = vi.fn();
vi.mock('@client/app/hooks/useAdminSettingsCache', () => ({
  useAdminSettingsCache: () => ({ isFeatureEnabled }),
}));

import SidenavItem from './SidenavItem';

const appTheme = extendTheme({ ...getThemeConfig() });
const queryClient = new QueryClient();
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>
    <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
  </QueryClientProvider>
);

// currentUser.id === session.userId, so canUpdate/canShare resolve as owner.
const session = {
  id: 'session-1',
  name: 'Test Session',
  userId: 'user-1',
  users: [],
} as unknown as ISessionDocument;

function renderAndOpenMenu(location?: 'header', target: ISessionDocument = session) {
  render(
    <TestWrapper>
      <SidenavItem session={target} location={location} />
    </TestWrapper>
  );
  fireEvent.click(screen.getByTestId('sidenav-item-menu-btn'));
}

describe.each([
  ['default sidenav menu', undefined],
  ['header dropdown menu', 'header'],
] as const)('SidenavItem %s - EnableDataLakes gating', (_label, location) => {
  beforeEach(() => {
    isFeatureEnabled.mockReset();
    isFeatureEnabled.mockReturnValue(true);
  });

  it('shows the Send to Data Lake item when the feature is on', () => {
    renderAndOpenMenu(location);

    expect(screen.getByTestId('sidenav-item-menuitem-send-datalake')).toBeInTheDocument();
  });

  it('hides the Send to Data Lake item when the feature is off', () => {
    isFeatureEnabled.mockImplementation((key: string) => key !== 'EnableDataLakes');

    renderAndOpenMenu(location);

    expect(screen.queryByTestId('sidenav-item-menuitem-send-datalake')).not.toBeInTheDocument();
  });

  it('keeps the neighboring export actions available when the feature is off', () => {
    isFeatureEnabled.mockImplementation((key: string) => key !== 'EnableDataLakes');

    renderAndOpenMenu(location);
    fireEvent.click(screen.getByTestId('sidenav-item-menuitem-export-trigger'));

    expect(screen.getByTestId('sidenav-item-menuitem-export-excel')).toBeInTheDocument();
    expect(screen.getByTestId('sidenav-item-menuitem-export-word')).toBeInTheDocument();
  });

  // Parity: the menu is identical for every notebook (favorites included). There
  // is no longer a slimmed-down variant - the former `disableExportOps` flag,
  // which the Favorites list set to hide Download/Copy/Export/Send, was removed
  // so all rows expose the full export action set.
  // The file formats sit in the Export submenu; Copy as Markdown and Send to Data Lake stay top-level.
  it('shows the full export action set (txt, copy-markdown, excel, word, html)', () => {
    renderAndOpenMenu(location);

    expect(screen.getByText('Copy as Markdown')).toBeInTheDocument();
    expect(screen.queryByTestId('sidenav-item-menuitem-export-excel')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('sidenav-item-menuitem-export-trigger'));

    expect(screen.getByTestId('sidenav-item-menuitem-download')).toBeInTheDocument();
    expect(screen.getByTestId('sidenav-item-menuitem-export-excel')).toBeInTheDocument();
    expect(screen.getByTestId('sidenav-item-menuitem-export-word')).toBeInTheDocument();
    expect(screen.getByTestId('sidenav-item-menuitem-export-html')).toBeInTheDocument();
    expect(screen.getByTestId('sidenav-item-menuitem-send-datalake')).toBeInTheDocument();
  });

  it('keeps the rename and AI actions in their own submenus', () => {
    renderAndOpenMenu(location);

    expect(screen.queryByTestId('sidenav-item-menuitem-autorename')).not.toBeInTheDocument();
    expect(screen.queryByTestId('sidenav-item-menuitem-summarize')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('sidenav-item-menuitem-rename-trigger'));
    expect(screen.getByTestId('sidenav-item-menuitem-rename')).toBeInTheDocument();
    expect(screen.getByTestId('sidenav-item-menuitem-autorename')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('sidenav-item-menuitem-ai-tools-trigger'));
    expect(screen.getByTestId('sidenav-item-menuitem-summarize')).toBeInTheDocument();
    expect(screen.getByTestId('sidenav-item-menuitem-tags')).toBeInTheDocument();
    expect(screen.getByTestId('sidenav-item-menuitem-curate')).toBeInTheDocument();
  });
});

describe.each([
  ['default sidenav row', undefined],
  ['header row', 'header'],
] as const)('SidenavItem %s - read-only', (_label, location) => {
  beforeEach(() => {
    isFeatureEnabled.mockReset();
    isFeatureEnabled.mockReturnValue(true);
  });

  it('renders the actions menu when not read-only', () => {
    render(
      <TestWrapper>
        <SidenavItem session={session} location={location} />
      </TestWrapper>
    );

    const menuButton = screen.getByTestId('sidenav-item-menu-btn');
    expect(menuButton).toBeInTheDocument();
    // The list row's menu button is icon-only (the header row's carries the title as text).
    if (location !== 'header') expect(menuButton).toHaveAttribute('aria-label', 'Chat options');
  });

  it('renders no menu and opens the session on click when read-only', () => {
    const onClick = vi.fn();
    render(
      <TestWrapper>
        <SidenavItem session={session} location={location} onClick={onClick} readOnly />
      </TestWrapper>
    );

    expect(screen.queryByTestId('sidenav-item-menu-btn')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('sidenav-item-session-btn'));
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

describe('SidenavItem selected frame', () => {
  // jsdom never paints ::before, so read the emitted CSS: a rule giving the row's ::before content is the bar.
  const barRules = (row: Element) =>
    [...document.styleSheets]
      .flatMap(sheet => [...sheet.cssRules])
      .map(rule => rule.cssText)
      .filter(text => [...row.classList].some(c => text.includes(`.${c}::before`)) && text.includes('content'));

  it('draws the selected bar on a sidebar row', () => {
    const { container } = render(
      <TestWrapper>
        <SidenavItem session={session} selected />
      </TestWrapper>
    );
    expect(barRules(container.firstElementChild!)).not.toHaveLength(0);
  });

  it('draws no selected bar on the header row', () => {
    const { container } = render(
      <TestWrapper>
        <SidenavItem session={session} location="header" selected />
      </TestWrapper>
    );
    expect(barRules(container.firstElementChild!)).toHaveLength(0);
  });
});

describe.each([
  ['default sidenav menu', undefined],
  ['header dropdown menu', 'header'],
] as const)('SidenavItem %s - temporary chat', (_label, location) => {
  beforeEach(() => {
    isFeatureEnabled.mockReset();
    isFeatureEnabled.mockReturnValue(true);
  });

  it('hides every way to carry a temporary chat out of itself', () => {
    renderAndOpenMenu(location, { ...session, retentionMode: 'temporary' } as ISessionDocument);

    expect(screen.queryByTestId('sidenav-item-menuitem-export-trigger')).not.toBeInTheDocument();
    expect(screen.queryByTestId('sidenav-item-menuitem-send-datalake')).not.toBeInTheDocument();
    expect(screen.queryByTestId('sidenav-item-menuitem-clone')).not.toBeInTheDocument();
    expect(document.querySelector('.sidenav-item-menuitem-addproject')).toBeNull();
    expect(document.querySelector('.sidenav-item-menuitem-share')).toBeNull();
  });

  it('keeps them for a standard chat', () => {
    renderAndOpenMenu(location);

    expect(screen.getByTestId('sidenav-item-menuitem-export-trigger')).toBeInTheDocument();
    expect(document.querySelector('.sidenav-item-menuitem-addproject')).not.toBeNull();
    expect(document.querySelector('.sidenav-item-menuitem-share')).not.toBeNull();
  });
});

describe.each([
  ['default sidenav menu', undefined],
  ['header dropdown menu', 'header'],
] as const)('SidenavItem %s - viewer without update permission', (_label, location) => {
  beforeEach(() => {
    isFeatureEnabled.mockReset();
    isFeatureEnabled.mockReturnValue(true);
  });

  const owned = { ...session, userId: 'someone-else' } as ISessionDocument;

  it('hides clone, favorite and add to project, and keeps the exports', () => {
    renderAndOpenMenu(location, owned);

    expect(screen.queryByTestId('sidenav-item-menuitem-clone')).not.toBeInTheDocument();
    expect(screen.queryByTestId('sidenav-item-menuitem-addproject')).not.toBeInTheDocument();
    expect(screen.queryByText(/favorite/i)).not.toBeInTheDocument();
    expect(screen.getByTestId('sidenav-item-menuitem-export-trigger')).toBeInTheDocument();
    expect(screen.getByText('Copy as Markdown')).toBeInTheDocument();
  });

  it('offers delete to the owner only, even when a share grants it', () => {
    renderAndOpenMenu(location, {
      ...owned,
      users: [{ userId: 'user-1', permissions: ['read', 'delete'] }],
    } as ISessionDocument);

    expect(screen.getByTestId('sidenav-item-menuitem-export-trigger')).toBeInTheDocument();
    expect(screen.queryByTestId('sidenav-item-menuitem-delete')).not.toBeInTheDocument();
  });

  it('keeps delete for the owner', () => {
    renderAndOpenMenu(location);

    expect(screen.getByTestId('sidenav-item-menuitem-delete')).toBeInTheDocument();
  });

  it('keeps favorite for a viewer the notebook itself is shared with', () => {
    renderAndOpenMenu(location, { ...owned, users: [{ userId: 'user-1', permissions: ['read'] }] } as ISessionDocument);

    expect(document.querySelector('.sidenav-item-menuitem-favorite')).not.toBeNull();
    expect(document.querySelector('.sidenav-item-menuitem-tags')).toBeNull();
  });

  it('keeps clone for a viewer the notebook itself is shared with', () => {
    renderAndOpenMenu(location, { ...owned, users: [{ userId: 'user-1', permissions: ['read'] }] } as ISessionDocument);

    expect(screen.getByTestId('sidenav-item-menuitem-clone')).toBeInTheDocument();
  });
});
