/* The program that draws a recharts artifact, run inside the sandboxed frame as the bundle's
   component (compile.ts). It is fixed: the model's config arrives as data in CHART_CONFIG, and the
   palette as data from the app. `React`, the hooks and `require` come from the bundle's bootstrap.
   The chart types mirror the web app's apps/client/app/components/Charts/RechartsChart.tsx. */
const R = require('recharts');
const h = React.createElement;

const MAX_NESTING = 4;
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'dangerouslySetInnerHTML', 'ref', 'style']);

// recharts copies row fields onto SVG elements, where React throws for an event prop holding a
// primitive. A column that only looks like one (onTime) is kept.
function isRowKey(key) {
  return !RESERVED_KEYS.has(key) && !(/^on[A-Z]/.test(key) && key.toLowerCase() in window);
}

function cleanRows(rows, depth) {
  return rows
    .filter(row => row && typeof row === 'object' && !Array.isArray(row))
    .map(row => {
      const clean = {};
      for (const [key, value] of Object.entries(row)) {
        if (!isRowKey(key)) continue;
        if (value === null || typeof value !== 'object') clean[key] = value;
        else if (key === 'children' && Array.isArray(value) && depth < MAX_NESTING)
          clean[key] = cleanRows(value, depth + 1);
      }
      return clean;
    });
}

const data = cleanRows(CHART_CONFIG.data, 0);
const options = CHART_CONFIG.config || {};
const first = data[0] || {};

function keyOf(type, except) {
  return Object.keys(first).find(key => typeof first[key] === type && key !== except);
}

function valueKeys() {
  let keys = options.yAxis;
  // Models sometimes send the list as its own JSON text.
  if (typeof keys === 'string' && keys.startsWith('[')) {
    try {
      keys = JSON.parse(keys);
    } catch (_) {
      // Not JSON after all: it is a column name that starts with a bracket.
    }
  }
  if (typeof keys === 'string') return [keys];
  if (Array.isArray(keys) && keys.length > 0) return keys.map(String);
  return Object.keys(first).filter(key => typeof first[key] === 'number' && key !== options.xAxis);
}

const xKey = options.xAxis || keyOf('string') || Object.keys(first)[0];
const yKeys = valueKeys();
/** For the single-measure charts: the configured columns when the data has them, else the first that fits. */
const nameKey = options.xAxis in first ? options.xAxis : keyOf('string') || 'name';
const valueKey = yKeys[0] in first ? yKeys[0] : keyOf('number') || 'value';

const formatTick = value => (typeof value === 'number' ? value.toLocaleString() : value);

function drawChart(palette) {
  const color = (index, own) =>
    palette.series[index] || own || (options.colors || [])[index] || palette.series[index % palette.series.length];
  const tick = { fill: palette.muted, fontSize: 11 };
  const axisLine = { stroke: palette.axis };
  const still = { isAnimationActive: false };
  const labelled = (value, vertical) =>
    value
      ? {
          value,
          fill: palette.muted,
          fontSize: 11,
          ...(vertical ? { angle: -90, position: 'insideLeft' } : { position: 'insideBottom', offset: -4 }),
        }
      : undefined;

  const grid = options.grid !== false && h(R.CartesianGrid, { key: 'grid', stroke: palette.grid, vertical: false });
  const tooltip =
    options.tooltip !== false &&
    h(R.Tooltip, {
      key: 'tooltip',
      ...still,
      cursor: { fill: palette.grid, fillOpacity: 0.4, stroke: palette.axis },
      contentStyle: {
        background: palette.background,
        border: `1px solid ${palette.grid}`,
        borderRadius: 6,
        color: palette.text,
        fontSize: 12,
      },
      itemStyle: { color: palette.text },
      labelStyle: { color: palette.muted },
    });
  // One series is already named by the title and axis, so its legend is drawn only when asked for.
  const legend = seriesCount =>
    (options.legend === undefined ? seriesCount > 1 : options.legend) &&
    h(R.Legend, {
      key: 'legend',
      wrapperStyle: { fontSize: 12 },
      formatter: name => h('span', { style: { color: palette.muted } }, name),
    });
  const xAxis = extra => h(R.XAxis, { key: 'x', dataKey: xKey, tick, axisLine, tickLine: false, ...extra });
  const yAxis = extra =>
    h(R.YAxis, { key: 'y', tick, axisLine: false, tickLine: false, tickFormatter: formatTick, ...extra });
  const cells = () => data.map((_, index) => h(R.Cell, { key: index, fill: color(index) }));
  const frame = { data, margin: { top: 12, right: 16, left: 0, bottom: 8 } };

  const bar = (key, index, extra) =>
    h(R.Bar, { key: `bar-${key}-${index}`, dataKey: key, fill: color(index), maxBarSize: 64, ...still, ...extra });
  const line = (key, index, extra) =>
    h(R.Line, {
      key: `line-${key}-${index}`,
      type: 'monotone',
      dataKey: key,
      stroke: color(index),
      strokeWidth: 2,
      dot: { r: 3, fill: color(index), stroke: color(index) },
      ...still,
      ...extra,
    });
  const area = (key, index, extra) =>
    h(R.Area, {
      key: `area-${key}-${index}`,
      type: 'monotone',
      dataKey: key,
      stroke: color(index),
      strokeWidth: 2,
      fill: color(index),
      fillOpacity: 0.3,
      ...still,
      ...extra,
    });

  switch (CHART_CONFIG.chartType) {
    case 'LineChart':
      return h(
        R.LineChart,
        frame,
        grid,
        xAxis(),
        yAxis(),
        tooltip,
        legend(yKeys.length),
        yKeys.map((k, i) => line(k, i))
      );
    case 'AreaChart':
      return h(
        R.AreaChart,
        frame,
        grid,
        xAxis(),
        yAxis(),
        tooltip,
        legend(yKeys.length),
        yKeys.map((k, i) => area(k, i))
      );
    case 'BarChart':
      return h(
        R.BarChart,
        frame,
        grid,
        xAxis(),
        yAxis(),
        tooltip,
        legend(yKeys.length),
        yKeys.map((k, i) => bar(k, i))
      );
    case 'ScatterChart':
      return h(
        R.ScatterChart,
        { margin: frame.margin },
        grid,
        xAxis({ type: typeof first[xKey] === 'number' ? 'number' : 'category', name: xKey }),
        yAxis({ dataKey: valueKey, name: valueKey }),
        tooltip,
        legend(1),
        h(R.Scatter, { key: 'points', name: valueKey, data, fill: color(0), ...still })
      );
    case 'PieChart':
      return h(
        R.PieChart,
        { margin: frame.margin },
        tooltip,
        legend(data.length),
        h(
          R.Pie,
          {
            key: 'pie',
            data,
            dataKey: valueKey,
            nameKey,
            outerRadius: '70%',
            stroke: palette.background,
            strokeWidth: 2,
            label: { fill: palette.muted, fontSize: 11 },
            labelLine: { stroke: palette.axis },
            ...still,
          },
          cells()
        )
      );
    case 'RadialBarChart': {
      const rows = data.map((row, index) => ({
        ...row,
        name: String(row[nameKey] ?? `Item ${index + 1}`),
        fill: color(index),
      }));
      return h(
        R.RadialBarChart,
        { data: rows, innerRadius: '15%', outerRadius: '90%', barSize: 12 },
        tooltip,
        legend(rows.length),
        h(R.RadialBar, {
          key: 'bars',
          dataKey: valueKey,
          background: { fill: palette.grid },
          cornerRadius: 6,
          ...still,
        })
      );
    }
    case 'RadarChart':
      return h(
        R.RadarChart,
        { data, outerRadius: '75%' },
        h(R.PolarGrid, { key: 'grid', stroke: palette.grid }),
        h(R.PolarAngleAxis, { key: 'angle', dataKey: xKey, tick }),
        h(R.PolarRadiusAxis, { key: 'radius', tick, axisLine, stroke: palette.axis }),
        tooltip,
        legend(yKeys.length),
        yKeys.map((key, index) =>
          h(R.Radar, {
            key,
            name: key,
            dataKey: key,
            stroke: color(index),
            fill: color(index),
            fillOpacity: 0.3,
            ...still,
          })
        )
      );
    case 'FunnelChart':
      return h(
        R.FunnelChart,
        { margin: frame.margin },
        tooltip,
        legend(data.length),
        h(R.Funnel, { key: 'funnel', data, dataKey: valueKey, nameKey, stroke: palette.background, ...still }, cells())
      );
    case 'Treemap':
      return h(
        R.Treemap,
        { data, dataKey: valueKey, nameKey, aspectRatio: 4 / 3, ...still, content: treemapTile(palette, color) },
        tooltip
      );
    case 'ComposedChart': {
      const axes = options.axes || {};
      const onRight = new Set((axes.y || []).filter(axis => axis.orientation === 'right').map(axis => axis.dataKey));
      const side = key => (onRight.has(key) ? 'right' : 'left');
      const labelOf = orientation => (axes.y || []).find(axis => (axis.orientation || 'left') === orientation)?.label;
      const draw = { Bar: bar, Line: line, Area: area };
      const children = options.children || [];
      return h(
        R.ComposedChart,
        frame,
        grid,
        xAxis({ dataKey: axes.x?.dataKey || xKey, label: labelled(axes.x?.label) }),
        yAxis({ key: 'left', yAxisId: 'left', label: labelled(labelOf('left'), true) }),
        onRight.size > 0 &&
          yAxis({ key: 'right', yAxisId: 'right', orientation: 'right', label: labelled(labelOf('right'), true) }),
        tooltip,
        legend(children.length || yKeys.length),
        children.length > 0
          ? children.map((child, index) => {
              const ink = color(index, child.stroke || child.fill);
              const filled = child.type !== 'Line';
              return draw[child.type](child.dataKey, index, {
                yAxisId: side(child.dataKey),
                name: child.name,
                ...(child.type === 'Bar' ? {} : { stroke: ink }),
                ...(filled ? { fill: ink } : {}),
              });
            })
          : yKeys.flatMap((key, index) => [
              bar(key, index, { yAxisId: side(key) }),
              line(key, index, { yAxisId: side(key), legendType: 'none' }),
            ])
      );
    }
    default:
      throw new Error(`Unsupported chart type ${CHART_CONFIG.chartType}`);
  }
}

const MIN_LABEL_WIDTH = 48;
const MIN_LABEL_HEIGHT = 20;

function treemapTile(palette, color) {
  return function Tile({ x, y, width, height, index, depth, name }) {
    if (depth === 0) return null;
    return h(
      'g',
      null,
      h('rect', { x, y, width, height, fill: color(index), stroke: palette.background, strokeWidth: 2 }),
      width > MIN_LABEL_WIDTH &&
        height > MIN_LABEL_HEIGHT &&
        h('text', { x: x + 8, y: y + 18, fill: '#fff', stroke: 'none', fontSize: 12 }, name)
    );
  };
}

function ChartFrame() {
  const [palette, setPalette] = useState(window.__b4mChartPalette);

  useEffect(() => {
    const restyle = () => setPalette(window.__b4mChartPalette);
    window.addEventListener('b4m-chart-palette', restyle);
    restyle();
    return () => window.removeEventListener('b4m-chart-palette', restyle);
  }, []);

  const heading = { fontWeight: 600, fontSize: 14, marginBottom: 4 };
  const caption = { color: palette.muted, fontSize: 12, marginBottom: 4 };
  return h(
    'div',
    {
      style: {
        height: '100vh',
        padding: 16,
        display: 'flex',
        flexDirection: 'column',
        background: palette.background,
        color: palette.text,
        fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
      },
    },
    CHART_CONFIG.title && h('div', { style: heading }, CHART_CONFIG.title),
    CHART_CONFIG.description && h('div', { style: caption }, CHART_CONFIG.description),
    h(
      'div',
      { style: { flex: 1, minHeight: 0 } },
      h(R.ResponsiveContainer, { width: '100%', height: '100%' }, drawChart(palette))
    )
  );
}

var __DEFAULT_EXPORT__ = ChartFrame;
