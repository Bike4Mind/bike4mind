import { describe, expect, it } from 'vitest';
import { buildReactArtifactBundle } from '../services/publish/transpileReactArtifact';
import { createAppSourceRenderer, localizeBlessedScripts } from './appSourceRenderer';

// Pins the real publish-time transpiler output against the installed-app renderer: if the
// transpiler starts emitting a script source localizeBlessedScripts does not rewrite, an installed
// app would try to load it from the network (which it cannot reach), so this must fail loudly.

const decoder = new TextDecoder();

const CHART_APP = `
import { useState } from 'react';
import { LineChart, Line } from 'recharts';

export default function App() {
  const [points] = useState([{ x: 1, y: 2 }, { x: 2, y: 3 }]);
  return (
    <LineChart width={200} height={100} data={points}>
      <Line dataKey="y" />
    </LineChart>
  );
}
`;

function scriptSources(html: string): string[] {
  return [...html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)].map(match => match[1]!);
}

describe('installed-app renderer against the real React transpiler', () => {
  it('leaves no script pointing at the network once the blessed scripts are localized', async () => {
    const { indexHtml } = await buildReactArtifactBundle({ source: CHART_APP, title: 'Chart' });
    expect(scriptSources(indexHtml).length).toBeGreaterThan(0);

    const { html, blessedPaths } = localizeBlessedScripts(indexHtml);

    expect(blessedPaths.length).toBeGreaterThan(0);
    for (const src of scriptSources(html)) {
      expect(src).not.toMatch(/^(?:[a-z][a-z0-9+.-]*:|\/\/|\/)/i);
      expect(blessedPaths.map(path => path.slice(1))).toContain(src);
    }
  });

  it('renders a bundle whose entry loads only files carried inside the bundle', async () => {
    const render = createAppSourceRenderer({
      buildReactBundle: buildReactArtifactBundle,
      loadBlessedScript: async path => new TextEncoder().encode(`/* ${path} */`),
    });

    const files = await render({ kind: 'react', source: CHART_APP, title: 'Chart', entryPath: 'index.html' });

    const carried = new Set(files.map(file => file.path));
    const entry = decoder.decode(files[0]!.bytes);
    for (const src of scriptSources(entry)) expect(carried).toContain(src);
    expect(files.slice(1).every(file => file.runtime === true)).toBe(true);
  });
});
