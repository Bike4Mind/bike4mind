import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

// Hook results must be stable references: HelpPanel's effects depend on them and re-render on change.
const { panelState, helpIndexResult, analytics, adminSettings, entry } = vi.hoisted(() => ({
  panelState: {
    open: true,
    // Not 'index': the table of contents only renders for an article page.
    currentSlug: 'features/notebooks',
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
  },
  helpIndexResult: { data: { entries: [], categories: [] }, isLoading: false },
  analytics: { trackArticleView: vi.fn(), trackSearch: vi.fn() },
  adminSettings: { isFeatureEnabled: () => false },
  entry: {
    slug: 'features/notebooks',
    title: 'Notebooks',
    category: 'features',
    headings: [{ id: 'one', text: 'One', level: 2 }],
  },
}));

vi.mock('@client/app/hooks/data/tutorials', () => ({
  useTutorialsEnabled: () => false,
  useCoreTutorialsOff: () => false,
}));
vi.mock('@client/app/hooks/useHelpPanel', () => ({
  useHelpPanel: Object.assign(() => panelState, { getState: () => panelState }),
}));
vi.mock('@client/app/hooks/useHelpIndex', () => ({
  useHelpIndex: () => helpIndexResult,
  searchEntries: () => [],
  getEntryBySlug: () => entry,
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
vi.mock('./HelpTOC', () => ({ default: () => <div data-testid="help-toc-stub" /> }));

import HelpPanel from './HelpPanel';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

/** The panel's limits and layout breakpoint are design px, so they grow with the Text size. */
describe('HelpPanel resize limits', () => {
  afterEach(() => {
    document.documentElement.style.fontSize = '';
    panelState.setPanelWidth.mockClear();
    panelState.panelWidth = 480;
  });

  // Drags the separator to leave `width` on-screen px between it and the right edge.
  const dragTo = (width: number) => {
    fireEvent.mouseDown(screen.getByRole('separator'));
    fireEvent.mouseMove(window, { clientX: window.innerWidth - width });
    fireEvent.mouseUp(window);
  };

  it.each([
    ['', 400],
    ['24px', 600],
  ])('accepts a drag at its own minimum for the text size (root %s)', (rootFontSize, width) => {
    document.documentElement.style.fontSize = rootFontSize;
    render(<HelpPanel />, { wrapper: TestWrapper });

    dragTo(width);

    expect(panelState.setPanelWidth).toHaveBeenCalledWith(width);
  });

  it('refuses a drag below the minimum once the text size has grown', () => {
    document.documentElement.style.fontSize = '24px';
    render(<HelpPanel />, { wrapper: TestWrapper });

    // 400 clears the 320 minimum at 100%, but not the 480 it becomes at 150%.
    dragTo(400);

    expect(panelState.setPanelWidth).not.toHaveBeenCalled();
  });

  it.each([
    ['', true],
    ['24px', false],
  ])('shows the table of contents beside the article only when it fits (root %s)', (rootFontSize, shown) => {
    document.documentElement.style.fontSize = rootFontSize;
    // 600 clears the 500 breakpoint at 100%, but not the 750 it becomes at 150%.
    panelState.panelWidth = 600;
    render(<HelpPanel />, { wrapper: TestWrapper });

    expect(screen.queryByTestId('help-toc-stub') !== null).toBe(shown);
  });
});
