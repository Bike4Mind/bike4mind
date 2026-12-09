import { beforeEach, describe, it, expect, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

// Hook results must be stable references: HelpPanel's effects depend on them and re-render on change.
// The help panel store is the real one, so clearing a requested tab re-runs HelpPanel's effects.
const { helpIndexResult, analytics, adminSettings } = vi.hoisted(() => ({
  helpIndexResult: { data: { entries: [], categories: [] }, isLoading: false },
  analytics: { trackArticleView: vi.fn(), trackSearch: vi.fn() },
  adminSettings: { isFeatureEnabled: () => false },
}));

vi.mock('@client/app/hooks/data/tutorials', () => ({
  useTutorialsEnabled: () => false,
  useCoreTutorialsOff: () => false,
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

import { openHelpCenter, openHelpPanel, useHelpPanel } from '@client/app/hooks/useHelpPanel';
import HelpPanel from './HelpPanel';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const selectedTab = () => screen.getAllByRole('tab').find(tab => tab.getAttribute('aria-selected') === 'true');

describe('HelpPanel opening tab', () => {
  beforeEach(() => {
    // The panel mirrors its article into ?help=, which the next mount would read as a deep link.
    window.history.replaceState({}, '', '/');
    useHelpPanel.setState({
      open: false,
      requestedTab: undefined,
      currentSlug: 'index',
      currentAnchor: undefined,
      history: [{ slug: 'index' }],
      historyIndex: 0,
    });
  });

  it('opens on Shortcuts for a plain open at the home article', () => {
    render(<HelpPanel />, { wrapper: TestWrapper });
    act(() => openHelpPanel());

    expect(selectedTab()).toHaveTextContent('Shortcuts');
  });

  it('opens on Help Center from openHelpCenter, and consumes the request', () => {
    render(<HelpPanel />, { wrapper: TestWrapper });
    act(() => openHelpCenter());

    expect(selectedTab()).toHaveTextContent('Help Center');
    expect(useHelpPanel.getState().requestedTab).toBeUndefined();
  });

  it('stays on Help Center when requested while the panel shows the shortcuts article', () => {
    render(<HelpPanel />, { wrapper: TestWrapper });
    act(() => openHelpPanel('features/keyboard-shortcuts'));
    expect(selectedTab()).toHaveTextContent('Shortcuts');

    act(() => openHelpCenter());

    expect(selectedTab()).toHaveTextContent('Help Center');
  });

  it('still switches to Shortcuts when the open panel navigates to the shortcuts article', () => {
    render(<HelpPanel />, { wrapper: TestWrapper });
    act(() => openHelpCenter());
    expect(selectedTab()).toHaveTextContent('Help Center');

    act(() => useHelpPanel.getState().navigateTo('features/keyboard-shortcuts'));

    expect(selectedTab()).toHaveTextContent('Shortcuts');
  });
});
