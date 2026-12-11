import { describe, expect, it, vi } from 'vitest';
import { UnprocessableEntityError } from '@bike4mind/common';
import { ReactArtifactTranspileError, UnsupportedReactDependencyError } from '../services/publish/reactArtifactErrors';
import { PUBLISH_HOST } from '../services/publish/validateBundle';
import { createAppSourceRenderer, localizeBlessedScripts } from './appSourceRenderer';

const decoder = new TextDecoder();
const ENTRY = 'index.html';
const blessedOrigin = PUBLISH_HOST ? `https://${PUBLISH_HOST}` : '';

const reactPage = (srcs: string[]) =>
  `<!doctype html><html><head>${srcs.map(src => `<script src="${src}"></script>`).join('\n')}</head><body></body></html>`;

describe('createAppSourceRenderer - html', () => {
  const render = createAppSourceRenderer({
    buildReactBundle: () => Promise.reject(new Error('not used')),
    loadBlessedScript: () => Promise.reject(new Error('not used')),
  });

  it('serves a full document exactly as written', async () => {
    const source = '<!DOCTYPE html>\n<html lang="de"><body><p>Hallo</p></body></html>';
    const files = await render({ kind: 'html', source, title: 'T', entryPath: ENTRY });
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ path: ENTRY, contentType: 'text/html; charset=utf-8' });
    expect(decoder.decode(files[0]!.bytes)).toBe(source);
  });

  it('wraps a fragment in a minimal document with the escaped title', async () => {
    const [entry] = await render({ kind: 'html', source: '<p>hi</p>', title: '<b>"A&B"</b>', entryPath: ENTRY });
    const html = decoder.decode(entry!.bytes);
    expect(html).toMatch(/^<!doctype html>/);
    expect(html).toContain('<title>&#60;b&#62;&#34;A&#38;B&#34;&#60;/b&#62;</title>');
    expect(html).toContain('<p>hi</p>');
  });
});

describe('createAppSourceRenderer - react', () => {
  it('carries each blessed runtime script inside the bundle and points the page at it', async () => {
    const loadBlessedScript = vi.fn(async (path: string) => new TextEncoder().encode(`/* ${path} */`));
    const render = createAppSourceRenderer({
      buildReactBundle: async () => ({
        indexHtml: reactPage([
          `${blessedOrigin}/static/lib/react@18.x.js`,
          `${blessedOrigin}/static/lib/recharts@2.x.js`,
        ]),
      }),
      loadBlessedScript,
    });

    const files = await render({ kind: 'react', source: 'x', title: 'T', entryPath: ENTRY });

    expect(files.map(file => file.path)).toEqual([ENTRY, 'static/lib/react@18.x.js', 'static/lib/recharts@2.x.js']);
    const html = decoder.decode(files[0]!.bytes);
    expect(html).toContain('<script src="static/lib/react@18.x.js"></script>');
    expect(html).not.toContain('https://');
    expect(decoder.decode(files[1]!.bytes)).toBe('/* /static/lib/react@18.x.js */');
    expect(files[1]!.contentType).toBe('text/javascript; charset=utf-8');
  });

  it.each([
    ['an unsupported dependency', new UnsupportedReactDependencyError('three')],
    ['a transpile failure', new ReactArtifactTranspileError('Unexpected token')],
  ])('answers 422 for %s', async (_name, error) => {
    const render = createAppSourceRenderer({ buildReactBundle: () => Promise.reject(error) });
    await expect(render({ kind: 'react', source: 'x', title: 'T', entryPath: ENTRY })).rejects.toThrow(
      UnprocessableEntityError
    );
  });

  it('lets an infrastructure failure through unchanged (a 500)', async () => {
    const failure = new Error('React artifact transpiler invocation failed');
    const render = createAppSourceRenderer({ buildReactBundle: () => Promise.reject(failure) });
    await expect(render({ kind: 'react', source: 'x', title: 'T', entryPath: ENTRY })).rejects.toBe(failure);
  });
});

describe('localizeBlessedScripts', () => {
  it('accepts a root-relative blessed path and de-duplicates', () => {
    const { html, blessedPaths } = localizeBlessedScripts(
      reactPage(['/static/lib/react@18.x.js', '/static/lib/react@18.x.js'])
    );
    expect(blessedPaths).toEqual(['/static/lib/react@18.x.js']);
    expect(html.match(/src="static\/lib\/react@18\.x\.js"/g)).toHaveLength(2);
  });

  it.each(['https://cdn.example.com/react.js', '/static/lib/evil.js', '//evil.example/static/lib/react@18.x.js'])(
    'refuses a script outside the blessed set: %s',
    src => {
      expect(() => localizeBlessedScripts(reactPage([src]))).toThrow('outside the blessed set');
    }
  );

  it.each([
    '<script type="module" src="/static/lib/react@18.x.js"></script>',
    "<script src='https://example.test/x.js' defer></script>",
  ])('refuses a script tag it cannot localize instead of leaving it to fail offline: %s', tag => {
    expect(() => localizeBlessedScripts(`<!doctype html><html><body>${tag}</body></html>`)).toThrow('cannot localize');
  });
});
