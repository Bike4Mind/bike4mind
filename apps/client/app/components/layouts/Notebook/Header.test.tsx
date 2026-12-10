import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { ISessionDocument } from '@bike4mind/common';

const hoisted = vi.hoisted(() => ({
  currentSession: null as Partial<ISessionDocument> | null,
  pathname: '/notebooks/s1',
}));

vi.mock('./index', () => ({
  useNotebookLayout: (selector: (s: unknown) => unknown) => selector({ openSideNav: false, setOpenSideNav: vi.fn() }),
}));
vi.mock('@client/app/contexts/SessionsContext', () => ({
  useSessions: () => ({ currentSession: hoisted.currentSession }),
}));
vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({ state: { location: { pathname: hoisted.pathname } } }),
  useLocation: () => ({ pathname: hoisted.pathname, search: {} }),
  useNavigate: () => vi.fn(),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
}));
vi.mock('@client/app/components/Session/SessionOwnerBadge', () => ({ default: () => null }));
vi.mock('@client/app/components/Session/ChatSettingsMenu', () => ({
  default: ({ compact }: { compact?: boolean }) => (
    <button type="button" data-testid="chat-settings-btn" data-compact={compact ? 'true' : 'false'} />
  ),
}));
vi.mock('@client/app/hooks/useMobileHeader', () => ({
  useMobileHeaderStore: (selector: (s: unknown) => unknown) => selector({ title: null, action: null }),
}));
vi.mock('@client/app/hooks/useVisibleGears', () => ({
  useGearsNavSignal: () => ({ startHere: false, claimableCount: 0 }),
  gearsMenuDot: () => null,
}));

import NotebookHeader from './Header';

const appTheme = extendTheme({ ...getThemeConfig() });
const Wrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

// The chat's title rarely fits beside the buttons, and its menu is on the chat's sidebar row.
describe('NotebookHeader (phone) on a chat', () => {
  beforeEach(() => {
    hoisted.currentSession = { id: 's1', name: 'Sunken Crown NPCs' };
    hoisted.pathname = '/notebooks/s1';
  });

  it('shows no chat title', () => {
    render(<NotebookHeader />, { wrapper: Wrapper });
    expect(screen.getByRole('banner')).not.toHaveTextContent('Sunken Crown NPCs');
  });

  // Under the bar, over the chat, and portalled out of it: nested in the layout its glass would not blur the chat.
  it('hangs the Temporary chat pill under the bar on a temporary chat', () => {
    hoisted.currentSession = { id: 's1', name: 'Sunken Crown NPCs', retentionMode: 'temporary' };
    render(<NotebookHeader />, { wrapper: Wrapper });
    const pill = screen.getByTestId('temporary-chat-pill');
    expect(pill).toHaveTextContent('Temporary chat');
    expect(screen.getByRole('banner')).not.toContainElement(pill);
    expect(getComputedStyle(pill.parentElement!).position).toBe('fixed');
  });

  it('shows no Temporary chat pill on a standard chat', () => {
    render(<NotebookHeader />, { wrapper: Wrapper });
    expect(screen.queryByTestId('temporary-chat-pill')).toBeNull();
  });

  it('holds the phone chat settings button', () => {
    render(<NotebookHeader />, { wrapper: Wrapper });
    expect(within(screen.getByRole('banner')).getByTestId('chat-settings-btn')).toHaveAttribute('data-compact', 'true');
  });
});

describe('NotebookHeader', () => {
  it('is the page banner landmark and holds the menu toggle', () => {
    hoisted.currentSession = null;
    render(<NotebookHeader />, { wrapper: Wrapper });
    const banner = screen.getByRole('banner');
    expect(within(banner).getByTestId('notebook-header-menu-btn')).toBeInTheDocument();
  });

  // SessionTop is hidden on phones, so on a new chat the Temporary chat button sits here, opposite the menu.
  it('holds the Temporary chat button on a new chat only', () => {
    hoisted.currentSession = null;
    hoisted.pathname = '/new';
    const { unmount } = render(<NotebookHeader />, { wrapper: Wrapper });
    expect(within(screen.getByRole('banner')).getByTestId('temporary-chat-toggle-btn')).toBeInTheDocument();
    unmount();

    hoisted.pathname = '/projects';
    render(<NotebookHeader />, { wrapper: Wrapper });
    expect(screen.queryByTestId('temporary-chat-toggle-btn')).not.toBeInTheDocument();
  });
});
