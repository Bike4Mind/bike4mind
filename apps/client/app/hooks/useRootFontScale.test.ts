import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { useRootFontScale, useScaledPx } from './useRootFontScale';

describe('useRootFontScale', () => {
  afterEach(() => {
    document.documentElement.style.fontSize = '';
  });

  it('follows the root font size as the Text size changes', async () => {
    const { result } = renderHook(() => useRootFontScale());
    expect(result.current).toBe(1);

    // jsdom resolves only px, so this stands in for applyTextSize's 150%.
    await act(async () => {
      document.documentElement.style.fontSize = '24px';
    });
    expect(result.current).toBe(1.5);
  });
});

describe('useScaledPx', () => {
  afterEach(() => {
    document.documentElement.style.fontSize = '';
  });

  it('rounds design px to on-screen px and keeps the same function until the Text size changes', async () => {
    const { result, rerender } = renderHook(() => useScaledPx());
    const atDefault = result.current;
    expect(atDefault(11)).toBe(11);

    rerender();
    expect(result.current).toBe(atDefault);

    await act(async () => {
      document.documentElement.style.fontSize = '24px';
    });
    expect(result.current).not.toBe(atDefault);
    expect(result.current(11)).toBe(17);
    expect(result.current(60)).toBe(90);
  });
});
