import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const navigate = vi.hoisted(() => vi.fn());
const exploreFlag = vi.hoisted(() => ({ enabled: true, available: true }));
vi.mock('@client/app/hooks/useExploreEnabled', () => ({
  useExploreEnabled: () => ({ ready: true, enabled: exploreFlag.enabled, available: exploreFlag.available }),
}));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, fallback?: string) => fallback ?? _key }),
}));
vi.mock('@client/app/hooks/useHelpPanel', () => ({ openHelpPanel: vi.fn() }));

import CommandPalette from './CommandPalette';
import { useCommandPalette } from '@client/app/hooks/useCommandPalette';

const appTheme = extendTheme({ ...getThemeConfig() });

beforeEach(() => {
  navigate.mockReset();
  useCommandPalette.setState({ open: true });
});

describe('CommandPalette', () => {
  it('finds Explore and opens it', () => {
    render(
      <CssVarsProvider theme={appTheme}>
        <CommandPalette />
      </CssVarsProvider>
    );
    fireEvent.change(screen.getByPlaceholderText('Search commands\u2026'), { target: { value: 'explore' } });

    const options = screen.getAllByRole('option');
    expect(options[0]).toHaveTextContent('Explore');
    fireEvent.click(options[0]);
    expect(navigate).toHaveBeenCalledWith({ to: '/explore' });
  });

  it('has no Explore entry while Explore is switched off', () => {
    Object.assign(exploreFlag, { enabled: false, available: false });
    try {
      render(
        <CssVarsProvider theme={appTheme}>
          <CommandPalette />
        </CssVarsProvider>
      );
      fireEvent.change(screen.getByPlaceholderText('Search commands\u2026'), { target: { value: 'explore' } });
      expect(screen.queryAllByRole('option').some(option => option.textContent?.includes('Explore'))).toBe(false);
    } finally {
      Object.assign(exploreFlag, { enabled: true, available: true });
    }
  });

  it('also finds Explore by what it is for', () => {
    render(
      <CssVarsProvider theme={appTheme}>
        <CommandPalette />
      </CssVarsProvider>
    );
    fireEvent.change(screen.getByPlaceholderText('Search commands\u2026'), { target: { value: 'gallery' } });
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual([
      expect.stringContaining('Explore'),
    ]);
  });
});
