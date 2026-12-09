import { describe, expect, it } from 'vitest';
import type { PublicEcosystemProduct } from '@bike4mind/common/status';
import {
  componentNamesOf,
  productUnfurlDescription,
  productUnfurlTitle,
  renderProductUnfurlHtml,
} from './productUnfurl';
import { productUnfurlFiles, type StatusPageConfig } from './snapshot';
import { serializePublicFile, type PublicFile } from './publish/types';

const GENERATED_AT = '2026-07-01T12:00:00.000Z';
const NOW = Date.parse(GENERATED_AT);
const productFile = (product: Partial<PublicEcosystemProduct['product']> = {}) =>
  ({
    generatedAt: GENERATED_AT,
    hardStaleAfterSeconds: 900,
    product: { slug: 'example-app', name: 'Example App', state: 'degraded', dependsOn: [], sites: [], ...product },
  }) as unknown as PublicEcosystemProduct;
const names = new Map([
  ['chat', 'Chat and AI responses'],
  ['api', 'Public API'],
]);

describe('productUnfurlDescription', () => {
  it('states the product state and names its public dependencies, skipping unknown slugs', () => {
    const file = productFile({ dependsOn: ['chat', 'gone', 'api'] });
    expect(productUnfurlTitle(file)).toBe('Example App status');
    expect(productUnfurlDescription(file, names, NOW)).toBe(
      'Degraded performance. Depends on: Chat and AI responses, Public API.'
    );
  });

  it('omits the dependency sentence when none is public', () => {
    expect(productUnfurlDescription(productFile({ dependsOn: ['gone'] }), names, NOW)).toBe('Degraded performance.');
  });

  it('reads unknown once the file is past its hard-stale threshold', () => {
    expect(productUnfurlDescription(productFile(), names, NOW + 900_000)).toBe('Degraded performance.');
    expect(productUnfurlDescription(productFile(), names, NOW + 901_000)).toBe('Unknown.');
  });

  it('caps the description at 200 characters', () => {
    const many = new Map(Array.from({ length: 20 }, (_, i) => [`dep-${i}`, `Dependency number ${i}`] as const));
    const description = productUnfurlDescription(productFile({ dependsOn: [...many.keys()] }), many, NOW);
    expect(description).toHaveLength(200);
    expect(description.endsWith('...')).toBe(true);
  });

  it('maps child components too', () => {
    const summary = {
      components: [{ slug: 'ai', name: 'AI', children: [{ slug: 'chat', name: 'Chat' }] }],
    } as unknown as Parameters<typeof componentNamesOf>[0];
    expect([...componentNamesOf(summary)]).toEqual([
      ['ai', 'AI'],
      ['chat', 'Chat'],
    ]);
  });
});

describe('renderProductUnfurlHtml', () => {
  it('escapes every value so a product name cannot add markup or script', () => {
    const html = renderProductUnfurlHtml({
      title: `<script>alert(1)</script>"&' status`,
      description: '"><img src=x onerror=alert(1)>',
      url: 'https://status.example.com/products/example-app?"><script>',
      siteName: 'Example <b>Status</b>',
    });
    expect(html).not.toMatch(/<script|<img|<b>/);
    expect(html).toContain(
      '<meta property="og:title" content="&lt;script&gt;alert(1)&lt;/script&gt;&quot;&amp;&#39; status">'
    );
    expect(html).toContain('content="&quot;&gt;&lt;img src=x onerror=alert(1)&gt;"');
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
  });

  it('carries the preview tags, the canonical link and a refresh to the page', () => {
    const url = 'https://status.example.com/products/example-app';
    const html = renderProductUnfurlHtml({
      title: 'Example App status',
      description: 'Operational.',
      url,
      siteName: 'Example Status',
    });
    for (const tag of [
      '<meta property="og:title" content="Example App status">',
      '<meta name="twitter:title" content="Example App status">',
      '<meta property="og:description" content="Operational.">',
      '<meta property="og:site_name" content="Example Status">',
      `<meta property="og:url" content="${url}">`,
      `<link rel="canonical" href="${url}">`,
      `<meta http-equiv="refresh" content="0; url=${url}">`,
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'">`,
    ]) {
      expect(html).toContain(tag);
    }
  });
});

describe('productUnfurlFiles', () => {
  const summary = {
    page: { title: 'Example Status' },
    components: [{ slug: 'chat', name: 'Chat and AI responses', children: [] }],
  } as unknown as Parameters<typeof productUnfurlFiles>[1];
  const page = { statusPageUrl: 'https://status.example.com/' } as StatusPageConfig;

  it('writes one serializable stub per product file, linking the site page', () => {
    const files = [
      {
        kind: 'ecosystemProduct',
        key: 'ecosystem/products/example-app.json',
        data: productFile({ dependsOn: ['chat'] }),
      },
      { kind: 'ecosystemIndex', key: 'ecosystem/index.json', data: {} },
    ] as unknown as PublicFile[];
    const out = productUnfurlFiles(files, summary, page);
    expect(out.map(file => [file.kind, file.key])).toEqual([['ecosystemUnfurl', 'ecosystem/unfurl/example-app.html']]);
    const html = out[0]?.data as string;
    expect(html).toContain('<meta property="og:title" content="Example App status">');
    // Cached past the tick it was written in, so it names no state that could outlive the publisher.
    expect(html).toContain('content="Live status of Example App. Depends on: Chat and AI responses."');
    expect(html).not.toContain('Degraded');
    expect(html).toContain('<link rel="canonical" href="https://status.example.com/products/example-app">');
    expect(() => serializePublicFile(out[0] as PublicFile)).not.toThrow();
  });
});
