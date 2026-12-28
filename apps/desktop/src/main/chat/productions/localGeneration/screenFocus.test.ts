import { describe, expect, it } from 'vitest';
import { focusArea, type ScreenPixels } from './screenFocus';

/** A flat dark screenshot with striped, text-like detail inside each of `areas` (px). */
function screenshot(...areas: { x: number; y: number; w: number; h: number }[]): ScreenPixels {
  const [width, height] = [320, 200];
  const bgra = new Uint8Array(width * height * 4).fill(20);
  for (const area of areas) {
    for (let y = area.y; y < area.y + area.h; y++) {
      for (let x = area.x; x < area.x + area.w; x += 2) bgra.fill(220, (y * width + x) * 4, (y * width + x) * 4 + 4);
    }
  }
  return { width, height, bgra };
}

describe('focusArea', () => {
  const view = { width: 0.4, height: 0.4 };

  it('centres on the text and controls, inside the screenshot', () => {
    const at = focusArea(screenshot({ x: 200, y: 100, w: 60, h: 30 }), view);
    expect(at.x + view.width / 2).toBeCloseTo(230 / 320, 1);
    expect(at.y + view.height / 2).toBeCloseTo(115 / 200, 1);
    const corner = focusArea(screenshot({ x: 290, y: 180, w: 30, h: 20 }), view);
    expect(corner.x).toBeLessThanOrEqual(0.6);
    expect(corner.y).toBeLessThanOrEqual(0.6);
  });

  it('does not slice through a control at the edge of the view', () => {
    const at = focusArea(screenshot({ x: 84, y: 80, w: 60, h: 30 }, { x: 190, y: 80, w: 10, h: 30 }), view);
    expect((at.x + view.width) * 320).toBeGreaterThanOrEqual(200);
    expect(at.x * 320).toBeLessThanOrEqual(84);
  });

  it('falls back near the middle with nothing to judge by', () => {
    const middle = focusArea(undefined, view);
    expect(middle.x).toBeCloseTo(0.3);
    expect(middle.y).toBeCloseTo(0.22);
    expect(focusArea(screenshot(), view)).toEqual(middle);
    expect(focusArea({ width: 320, height: 200, bgra: new Uint8Array(8) }, view)).toEqual(middle);
    expect(focusArea(undefined, { width: 1, height: 1 })).toEqual({ x: 0, y: 0 });
  });
});
