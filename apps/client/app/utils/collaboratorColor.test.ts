import { describe, expect, it } from 'vitest';
import { collaboratorColor } from './collaboratorColor';

describe('collaboratorColor', () => {
  it('gives one person the same hue every time, in both themes', () => {
    const hue = (color: string) => color.split(' ').pop();
    expect(collaboratorColor('user-1', 'dark')).toBe(collaboratorColor('user-1', 'dark'));
    expect(hue(collaboratorColor('user-1', 'dark'))).toBe(hue(collaboratorColor('user-1', 'light')));
  });

  it('is lighter on a dark ground than on a light one', () => {
    expect(collaboratorColor('user-1', 'dark')).toMatch(/^oklch\(0\.74 /);
    expect(collaboratorColor('user-1', 'light')).toMatch(/^oklch\(0\.6 /);
  });

  it('spreads people across hues', () => {
    const colors = new Set(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map(id => collaboratorColor(id, 'dark')));
    expect(colors.size).toBeGreaterThan(3);
  });
});
