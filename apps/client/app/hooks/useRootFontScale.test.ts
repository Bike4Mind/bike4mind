import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { useRootFontScale } from './useRootFontScale';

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
