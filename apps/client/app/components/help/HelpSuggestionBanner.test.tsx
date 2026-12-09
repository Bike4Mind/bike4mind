import { StrictMode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import HelpSuggestionBanner, { useDismissedHelpSuggestions } from './HelpSuggestionBanner';
import OrgFormSaveBar from '../organizations/OrgFormSaveBar';
import { useTutorialPicker } from '@client/app/components/tutorial/core/tutorialPickerStore';
import { NAV_DRAWER_Z_INDEX } from '@client/app/utils/navDrawerZIndex';

// Control the current route path per-test.
let mockPathname = '/projects';
vi.mock('@tanstack/react-router', () => ({
  useLocation: () => ({ pathname: mockPathname }),
  useBlocker: () => ({ status: 'idle' }),
}));

const openHelpPanelMock = vi.fn();
vi.mock('@client/app/hooks/useHelpPanel', () => ({
  openHelpPanel: (...args: unknown[]) => openHelpPanelMock(...args),
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

describe('HelpSuggestionBanner', () => {
  beforeEach(() => {
    mockPathname = '/projects';
    openHelpPanelMock.mockClear();
    useDismissedHelpSuggestions.setState({ dismissedPaths: [] });
    localStorage.clear();
    useTutorialPicker.setState({ walkOnScreen: false, launching: false, walkResuming: false });
  });

  it('stands down while a core tour shows or launches, and returns when it ends', () => {
    render(<HelpSuggestionBanner />, { wrapper: TestWrapper });
    expect(screen.getByTestId('help-suggestion-banner')).toBeInTheDocument();
    act(() => useTutorialPicker.getState().setHostState({ walkOnScreen: true }));
    expect(screen.queryByTestId('help-suggestion-banner')).toBeNull();
    act(() => useTutorialPicker.getState().setHostState({ walkOnScreen: false }));
    act(() => useTutorialPicker.getState().setLaunching(true));
    expect(screen.queryByTestId('help-suggestion-banner')).toBeNull();
    act(() => useTutorialPicker.getState().setLaunching(false));
    expect(screen.getByTestId('help-suggestion-banner')).toBeInTheDocument();
    expect(useDismissedHelpSuggestions.getState().dismissedPaths).toEqual([]);
  });

  it('stays hidden while a walk from before a reload is still being picked up', () => {
    act(() => useTutorialPicker.getState().setHostState({ walkResuming: true }));
    render(<HelpSuggestionBanner />, { wrapper: TestWrapper });
    expect(screen.queryByTestId('help-suggestion-banner')).toBeNull();
    act(() => useTutorialPicker.getState().setHostState({ walkResuming: false }));
    expect(screen.getByTestId('help-suggestion-banner')).toBeInTheDocument();
  });

  it('temporarily hides help for a dirty, blocked or pending save bar without dismissing the route', () => {
    const view = (count: number, pending = false) => (
      <StrictMode>
        <OrgFormSaveBar
          count={count}
          pending={pending}
          blockedReason="Validation failed"
          onSave={vi.fn()}
          onDiscard={vi.fn()}
        />
        <HelpSuggestionBanner />
      </StrictMode>
    );
    const { rerender } = render(view(0), { wrapper: TestWrapper });
    expect(screen.getByTestId('help-suggestion-banner')).toBeInTheDocument();
    rerender(view(1));
    expect(screen.getByTestId('admin-save-bar')).toBeInTheDocument();
    expect(screen.queryByTestId('help-suggestion-banner')).toBeNull();
    rerender(view(2, true));
    expect(screen.queryByTestId('help-suggestion-banner')).toBeNull();
    expect(useDismissedHelpSuggestions.getState().dismissedPaths).toEqual([]);
    rerender(view(0));
    expect(screen.getByTestId('help-suggestion-banner')).toBeInTheDocument();
  });

  it('releases only each mounted save bar token and cleans up during StrictMode unmounts', () => {
    const view = (first: boolean, second: boolean) => (
      <StrictMode>
        {first && <OrgFormSaveBar key="first" count={1} onSave={vi.fn()} onDiscard={vi.fn()} />}
        {second && <OrgFormSaveBar key="second" count={1} onSave={vi.fn()} onDiscard={vi.fn()} />}
        <HelpSuggestionBanner />
      </StrictMode>
    );
    const { rerender, unmount } = render(view(true, true), { wrapper: TestWrapper });
    expect(screen.queryByTestId('help-suggestion-banner')).toBeNull();
    rerender(view(false, true));
    expect(screen.queryByTestId('help-suggestion-banner')).toBeNull();
    unmount();
    render(<HelpSuggestionBanner />, { wrapper: TestWrapper });
    expect(screen.getByTestId('help-suggestion-banner')).toBeInTheDocument();
    expect(useDismissedHelpSuggestions.getState().dismissedPaths).toEqual([]);
  });

  it('renders a suggestion for a mapped route', () => {
    render(<HelpSuggestionBanner />, { wrapper: TestWrapper });
    expect(screen.getByTestId('help-suggestion-banner')).toBeInTheDocument();
    expect(screen.getByTestId('help-suggestion-link')).toHaveTextContent('Learn about Projects');
  });

  it('renders nothing for an unmapped route', () => {
    mockPathname = '/settings';
    render(<HelpSuggestionBanner />, { wrapper: TestWrapper });
    expect(screen.queryByTestId('help-suggestion-banner')).not.toBeInTheDocument();
  });

  it('opens the help panel to the mapped article when clicked', () => {
    render(<HelpSuggestionBanner />, { wrapper: TestWrapper });
    fireEvent.click(screen.getByTestId('help-suggestion-link'));
    expect(openHelpPanelMock).toHaveBeenCalledWith('features/projects');
  });

  it('hides after dismissal and records the dismissed path', () => {
    render(<HelpSuggestionBanner />, { wrapper: TestWrapper });
    fireEvent.click(screen.getByTestId('help-suggestion-dismiss-btn'));
    expect(screen.queryByTestId('help-suggestion-banner')).not.toBeInTheDocument();
    expect(useDismissedHelpSuggestions.getState().dismissedPaths).toContain('/projects');
  });

  it('stacks below the phone nav drawer and above page content', () => {
    const drawerZIndex = NAV_DRAWER_Z_INDEX;
    const resolve = (value: string) => {
      const withFallback = value.replace(/var\(--[\w-]+,\s*(\d+)\)/g, '$1');
      const [, base, offset] = /^calc\((\d+) - (\d+)\)$/.exec(withFallback) ?? [null, withFallback, '0'];
      return Number(base) - Number(offset);
    };
    render(
      <>
        <div data-testid="nav-drawer" style={{ position: 'fixed', zIndex: drawerZIndex }} />
        <HelpSuggestionBanner />
      </>,
      { wrapper: TestWrapper }
    );
    const drawer = resolve(screen.getByTestId('nav-drawer').style.zIndex);
    const banner = resolve(getComputedStyle(screen.getByTestId('help-suggestion-banner')).zIndex);
    expect(drawer).toBe(1200);
    expect(banner).toBeLessThan(drawer);
    // The sidenav edge trigger sits at 500; the banner must still clear it.
    expect(banner).toBeGreaterThan(500);
  });
});
