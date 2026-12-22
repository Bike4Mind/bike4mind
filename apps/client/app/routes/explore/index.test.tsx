import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import ExploreRoutePage from './index';

const state = vi.hoisted(() => ({
  explore: { ready: true, enabled: false, available: false },
  markVisited: vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({
  getRouteApi: () => ({ useSearch: () => ({}), useNavigate: () => vi.fn() }),
}));
vi.mock('@client/app/hooks/useExploreEnabled', () => ({ useExploreEnabled: () => state.explore }));
vi.mock('@client/app/hooks/useDocumentTitle', () => ({ useDocumentTitle: vi.fn() }));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (selector: (s: { currentUser: { id: string } }) => unknown) => selector({ currentUser: { id: 'u1' } }),
}));
vi.mock('@client/app/stores/useExploreVisited', () => ({ useMarkExploreVisited: state.markVisited }));
vi.mock('@client/app/components/NotFound', () => ({ default: () => <div data-testid="notfound-page" /> }));
vi.mock('@client/app/components/explore/ExplorePage', () => ({
  ExplorePage: () => <div data-testid="explore-page" />,
}));

const theme = extendTheme({ ...getThemeConfig() });
const renderPage = () =>
  render(
    <CssVarsProvider theme={theme}>
      <ExploreRoutePage />
    </CssVarsProvider>
  );

describe('/explore route', () => {
  beforeEach(() => {
    state.markVisited.mockClear();
  });

  it('shows a spinner, not not-found, while settings load', () => {
    state.explore = { ready: false, enabled: false, available: false };
    renderPage();
    expect(screen.getByTestId('explore-route-loading')).toBeTruthy();
    expect(screen.queryByTestId('notfound-page')).toBeNull();
    expect(screen.queryByTestId('explore-page')).toBeNull();
  });

  it('shows not-found when Explore is not available to the user', () => {
    state.explore = { ready: true, enabled: false, available: false };
    renderPage();
    expect(screen.getByTestId('notfound-page')).toBeTruthy();
    expect(screen.queryByTestId('explore-page')).toBeNull();
    expect(state.markVisited).toHaveBeenLastCalledWith(undefined);
  });

  it('renders Explore and marks it visited when available', () => {
    state.explore = { ready: true, enabled: false, available: true };
    renderPage();
    expect(screen.getByTestId('explore-page')).toBeTruthy();
    expect(state.markVisited).toHaveBeenLastCalledWith('u1');
  });
});
