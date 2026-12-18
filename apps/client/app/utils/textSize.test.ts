import { afterEach, describe, expect, it } from 'vitest';
import { applyTextSize, TEXT_SIZE_STORAGE_KEY, textSizeBootstrapScript } from './textSize';

afterEach(() => {
  window.localStorage.clear();
  document.documentElement.style.fontSize = '';
});

describe('applyTextSize', () => {
  it('scales the root and caches the size', () => {
    applyTextSize(125);
    expect(document.documentElement.style.fontSize).toBe('125%');
    expect(window.localStorage.getItem(TEXT_SIZE_STORAGE_KEY)).toBe('125');
  });

  it('clears the root size at 100%', () => {
    applyTextSize(150);
    applyTextSize(100);
    expect(document.documentElement.style.fontSize).toBe('');
    expect(window.localStorage.getItem(TEXT_SIZE_STORAGE_KEY)).toBe('100');
  });
});

describe('textSizeBootstrapScript', () => {
  const run = () => new Function(textSizeBootstrapScript())();

  it('applies a cached step before React mounts', () => {
    window.localStorage.setItem(TEXT_SIZE_STORAGE_KEY, '110');
    run();
    expect(document.documentElement.style.fontSize).toBe('110%');
  });

  it('ignores a value that is not a step', () => {
    window.localStorage.setItem(TEXT_SIZE_STORAGE_KEY, '400');
    run();
    expect(document.documentElement.style.fontSize).toBe('');
  });
});
