// @vitest-environment jsdom
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { ExploreItem } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({ mutate: vi.fn() }));
vi.mock('@client/app/hooks/data/explore', () => ({ useToggleReaction: () => ({ mutate: h.mutate }) }));

import { ReactionBar, ReactionPills } from './ReactionBar';
import { topReactions } from './reactions';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const item = (overrides: Partial<ExploreItem> = {}): ExploreItem => ({
  publicId: 'a',
  url: '/p/u/owner/a',
  title: 'Page a',
  tags: [],
  kind: 'page',
  publishedAt: new Date().toISOString(),
  viewCount: 1,
  periodViews: 1,
  dailyViews: [],
  reactionCounts: { hot: 0, useful: 302, beautiful: 1, mindblown: 1500 },
  myReactions: ['useful'],
  isOwn: false,
  publisher: { type: 'user', id: 'u1', displayName: 'Ada', avatarUrl: null },
  ...overrides,
});

describe('ReactionBar', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows all four reactions in lens order with pressed state and exact counts in the label', () => {
    render(<ReactionBar item={item()} />, { wrapper: TestWrapper });
    const buttons = screen.getAllByRole('button');
    expect(buttons.map(button => button.getAttribute('aria-label'))).toEqual([
      'Useful, 302 reactions',
      'Beautiful, 1 reaction',
      'Mind-blowing, 1,500 reactions',
      'Hot, 0 reactions',
    ]);
    expect(buttons.map(button => button.getAttribute('aria-pressed'))).toEqual(['true', 'false', 'false', 'false']);
    expect(screen.getByTestId('reaction-bar-mindblown-btn').textContent).toContain('1.5k');
    expect(screen.getByTestId('reaction-bar-hot-btn').textContent).toContain('0');
  });

  it('gives a reaction the viewer has not given, and takes back one they have', () => {
    render(<ReactionBar item={item()} />, { wrapper: TestWrapper });
    fireEvent.click(screen.getByTestId('reaction-bar-hot-btn'));
    expect(h.mutate).toHaveBeenLastCalledWith({ publicId: 'a', type: 'hot', on: true });
    fireEvent.click(screen.getByTestId('reaction-bar-useful-btn'));
    expect(h.mutate).toHaveBeenLastCalledWith({ publicId: 'a', type: 'useful', on: false });
  });

  it('disables every reaction on the viewer own page, with the tooltip', async () => {
    render(<ReactionBar item={item({ isOwn: true })} />, { wrapper: TestWrapper });
    const hot = screen.getByTestId('reaction-bar-hot-btn');
    expect(screen.getAllByRole('button').every(button => (button as HTMLButtonElement).disabled)).toBe(true);
    fireEvent.mouseOver(hot.parentElement as HTMLElement);
    expect(await screen.findByText("You can't react to your own page")).toBeTruthy();
    fireEvent.click(hot);
    expect(h.mutate).not.toHaveBeenCalled();
  });

  it('shows the off and on tooltips', async () => {
    render(<ReactionBar item={item()} />, { wrapper: TestWrapper });
    fireEvent.mouseOver(screen.getByTestId('reaction-bar-useful-btn').parentElement as HTMLElement);
    expect(await screen.findByText('You found this useful')).toBeTruthy();
  });
});

describe('ReactionPills', () => {
  it('shows the top reactions, hiding zeros', () => {
    render(<ReactionPills item={item()} limit={2} />, { wrapper: TestWrapper });
    expect(screen.getByTestId('explore-reaction-pill-mindblown')).toBeTruthy();
    expect(screen.getByTestId('explore-reaction-pill-useful')).toBeTruthy();
    expect(screen.queryByTestId('explore-reaction-pill-beautiful')).toBeNull();
  });

  it('renders nothing when the page has no reactions', () => {
    const empty = item({ reactionCounts: { hot: 0, useful: 0, beautiful: 0, mindblown: 0 } });
    const { container } = render(<ReactionPills item={empty} limit={1} />, { wrapper: TestWrapper });
    expect(container.textContent).toBe('');
  });

  it('breaks ties in lens order', () => {
    expect(topReactions({ hot: 2, useful: 1, beautiful: 2, mindblown: 0 }, 2)).toEqual(['beautiful', 'hot']);
  });
});
