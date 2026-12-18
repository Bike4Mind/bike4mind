import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider } from '@mui/joy/styles';
import { ClientOutdatedBanner } from './ClientOutdatedBanner';
import { useClientOutdatedStore } from '../stores/useClientOutdatedStore';
import { useTemporaryChatPillAnchor } from '../stores/useTemporaryChatPillAnchor';

const layout = vi.hoisted(() => ({ openSideNav: false, isTablet: false }));

// The real store lives in the Notebook layout module, whose import chain is the whole app shell.
vi.mock('@client/app/components/layouts/Notebook', () => ({
  useNotebookLayout: (select: (state: { openSideNav: boolean }) => boolean) =>
    select({ openSideNav: layout.openSideNav }),
}));
vi.mock('@client/app/hooks/useIsMobile', () => ({ useIsTablet: () => layout.isTablet }));

const TestWrapper = ({ children }: { children: React.ReactNode }) => <CssVarsProvider>{children}</CssVarsProvider>;

const renderBanner = () => render(<ClientOutdatedBanner />, { wrapper: TestWrapper });

describe('ClientOutdatedBanner', () => {
  beforeEach(() => {
    useClientOutdatedStore.setState({ outdated: false });
    useTemporaryChatPillAnchor.setState({ anchor: null });
    layout.openSideNav = false;
    layout.isTablet = false;
  });

  it('renders nothing while the page load is current', () => {
    renderBanner();
    expect(screen.queryByTestId('client-outdated-banner')).toBeNull();
  });

  it('appears once the store reports the client is outdated', () => {
    renderBanner();

    act(() => useClientOutdatedStore.getState().markOutdated());

    expect(screen.getByTestId('client-outdated-banner')).toBeTruthy();
  });

  it('announces itself assertively, as the Joy Alert it replaced did', () => {
    renderBanner();

    act(() => useClientOutdatedStore.getState().markOutdated());

    expect(screen.getByRole('alert').getAttribute('data-testid')).toBe('client-outdated-banner');
  });

  it('reloads the page from the banner button', () => {
    const originalLocation = window.location;
    const reload = vi.fn();
    // jsdom's location.reload is non-configurable, so spyOn cannot wrap it.
    Object.defineProperty(window, 'location', { configurable: true, value: { ...originalLocation, reload } });

    try {
      renderBanner();
      act(() => useClientOutdatedStore.getState().markOutdated());

      fireEvent.click(screen.getByTestId('client-outdated-reload-btn'));

      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
    }
  });

  it('keeps its place at the top centre when no Temporary chat pill holds it', () => {
    useClientOutdatedStore.setState({ outdated: true });
    renderBanner();

    const style = getComputedStyle(screen.getByTestId('client-outdated-banner'));
    expect(style.top).toBe('12px');
    expect(style.left).toBe('50%');
  });

  // A started temporary chat centres its pill in the top bar (TemporaryChatPill reportAnchor).
  it('drops 8px below the Temporary chat pill, on its centre, instead of covering it', () => {
    useClientOutdatedStore.setState({ outdated: true });
    renderBanner();

    act(() => useTemporaryChatPillAnchor.setState({ anchor: { centerX: 640, bottom: 46 } }));
    let style = getComputedStyle(screen.getByTestId('client-outdated-banner'));
    expect(style.top).toBe('54px');
    expect(style.left).toBe('640px');

    act(() => useTemporaryChatPillAnchor.setState({ anchor: null }));
    style = getComputedStyle(screen.getByTestId('client-outdated-banner'));
    expect(style.top).toBe('12px');
  });

  // 375px phone: the side menu is a fixed overlay with a 56px header holding Inbox, What's New and close.
  describe('with the side menu', () => {
    // jsdom resolves the CSS max() to calc(Npx).
    const topOfBanner = () =>
      getComputedStyle(screen.getByTestId('client-outdated-banner')).top.replace(/^calc\((.+)\)$/, '$1');

    beforeEach(() => {
      useClientOutdatedStore.setState({ outdated: true });
    });

    it('drops below the 56px header while the phone overlay is open', () => {
      layout.openSideNav = true;
      layout.isTablet = true;
      renderBanner();

      expect(topOfBanner()).toBe('64px');
    });

    it('stays at the top when the phone overlay is closed', () => {
      layout.isTablet = true;
      renderBanner();

      expect(topOfBanner()).toBe('12px');
    });

    it('stays at the top on desktop, where the open menu is not an overlay', () => {
      layout.openSideNav = true;
      renderBanner();

      expect(topOfBanner()).toBe('12px');
    });

    it('still sits below the Temporary chat pill when no phone overlay is open', () => {
      useTemporaryChatPillAnchor.setState({ anchor: { centerX: 640, bottom: 46 } });
      renderBanner();

      expect(topOfBanner()).toBe('54px');
    });

    it('takes the lower of the pill anchor and the header when both apply', () => {
      layout.openSideNav = true;
      layout.isTablet = true;
      useTemporaryChatPillAnchor.setState({ anchor: { centerX: 187, bottom: 80 } });
      renderBanner();
      expect(topOfBanner()).toBe('88px');

      act(() => useTemporaryChatPillAnchor.setState({ anchor: { centerX: 187, bottom: 20 } }));
      expect(topOfBanner()).toBe('64px');
    });
  });
});
