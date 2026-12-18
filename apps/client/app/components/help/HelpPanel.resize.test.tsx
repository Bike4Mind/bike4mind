import { afterEach, describe, it, expect, vi } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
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
  const initialInnerWidth = window.innerWidth;

  afterEach(() => {
    window.innerWidth = initialInnerWidth;
    document.documentElement.style.fontSize = '';
    panelState.setPanelWidth.mockClear();
    panelState.panelWidth = 480;
  });

  // Drags the separator to leave `width` on-screen px between it and the right edge.
  const dragTo = (width: number) => {
    fireEvent.mouseDown(screen.getByRole('separator', { name: /resize help panel/i }));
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

  describe('in a window narrower than the scaled maximum', () => {
    // At 150% the maximum is 1800, wider than a 1440 window, and the drawer's CSS stops at 100vw.
    const renderCapped = () => {
      document.documentElement.style.fontSize = '24px';
      window.innerWidth = 1440;
      panelState.panelWidth = 1800;
      render(<HelpPanel />, { wrapper: TestWrapper });
      return screen.getByRole('separator', { name: /resize help panel/i });
    };

    it('reports the window as the bound and the shown width as its value', () => {
      const separator = renderCapped();

      expect(separator).toHaveAttribute('aria-valuemax', '1440');
      expect(separator).toHaveAttribute('aria-valuenow', '1440');
    });

    it('narrows the panel on the first shrink key press', () => {
      const separator = renderCapped();

      fireEvent.keyDown(separator, { key: 'ArrowRight' });

      expect(panelState.setPanelWidth).toHaveBeenCalledWith(1430);
    });

    it('does not grow past the window', () => {
      const separator = renderCapped();

      fireEvent.keyDown(separator, { key: 'ArrowLeft' });

      expect(panelState.setPanelWidth).toHaveBeenCalledWith(1440);
    });

    it('follows the window when it is resized', () => {
      const separator = renderCapped();

      act(() => {
        window.innerWidth = 1000;
        window.dispatchEvent(new Event('resize'));
      });

      expect(separator).toHaveAttribute('aria-valuemax', '1000');
    });
  });
});
