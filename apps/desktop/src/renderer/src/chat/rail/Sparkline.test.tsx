// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { describe, expect, it } from 'vitest';
import { Sparkline, sparklinePoints } from './Sparkline';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

window.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false,
})) as typeof window.matchMedia;

const ys = (points: string) => points.split(' ').map(point => Number(point.split(',')[1]));

describe('sparklinePoints', () => {
  it('draws all zeros as a flat line on the baseline, never NaN', () => {
    const points = sparklinePoints([0, 0, 0, 0, 0, 0, 0], 56, 16);
    expect(points).not.toContain('NaN');
    expect(points.split(' ')).toHaveLength(7);
    expect(new Set(ys(points))).toEqual(new Set([15]));
  });

  it('puts the busiest day at the top and an empty day on the baseline', () => {
    const heights = ys(sparklinePoints([0, 5, 10, 0, 0, 0, 0], 56, 16));
    expect(heights[2]).toBe(1);
    expect(heights[0]).toBe(15);
    expect(heights[1]).toBe(8);
  });

  it('still draws a line for an empty series', () => {
    expect(sparklinePoints([], 56, 16)).toBe('0,15 56,15');
  });
});

describe('Sparkline', () => {
  it('is decorative: hidden from assistive tech', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () =>
      root.render(
        <CssVarsProvider>
          <Sparkline values={[0, 0, 0, 0, 0, 0, 0]} />
        </CssVarsProvider>
      )
    );
    const svg = host.querySelector('[data-testid="artifacts-place-sparkline"]');
    expect(svg?.getAttribute('aria-hidden')).toBe('true');
    expect(svg?.querySelector('polyline')?.getAttribute('points')).not.toContain('NaN');
    act(() => root.unmount());
    host.remove();
  });
});
