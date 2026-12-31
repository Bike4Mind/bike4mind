// @vitest-environment jsdom
import React, { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { ExploreItem } from '@bike4mind/common';
import { EXPLORE_CLIENT_EVENT_METADATA, ExploreEvents, isExploreClientEvent } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import type { ExploreSearch } from './exploreSearch';

const h = vi.hoisted(() => ({
  useExplorePages: vi.fn(),
  logEvent: vi.fn(),
  countEvent: vi.fn(),
  countVisit: vi.fn(),
}));
vi.mock('@client/app/hooks/useWorkingOrganization', () => ({ useWorkingOrganization: () => ({ organizations: [] }) }));
vi.mock('@client/app/hooks/data/exploreSuggestions', () => ({
  useExploreSuggestions: () => [],
  useDismissSuggestion: () => vi.fn(),
}));
vi.mock('@client/app/utils/explorePublicBeacon', () => ({
  countExplorePublicEvent: h.countEvent,
  countExplorePublicVisit: h.countVisit,
}));
vi.mock('@client/app/hooks/data/analytics', () => ({ useLogEvent: () => ({ mutate: h.logEvent }) }));
vi.mock('@client/app/hooks/data/explore', () => ({
  useAddablePagesCount: () => 0,
  EXPLORE_SHELF_SIZE: 4,
  EXPLORE_STAGE_SIZE: 4,
  useExplorePages: h.useExplorePages,
  useExploreStage: h.useExplorePages,
  useExplorePopular: h.useExplorePages,
  useToggleReaction: () => ({ mutate: vi.fn() }),
  isExploreClosedError: () => false,
  useShowMyPagesToEveryone: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock('@client/app/hooks/data/settings', () => ({
  usePublicConfig: () => ({ data: { allowOpenRegistration: true }, isPending: false }),
}));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a>,
  useNavigate: () => vi.fn(),
  useRouterState: () => '/explore',
  createLink: (component: unknown) => component,
}));

import { ExplorePage } from './ExplorePage';
import { ExploreSignUpButton, ExploreVisitorProvider } from './exploreVisitor';
import { NEW_VISIT_AFTER_MS } from './useExploreTracking';

const theme = extendTheme({ ...getThemeConfig() });

const item = (publicId: string, isOwn = false): ExploreItem => ({
  publicId,
  url: `/p/${publicId}`,
  title: publicId,
  tags: [],
  kind: 'page',
  publishedAt: new Date().toISOString(),
  viewCount: 1,
  periodViews: 1,
  dailyViews: [],
  reactionCounts: { hot: 0, useful: 0, beautiful: 0, mindblown: 0 },
  myReactions: [],
  isOwn,
  publisher: { type: 'user', id: 'u1', displayName: 'Ada', avatarUrl: null },
});

function mockResults(items: ExploreItem[] | null, isPlaceholderData = false) {
  h.useExplorePages.mockReturnValue({
    data: items ? { pages: [{ items, nextSkip: null }] } : undefined,
    isPlaceholderData,
    fetchNextPage: vi.fn(),
    refetch: vi.fn(),
  });
}

const page = (search: ExploreSearch) => (
  <StrictMode>
    <CssVarsProvider theme={theme}>
      <ExplorePage search={search} onSearchChange={vi.fn()} />
    </CssVarsProvider>
  </StrictMode>
);

const logged = (type: ExploreEvents) =>
  h.logEvent.mock.calls.map(([event]) => event).filter(event => event.type === type);

const setVisibility = (state: 'hidden' | 'visible') => {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state);
  act(() => void document.dispatchEvent(new Event('visibilitychange')));
};

beforeEach(() => vi.clearAllMocks());
afterEach(() => {
  // Everything the page sends must pass the server's strict check.
  for (const [event] of h.logEvent.mock.calls) {
    expect(isExploreClientEvent(event.type)).toBe(true);
    const schema = EXPLORE_CLIENT_EVENT_METADATA[event.type as keyof typeof EXPLORE_CLIENT_EVENT_METADATA];
    expect(schema.safeParse(event.metadata).success).toBe(true);
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Explore usage tracking', () => {
  it('logs one visit, and another only after 30 minutes away', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    mockResults([item('a')]);
    const { rerender } = render(page({ tab: 'new' }));
    rerender(page({ tab: 'views' }));
    expect(logged(ExploreEvents.EXPLORE_VIEWED)).toEqual([
      { type: ExploreEvents.EXPLORE_VIEWED, metadata: { tab: 'new' } },
    ]);

    setVisibility('hidden');
    vi.setSystemTime(Date.now() + NEW_VISIT_AFTER_MS - 1);
    setVisibility('visible');
    expect(logged(ExploreEvents.EXPLORE_VIEWED)).toHaveLength(1);

    setVisibility('hidden');
    vi.setSystemTime(Date.now() + NEW_VISIT_AFTER_MS);
    setVisibility('visible');
    expect(logged(ExploreEvents.EXPLORE_VIEWED).at(-1)?.metadata).toEqual({ tab: 'views' });
    expect(logged(ExploreEvents.EXPLORE_VIEWED)).toHaveLength(2);
  });

  it('logs a Quick look on a plain click, and a page open from its button', () => {
    mockResults([item('a')]);
    render(page({ tab: 'new' }));
    fireEvent.click(screen.getByTestId('explore-card'));
    expect(logged(ExploreEvents.EXPLORE_QUICK_LOOK_OPENED).map(e => e.metadata)).toEqual([
      { publicId: 'a', tab: 'new' },
    ]);
    expect(logged(ExploreEvents.EXPLORE_PAGE_OPENED)).toEqual([]);

    fireEvent.click(screen.getByTestId('explore-quicklook-open-btn'));
    expect(logged(ExploreEvents.EXPLORE_PAGE_OPENED).map(e => e.metadata)).toEqual([
      { publicId: 'a', tab: 'new', source: 'quick_look' },
    ]);
  });

  it('logs a modified or middle click on a card as a page open, not a Quick look', () => {
    mockResults([item('a')]);
    render(page({ tab: 'new' }));
    const card = screen.getByTestId('explore-card');
    fireEvent.click(card, { metaKey: true });
    fireEvent(card, new MouseEvent('auxclick', { bubbles: true, button: 1 }));
    fireEvent(card, new MouseEvent('auxclick', { bubbles: true, button: 2 }));
    const open = { publicId: 'a', tab: 'new', source: 'card' };
    expect(logged(ExploreEvents.EXPLORE_PAGE_OPENED).map(e => e.metadata)).toEqual([open, open]);
    expect(logged(ExploreEvents.EXPLORE_QUICK_LOOK_OPENED)).toEqual([]);
  });

  it('logs a page open from the stage button that skips Quick look', () => {
    mockResults([item('a')]);
    render(page({}));
    fireEvent.click(screen.getByTestId('explore-stage-open-btn'), { metaKey: true });
    expect(logged(ExploreEvents.EXPLORE_PAGE_OPENED).map(e => e.metadata)).toEqual([
      { publicId: 'a', tab: 'discover', source: 'stage' },
    ]);
    expect(logged(ExploreEvents.EXPLORE_VIEWED).map(e => e.metadata)).toEqual([{ tab: 'discover' }]);
  });

  it('leaves out opens of your own page', () => {
    mockResults([item('a', true)]);
    render(page({}));
    fireEvent.click(screen.getByTestId('explore-stage-open-btn'), { metaKey: true });
    fireEvent.click(screen.getByTestId('explore-stage-open-btn'));
    fireEvent.click(screen.getByTestId('explore-quicklook-open-btn'));
    expect(h.logEvent.mock.calls.map(([event]) => event.type)).toEqual([ExploreEvents.EXPLORE_VIEWED]);
  });

  it('logs a search once, when its own results arrive, with the count only', () => {
    mockResults([item('a')], true);
    const { rerender } = render(page({ q: 'secret plans' }));
    expect(logged(ExploreEvents.EXPLORE_SEARCHED)).toEqual([]);

    mockResults([]);
    rerender(page({ q: 'secret plans' }));
    mockResults([item('a')]);
    rerender(page({ q: 'secret plans', tab: 'new' }));
    expect(logged(ExploreEvents.EXPLORE_SEARCHED).map(e => e.metadata)).toEqual([{ resultCount: 0 }]);
    expect(JSON.stringify(h.logEvent.mock.calls)).not.toContain('secret');

    rerender(page({}));
    rerender(page({ q: 'secret plans' }));
    expect(logged(ExploreEvents.EXPLORE_SEARCHED)).toHaveLength(2);
  });

  it('counts a signed-out visit and page opens, and logs no event', () => {
    mockResults([item('a')]);
    render(<ExploreVisitorProvider>{page({ tab: 'new', q: 'plans' })}</ExploreVisitorProvider>);
    expect(h.countVisit).toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('explore-card'));
    expect(h.countEvent).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('explore-quicklook-open-btn'));
    expect(h.countEvent.mock.calls).toEqual([['page_open']]);
    expect(h.logEvent).not.toHaveBeenCalled();
  });

  it('counts a signed-out Sign up click, in this tab or a new one', () => {
    render(
      <CssVarsProvider theme={theme}>
        <ExploreVisitorProvider>
          <ExploreSignUpButton testId="sign-up" />
        </ExploreVisitorProvider>
      </CssVarsProvider>
    );
    const button = screen.getByTestId('sign-up');
    fireEvent.click(button);
    fireEvent(button, new MouseEvent('auxclick', { bubbles: true, button: 1 }));
    expect(h.countEvent.mock.calls).toEqual([['signup_click'], ['signup_click']]);
  });

  it('counts nothing as signed out for a signed-in viewer', () => {
    mockResults([item('a')]);
    render(page({ tab: 'new' }));
    fireEvent.click(screen.getByTestId('explore-card'));
    fireEvent.click(screen.getByTestId('explore-quicklook-open-btn'));
    expect(h.countVisit).not.toHaveBeenCalled();
    expect(h.countEvent).not.toHaveBeenCalled();
  });
});
