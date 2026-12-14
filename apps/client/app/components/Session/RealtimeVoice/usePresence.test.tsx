import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { usePresence } from './usePresence';

const EXIT_MS = 300;

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('usePresence', () => {
  it('stays unmounted and hidden while not shown', () => {
    const { result } = renderHook(() => usePresence(false, EXIT_MS));
    expect(result.current).toEqual({ mounted: false, visible: false });
  });

  it('is mounted and visible once shown', () => {
    const { result } = renderHook(() => usePresence(true, EXIT_MS));
    expect(result.current).toEqual({ mounted: true, visible: true });
  });

  it('turns invisible at once on closing and unmounts after the exit time', () => {
    const { result, rerender } = renderHook(({ shown }) => usePresence(shown, EXIT_MS), {
      initialProps: { shown: true },
    });
    rerender({ shown: false });
    expect(result.current).toEqual({ mounted: true, visible: false });

    act(() => {
      vi.advanceTimersByTime(EXIT_MS - 1);
    });
    expect(result.current.mounted).toBe(true);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current).toEqual({ mounted: false, visible: false });
  });

  it('cancels the unmount when shown again before the exit time passes', () => {
    const { result, rerender } = renderHook(({ shown }) => usePresence(shown, EXIT_MS), {
      initialProps: { shown: true },
    });
    rerender({ shown: false });
    act(() => {
      vi.advanceTimersByTime(EXIT_MS - 100);
    });
    rerender({ shown: true });
    act(() => {
      vi.advanceTimersByTime(EXIT_MS * 2);
    });
    expect(result.current).toEqual({ mounted: true, visible: true });
  });

  it('reports opening and closing through onChange', () => {
    const onChange = vi.fn();
    const { rerender } = renderHook(({ shown }) => usePresence(shown, EXIT_MS, onChange), {
      initialProps: { shown: false },
    });
    expect(onChange).not.toHaveBeenCalled();

    rerender({ shown: true });
    expect(onChange).toHaveBeenLastCalledWith(true);

    rerender({ shown: false });
    expect(onChange).toHaveBeenLastCalledWith(false);
    expect(onChange).toHaveBeenCalledTimes(2);
  });
});
