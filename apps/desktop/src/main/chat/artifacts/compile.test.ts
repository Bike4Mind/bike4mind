import { Script } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { SHARED_LIB_PATHS, TAILWIND_SCRIPT_PATH } from './artifactLibs';
import { compileArtifact } from './compile';

const CHART = {
  chartType: 'BarChart',
  data: [
    { month: 'Jan', spent: 3 },
    { month: 'Feb', spent: 4 },
  ],
  config: { xAxis: 'month', yAxis: ['spent'] },
};

const compileChart = (config: unknown) =>
  compileArtifact({ type: 'recharts', content: typeof config === 'string' ? config : JSON.stringify(config) });

async function htmlOf(result: ReturnType<typeof compileArtifact>): Promise<string> {
  const compiled = await result;
  if (!compiled.ok) throw new Error(compiled.message);
  return compiled.html;
}

const scriptPaths = (html: string) => [...html.matchAll(/<script src="([^"]+)"/g)].map(match => match[1]);
const inlineScripts = (html: string) => [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]);

describe('compileArtifact: react', () => {
  it('compiles a component to a document that loads only the files this app serves', async () => {
    const html = await htmlOf(
      compileArtifact({
        type: 'react',
        content: `import { useState } from 'react';
import { BarChart } from 'recharts';
export default function Counter() { const [n, setN] = useState<number>(0); return <button onClick={() => setN(n + 1)}>{n}</button>; }`,
      })
    );

    const paths = scriptPaths(html);
    expect(paths).toContain('/static/lib/recharts@2.x.js');
    expect(paths).toContain('/static/lib/tailwind@3.x.js');
    for (const path of paths) expect([...SHARED_LIB_PATHS, TAILWIND_SCRIPT_PATH]).toContain(path);
    expect(html).toContain('window.__b4mArtifactHost.wrap(');
    for (const script of inlineScripts(html)) expect(() => new Script(script)).not.toThrow();
  });

  it('reports a syntax error on one line, with where it is', async () => {
    const result = await compileArtifact({
      type: 'react',
      content: 'export default function Broken() {\n  return <div>;\n}',
    });

    expect(result).toMatchObject({ ok: false, kind: 'compile' });
    if (result.ok) return;
    expect(result.message).toMatch(/\(\d+:\d+\)/);
    expect(result.message).not.toContain('\n');
    expect(result.message).not.toContain('JSX transform failed');
    expect(result.message).not.toContain('component.tsx');
  });

  it('names the module of an import it does not carry', async () => {
    const result = await compileArtifact({
      type: 'react',
      content: `import axios from 'axios';\nexport default function App() { return <p>{String(axios)}</p>; }`,
    });

    expect(result).toMatchObject({ ok: false, kind: 'import', module: 'axios' });
  });

  it('says so when nothing is exported to draw', async () => {
    const result = await compileArtifact({ type: 'react', content: 'const x = 1;' });
    expect(result).toMatchObject({ ok: false, kind: 'compile' });
  });
});

describe('compileArtifact: recharts', () => {
  it('puts the config beside a fixed program as data', async () => {
    const html = await htmlOf(compileChart(CHART));

    expect(scriptPaths(html)).toContain('/static/lib/recharts@2.x.js');
    expect(scriptPaths(html)).not.toContain('/static/lib/tailwind@3.x.js');
    expect(html).toContain('const CHART_CONFIG = JSON.parse(');
    for (const script of inlineScripts(html)) expect(() => new Script(script)).not.toThrow();
  });

  it('keeps markup in the config from ending the script it sits in', async () => {
    const plain = await htmlOf(compileChart(CHART));
    const hostile = await htmlOf(
      compileChart({ ...CHART, data: [{ month: '</script><script>window.pwned = 1</script>', spent: 1 }] })
    );

    expect(hostile).not.toContain('<script>window.pwned');
    expect(hostile.match(/<\/script/gi)).toHaveLength(plain.match(/<\/script/gi)?.length ?? 0);
  });

  it.each([
    ['', 'The chart config is empty'],
    ['not a chart at all', 'Missing chartType or data'],
    [{ data: [] }, 'Missing chartType or data'],
    [{ chartType: 'BarChart' }, 'Missing chartType or data'],
    [{ ...CHART, chartType: 'Gantt' }, expect.stringMatching(/^chartType: /)],
  ])('explains what is wrong with %j', async (config, message) => {
    expect(await compileChart(config)).toEqual({ ok: false, kind: 'chart', message });
  });
});
