import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { getThemeConfig } from '@client/app/utils/themes';
import { useDataLakeWizardStore } from '@client/app/stores/useDataLakeWizardStore';
import OpenLakePageLink from './OpenLakePageLink';

const appTheme = extendTheme({ ...getThemeConfig() });

const renderLink = async (onParentClick = vi.fn()) => {
  const rootRoute = createRootRoute({ component: Outlet });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/',
    component: () => (
      <div data-testid="parent" onClick={onParentClick}>
        <OpenLakePageLink lakeId="lake 1" testId="open-link" />
      </div>
    ),
  });
  const lakeRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/lakes/$lakeId',
    component: () => <div data-testid="lake-route" />,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute, lakeRoute]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  await act(async () => {
    render(
      <CssVarsProvider theme={appTheme}>
        <RouterProvider router={router} />
      </CssVarsProvider>
    );
  });
  return { router, onParentClick };
};

describe('OpenLakePageLink', () => {
  afterEach(() => vi.restoreAllMocks());

  it('links to the lake page with the id encoded', async () => {
    await renderLink();
    expect(screen.getByTestId('open-link')).toHaveAttribute('href', '/lakes/lake%201');
  });

  it('closes the manager and navigates on click', async () => {
    const closeManager = vi.spyOn(useDataLakeWizardStore.getState(), 'closeManager');
    const { router } = await renderLink();

    await userEvent.setup({ delay: null }).click(screen.getByTestId('open-link'));

    expect(closeManager).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId('lake-route')).toBeInTheDocument();
    expect(decodeURIComponent(router.state.location.pathname)).toBe('/lakes/lake 1');
  });

  it('does not propagate the click to a parent handler', async () => {
    const { onParentClick } = await renderLink();

    await userEvent.setup({ delay: null }).click(screen.getByTestId('open-link'));

    expect(onParentClick).not.toHaveBeenCalled();
  });
});
