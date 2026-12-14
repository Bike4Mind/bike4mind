import { describe, it, expect, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useHelpSuggestionSuppression, useSuppressHelpSuggestion } from './useHelpSuggestionSuppression';

const activeCount = () => useHelpSuggestionSuppression.getState().activeTokens.size;

describe('useSuppressHelpSuggestion', () => {
  beforeEach(() => useHelpSuggestionSuppression.setState({ activeTokens: new Set() }));

  it('holds suppression while active and releases it when inactive or unmounted', () => {
    const { rerender, unmount } = renderHook(({ active }) => useSuppressHelpSuggestion(active), {
      initialProps: { active: true },
    });
    expect(activeCount()).toBe(1);
    rerender({ active: false });
    expect(activeCount()).toBe(0);
    rerender({ active: true });
    expect(activeCount()).toBe(1);
    unmount();
    expect(activeCount()).toBe(0);
  });

  it('keeps suppression until every holder releases', () => {
    const first = renderHook(() => useSuppressHelpSuggestion(true));
    const second = renderHook(() => useSuppressHelpSuggestion(true));
    expect(activeCount()).toBe(2);
    first.unmount();
    expect(activeCount()).toBe(1);
    second.unmount();
    expect(activeCount()).toBe(0);
  });

  it('does nothing while inactive', () => {
    renderHook(() => useSuppressHelpSuggestion(false));
    expect(activeCount()).toBe(0);
  });
});
