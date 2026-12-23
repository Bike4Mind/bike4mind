import { describe, expect, it, vi } from 'vitest';
import { mainColor, shotImageColor } from './imageColor';

const bgra = (r: number, g: number, b: number, a = 255) => [b, g, r, a];

describe('mainColor', () => {
  it('returns the most common colour as #rrggbb, skipping transparent pixels', () => {
    const pixels = [
      ...bgra(255, 0, 0),
      ...bgra(16, 32, 48),
      ...bgra(18, 34, 50),
      ...bgra(0, 255, 0, 0),
      ...bgra(0, 255, 0, 0),
      ...bgra(0, 255, 0, 0),
    ];
    expect(mainColor(Uint8Array.from(pixels))).toBe('#112131');
    expect(mainColor(Uint8Array.from(bgra(1, 2, 3, 0)))).toBeUndefined();
  });
});

describe('shotImageColor', () => {
  it('reads the image only when the brand has no usable colours', async () => {
    const read = vi.fn(async () => '#102030');
    expect(await shotImageColor(['#0b6bcb'], '/shot.png', read)).toBeUndefined();
    expect(await shotImageColor([], undefined, read)).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    expect(await shotImageColor([], '/shot.png', read)).toBe('#102030');
  });

  it('leaves the colour out when the image cannot be read', async () => {
    expect(await shotImageColor([], '/shot.png', async () => Promise.reject(new Error('bad image')))).toBeUndefined();
  });
});
