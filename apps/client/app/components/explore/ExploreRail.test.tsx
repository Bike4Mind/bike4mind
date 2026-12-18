// @vitest-environment jsdom
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { ExploreRail as ExploreRailData } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import { ExploreRail } from './ExploreRail';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const creator = (id: string, pageCount: number): ExploreRailData['creators'][number] => ({
  publisher: { type: 'user', id, displayName: `Creator ${id}`, avatarUrl: null },
  pageCount,
  periodViews: 3100,
});

const renderRail = (rail: ExploreRailData | undefined, onTagClick = vi.fn()) =>
  render(<ExploreRail rail={rail} onTagClick={onTagClick} />, { wrapper: TestWrapper });

describe('ExploreRail', () => {
  it('draws nothing when both lists are empty', () => {
    renderRail({ creators: [], tags: [] });
    expect(screen.queryByTestId('explore-rail')).toBeNull();
  });

  it('hides the creators panel when it has no rows', () => {
    renderRail({ creators: [], tags: [{ tag: 'ai', growthPercent: 5 }] });
    expect(screen.queryByTestId('explore-rail-creators')).toBeNull();
    expect(screen.getByTestId('explore-rail-tags')).toBeTruthy();
  });

  it('hides the tags panel when it has no tags', () => {
    renderRail({ creators: [creator('a', 1)], tags: [] });
    expect(screen.queryByTestId('explore-rail-tags')).toBeNull();
    expect(screen.getByText('Rising creators')).toBeTruthy();
  });

  it('counts pages in the singular and plural, with the period gain', () => {
    renderRail({ creators: [creator('a', 1), creator('b', 4)], tags: [] });
    expect(screen.getByText('1 page')).toBeTruthy();
    expect(screen.getByText('4 pages')).toBeTruthy();
    expect(screen.getAllByText('+3.1k')).toHaveLength(2);
  });

  it('formats growth: signed when up, plain minus when down, none when unknown', () => {
    renderRail({
      creators: [],
      tags: [
        { tag: 'up', growthPercent: 38 },
        { tag: 'down', growthPercent: -12 },
        { tag: 'new', growthPercent: null },
      ],
    });
    const chips = screen.getAllByTestId('explore-rail-tag');
    expect(chips.map(chip => chip.textContent)).toEqual(['#up+38%', '#down-12%', '#new']);
    expect(screen.getAllByTestId('explore-rail-tag-growth')).toHaveLength(2);
  });

  it('reports the clicked tag', () => {
    const onTagClick = vi.fn();
    renderRail({ creators: [], tags: [{ tag: 'charts', growthPercent: 5 }] }, onTagClick);
    fireEvent.click(screen.getByTestId('explore-rail-tag-btn'));
    expect(onTagClick).toHaveBeenCalledWith('charts');
  });
});
