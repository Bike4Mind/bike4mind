// @vitest-environment jsdom
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';

const mocks = vi.hoisted(() => ({
  mutate: vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
}));
vi.mock('@client/app/hooks/useSpacesEnabled', () => ({ useSpacesEnabled: () => ({ enabled: true, ready: true }) }));
vi.mock('@client/app/hooks/useDocumentTitle', () => ({ useDocumentTitle: vi.fn() }));
vi.mock('@client/app/hooks/data/spaces', () => ({
  useSpaces: () => ({ data: [], isPending: false, isError: false, refetch: vi.fn() }),
  useCreateSpace: () => ({ mutate: mocks.mutate, isPending: false, isError: false, error: null }),
}));

import SpacesPage from './index';

const appTheme = extendTheme({ ...getThemeConfig() });
const renderPage = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <SpacesPage />
    </CssVarsProvider>
  );

const fillName = (value: string) =>
  fireEvent.change(screen.getByTestId('space-create-name-input'), { target: { value } });

describe('SpacesPage create space', () => {
  beforeEach(() => {
    mocks.mutate.mockReset();
  });

  it('ignores a second click while the first create is still in flight', () => {
    renderPage();
    fillName('Design');
    const button = screen.getByTestId('space-create-btn');

    fireEvent.click(button);
    fireEvent.click(button);

    expect(mocks.mutate).toHaveBeenCalledTimes(1);
  });

  it('allows another create once the previous one has settled', () => {
    renderPage();
    fillName('Design');
    const button = screen.getByTestId('space-create-btn');

    fireEvent.click(button);
    const { onSettled } = mocks.mutate.mock.calls[0][1] as { onSettled: () => void };
    onSettled();
    fireEvent.click(button);

    expect(mocks.mutate).toHaveBeenCalledTimes(2);
  });

  it('does not create a space without a name', () => {
    renderPage();

    fireEvent.click(screen.getByTestId('space-create-btn'));

    expect(mocks.mutate).not.toHaveBeenCalled();
  });
});
