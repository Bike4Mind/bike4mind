import { beforeEach, describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useExploreVisited, useHasVisitedExplore, useMarkExploreVisited } from './useExploreVisited';

beforeEach(() => {
  localStorage.clear();
  useExploreVisited.setState({ visitedBy: {} });
});

describe('useExploreVisited', () => {
  it('remembers a first visit per user, across reloads', () => {
    const { result } = renderHook(() => useHasVisitedExplore('user-1'));
    expect(result.current).toBe(false);

    act(() => useExploreVisited.getState().markVisited('user-1'));

    expect(result.current).toBe(true);
    expect(renderHook(() => useHasVisitedExplore('user-2')).result.current).toBe(false);
    expect(JSON.parse(localStorage.getItem('explore-visited') ?? '{}').state.visitedBy).toEqual({ 'user-1': true });
  });

  it('counts nobody as unvisited before the user is known, so a returning user sees no flash of NEW', () => {
    expect(renderHook(() => useHasVisitedExplore(undefined)).result.current).toBe(true);
  });

  it('records the visit from the page once the user is known', () => {
    const { rerender } = renderHook(({ userId }: { userId?: string }) => useMarkExploreVisited(userId), {
      initialProps: {},
    });
    expect(useExploreVisited.getState().visitedBy).toEqual({});

    rerender({ userId: 'user-1' });
    expect(useExploreVisited.getState().visitedBy).toEqual({ 'user-1': true });
  });
});
