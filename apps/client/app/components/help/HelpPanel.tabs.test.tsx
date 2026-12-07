import { beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

// Hook results must be stable references: HelpPanel's effects depend on them and re-render on change.
const { panelState, helpIndexResult, analytics, adminSettings } = vi.hoisted(() => ({
  panelState: {
    open: true,
    currentSlug: 'index',
    currentAnchor: undefined,
    panelWidth: 480,
    setPanelWidth: vi.fn(),
    chatHeight: 400,
    setChatHeight: vi.fn(),
    close: vi.fn(),
    navigateTo: vi.fn(),
    goBack: vi.fn(),
    goForward: vi.fn(),
    history: ['index'],
    historyIndex: 0,
    setOpen: vi.fn(),
    requestedTab: undefined as 'help' | 'shortcuts' | undefined,
    clearRequestedTab: vi.fn(),
  },
  helpIndexResult: { data: { entries: [], categories: [] }, isLoading: false },
  analytics: { trackArticleView: vi.fn(), trackSearch: vi.fn() },
  adminSettings: { isFeatureEnabled: () => false },
}));

vi.mock('@client/app/hooks/data/tutorials', () => ({ useTutorialsEnabled: () => false }));
vi.mock('@client/app/hooks/useHelpPanel', () => ({
  useHelpPanel: Object.assign(() => panelState, { getState: () => panelState }),
}));
vi.mock('@client/app/hooks/useHelpIndex', () => ({
  useHelpIndex: () => helpIndexResult,
  searchEntries: () => [],
  getEntryBySlug: () => undefined,
}));
vi.mock('@client/app/hooks/useAdminSettingsCache', () => ({
  useAdminSettingsCache: () => adminSettings,
}));
vi.mock('@client/app/hooks/useHelpChat', () => ({ useHelpChat: () => false }));
vi.mock('@client/app/hooks/useHelpAnalytics', () => ({
  useHelpAnalytics: () => analytics,
  useMyRecentlyViewed: () => ({ data: undefined }),
}));
vi.mock('@client/app/hooks/useArticleFeedbackState', () => ({
  useArticleFeedbackState: () => ({ rating: null, handleRating: vi.fn() }),
}));
vi.mock('./HelpContent', () => ({ default: () => null }));
vi.mock('./HelpChat', () => ({ default: () => null }));

import HelpPanel from './HelpPanel';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

describe('HelpPanel opening tab', () => {
  beforeEach(() => {
    panelState.requestedTab = undefined;
    panelState.clearRequestedTab.mockClear();
  });

  it('opens on Shortcuts for a plain open at the home article', () => {
    render(<HelpPanel />, { wrapper: TestWrapper });

    expect(screen.getByRole('tab', { name: 'Shortcuts' })).toHaveAttribute('aria-selected', 'true');
    expect(panelState.clearRequestedTab).not.toHaveBeenCalled();
  });

  it('opens on Help Center when that tab was requested, and consumes the request', () => {
    panelState.requestedTab = 'help';

    render(<HelpPanel />, { wrapper: TestWrapper });

    expect(screen.getByRole('tab', { name: 'Help Center' })).toHaveAttribute('aria-selected', 'true');
    expect(panelState.clearRequestedTab).toHaveBeenCalledTimes(1);
  });
});
