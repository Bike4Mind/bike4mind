import { readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { ChartTypeSchema } from '@bike4mind/server-utils/app/utils/chartSchemas';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it } from 'vitest';
import { compileArtifact } from './compile';

const LIBS = resolve(__dirname, '../../../../../client/public/static/lib');
const PALETTE = {
  background: '#101010',
  text: '#eeeeee',
  muted: '#aaaaaa',
  grid: '#333333',
  axis: '#555555',
  series: ['#0000f1', '#0000f2', '#0000f3'],
};
const ROWS = [
  { month: 'Jan', planned: 30, spent: 20 },
  { month: 'Feb', planned: 40, spent: 25 },
  { month: 'Mar', planned: 20, spent: 15 },
];
const CONFIG = { xAxis: 'month', yAxis: ['planned', 'spent'] };

let open: JSDOM | undefined;
afterEach(() => open?.window.close());

/** Run a compiled chart with the real recharts. jsdom has no layout, so boxes and labels have fixed sizes. */
async function draw(chart: unknown) {
  const compiled = await compileArtifact({ type: 'recharts', content: JSON.stringify(chart) });
  if (!compiled.ok) throw new Error(compiled.message);
  const paths = [...compiled.html.matchAll(/<script src="([^"]+)"[^>]*><\/script>/g)];
  let html = compiled.html;
  for (const [tag, path] of paths) {
    const source = await readFile(join(LIBS, basename(path)), 'utf8');
    html = html.replace(tag, () => `<script>${source.replace(/<\/script/gi, '<\\/script')}</script>`);
  }

  const errors: string[] = [];
  open = new JSDOM(html, {
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      const box = { x: 0, y: 0, top: 0, left: 0, right: 600, bottom: 300, width: 600, height: 300 };
      const label = { ...box, right: 20, bottom: 12, width: 20, height: 12 };
      window.Element.prototype.getBoundingClientRect = function () {
        // recharts measures text and the legend to decide what still fits the plot.
        const size = this.closest('#recharts_measurement_span, .recharts-legend-wrapper') ? label : box;
        return { ...size, toJSON: () => size };
      };
      for (const [name, value] of [
        ['clientWidth', 600],
        ['clientHeight', 300],
      ] as const) {
        Object.defineProperty(window.Element.prototype, name, { value });
      }
      Object.assign(window, {
        __b4mChartPalette: PALETTE,
        ResizeObserver: class {
          constructor(private readonly report: (entries: { contentRect: typeof box }[]) => void) {}
          observe() {
            this.report([{ contentRect: box }]);
          }
          unobserve() {}
          disconnect() {}
        },
      });
      window.addEventListener('message', event => {
        if (event.data?.type === 'artifact-error') errors.push(String(event.data.message));
      });
    },
  });
  const { document } = open.window;
  const deadline = Date.now() + 5000;
  while (!document.querySelector('svg.recharts-surface') && errors.length === 0 && Date.now() < deadline) {
    await new Promise(next => setTimeout(next, 20));
  }
  await new Promise(next => setTimeout(next, 50));
  return { window: open.window, document, errors, markup: document.getElementById('root')?.innerHTML ?? '' };
}

/** What each type draws its data with, and how many the rows above should make. */
const MARKS: Record<(typeof ChartTypeSchema.options)[number], [selector: string, count: number]> = {
  LineChart: ['.recharts-line-curve', 2],
  AreaChart: ['.recharts-area-area', 2],
  BarChart: ['.recharts-bar-rectangle', 6],
  PieChart: ['.recharts-pie-sector', 3],
  ScatterChart: ['.recharts-scatter-symbol', 3],
  RadialBarChart: ['.recharts-radial-bar-sector', 3],
  ComposedChart: ['.recharts-bar-rectangle', 6],
  Treemap: ['.recharts-treemap-depth-1 rect', 3],
  FunnelChart: ['.recharts-funnel-trapezoid', 3],
  RadarChart: ['.recharts-radar-polygon', 2],
};

describe('the chart program', () => {
  it.each(ChartTypeSchema.options)('draws a %s from the rows, in the palette', async chartType => {
    const { document, errors, markup } = await draw({ chartType, data: ROWS, config: CONFIG });
    const [selector, count] = MARKS[chartType];

    expect(errors).toEqual([]);
    expect(document.querySelectorAll(selector)).toHaveLength(count);
    expect(markup).toContain(PALETTE.series[0]);
  });

  it('draws the children a ComposedChart names', async () => {
    const { document, errors } = await draw({
      chartType: 'ComposedChart',
      data: ROWS,
      config: {
        axes: {
          x: { dataKey: 'month' },
          y: [
            { dataKey: 'planned', orientation: 'left' },
            { dataKey: 'spent', orientation: 'right' },
          ],
        },
        children: [
          { type: 'Bar', dataKey: 'planned' },
          { type: 'Line', dataKey: 'spent' },
        ],
      },
    });

    expect(errors).toEqual([]);
    expect(document.querySelectorAll('.recharts-bar-rectangle')).toHaveLength(3);
    expect(document.querySelectorAll('.recharts-line-curve')).toHaveLength(1);
    expect(document.querySelectorAll('.recharts-yAxis')).toHaveLength(2);
  });

  it('drops row fields that would reach the page as anything but data', async () => {
    const { document, errors, markup } = await draw({
      chartType: 'BarChart',
      data: ROWS.map(row => ({
        ...row,
        onClick: 'alert(1)',
        style: 'x',
        dangerouslySetInnerHTML: { __html: '<b id="injected">x</b>' },
      })),
      config: { xAxis: 'month', yAxis: ['spent'] },
    });

    expect(errors).toEqual([]);
    expect(document.querySelectorAll('.recharts-bar-rectangle')).toHaveLength(3);
    expect(document.getElementById('injected')).toBeNull();
    expect(markup).not.toContain('alert(1)');
  });

  it('is repainted by a theme message, in place', async () => {
    const { window, document } = await draw({ chartType: 'BarChart', data: ROWS, config: CONFIG });
    const surface = document.querySelector('svg.recharts-surface');

    window.dispatchEvent(
      new window.MessageEvent('message', {
        data: { type: 'artifact-theme', palette: { ...PALETTE, series: ['#00ff01', '#00ff02'] } },
        source: window,
      })
    );
    await new Promise(next => setTimeout(next, 100));

    expect(document.querySelector('svg.recharts-surface')).toBe(surface);
    expect(surface?.innerHTML).toContain('#00ff01');
    expect(surface?.innerHTML).not.toContain(PALETTE.series[0]);
  });
});
