import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useScrollToHash } from './useScrollToHash';

const location = vi.hoisted(() => ({ hash: '' }));

vi.mock('@tanstack/react-router', () => ({
  useLocation: ({ select }: { select: (l: { hash: string }) => unknown }) => select(location),
}));

describe('useScrollToHash', () => {
  const scrollIntoView = vi.fn();

  beforeEach(() => {
    location.hash = 'by-country';
    scrollIntoView.mockClear();
    Element.prototype.scrollIntoView = scrollIntoView;
    document.body.innerHTML = '<div id="by-country"></div>';
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('does not scroll while not ready', () => {
    renderHook(() => useScrollToHash('by-country', false));
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it('scrolls once when ready flips true with a matching hash', () => {
    const { rerender } = renderHook(({ ready }) => useScrollToHash('by-country', ready), {
      initialProps: { ready: false },
    });
    rerender({ ready: true });
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start' });
  });

  it('does not scroll when the hash is absent', () => {
    location.hash = '';
    renderHook(() => useScrollToHash('by-country', true));
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it('does not scroll when the hash names another anchor', () => {
    location.hash = 'other';
    renderHook(() => useScrollToHash('by-country', true));
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it('does not scroll again after the first scroll', () => {
    const { rerender } = renderHook(({ ready }) => useScrollToHash('by-country', ready), {
      initialProps: { ready: true },
    });
    rerender({ ready: true });
    rerender({ ready: false });
    rerender({ ready: true });
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });
});
