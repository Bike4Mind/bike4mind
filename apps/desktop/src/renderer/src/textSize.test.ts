// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { applyTextSize, syncTextSize, useTextSizePreference } from './textSize';

const STORAGE_KEY = 'b4m.appearance.textSize';

afterEach(() => {
  localStorage.removeItem(STORAGE_KEY);
  useTextSizePreference.setState({ size: 100 });
  document.documentElement.style.fontSize = '';
});

describe('the text size preference', () => {
  it('starts at 100%', () => {
    expect(useTextSizePreference.getState().size).toBe(100);
  });

  it('remembers a chosen size', () => {
    useTextSizePreference.getState().setSize(125);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}')).toMatchObject({ state: { size: 125 } });
  });

  it('restores a saved size and ignores one that is not a step', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ state: { size: 110 }, version: 0 }));
    await useTextSizePreference.persist.rehydrate();
    expect(useTextSizePreference.getState().size).toBe(110);

    localStorage.setItem(STORAGE_KEY, JSON.stringify({ state: { size: 113 }, version: 0 }));
    useTextSizePreference.setState({ size: 100 });
    await useTextSizePreference.persist.rehydrate();
    expect(useTextSizePreference.getState().size).toBe(100);
  });
});

describe('applying the text size', () => {
  it('sets the root font size, and clears it at 100%', () => {
    applyTextSize(150);
    expect(document.documentElement.style.fontSize).toBe('150%');
    applyTextSize(100);
    expect(document.documentElement.style.fontSize).toBe('');
  });

  it('follows the preference until unsubscribed', () => {
    useTextSizePreference.setState({ size: 90 });
    const stop = syncTextSize();
    expect(document.documentElement.style.fontSize).toBe('90%');

    useTextSizePreference.getState().setSize(125);
    expect(document.documentElement.style.fontSize).toBe('125%');

    stop();
    useTextSizePreference.getState().setSize(150);
    expect(document.documentElement.style.fontSize).toBe('125%');
  });
});
