import { describe, expect, it } from 'vitest';
import { DISPLAY_STATES, type PublicEcosystemProduct } from '@bike4mind/common/status';
import { badgeStateFor, renderStatusBadge, renderUnknownBadge } from './badge';

const GENERATED_AT = '2026-07-01T12:00:00.000Z';
const productFile = (overrides: Partial<PublicEcosystemProduct> = {}) =>
  ({
    generatedAt: GENERATED_AT,
    hardStaleAfterSeconds: 900,
    product: { slug: 'example-app', name: 'Example App', state: 'degraded', dependsOn: [], sites: [] },
    ...overrides,
  }) as unknown as PublicEcosystemProduct;
const at = (seconds: number) => Date.parse(GENERATED_AT) + seconds * 1000;

describe('renderStatusBadge', () => {
  it('escapes a label carrying markup so the SVG gains no element', () => {
    const svg = renderStatusBadge({ label: `<script>alert(1)</script>&"'`, state: 'operational' });
    expect(svg).not.toContain('<script');
    expect(svg).toContain('&lt;script&gt;alert(1)&lt;/script&gt;&amp;&quot;&apos;');
    expect(svg.match(/<text /g)).toHaveLength(2);
  });

  it('caps a long name at 40 characters', () => {
    const svg = renderStatusBadge({ label: 'x'.repeat(200), state: 'operational' });
    expect(svg).toContain(`>${'x'.repeat(37)}...</text>`);
    expect(svg).not.toContain('x'.repeat(38));
  });

  it.each(DISPLAY_STATES)('renders the %s state as an accessible image', state => {
    const svg = renderStatusBadge({ label: 'Example App', state });
    expect(svg.startsWith('<svg ')).toBe(true);
    expect(svg).toContain('role="img"');
    expect(svg).toContain(`<title>Example App: ${state.replace('_', ' ')}</title>`);
  });

  it('renders the unknown badge with a generic label', () => {
    expect(renderUnknownBadge()).toContain('<title>status: unknown</title>');
  });
});

describe('badgeStateFor', () => {
  it('keeps the product state through the hard-stale threshold, inclusive', () => {
    expect(badgeStateFor(productFile(), at(0))).toBe('degraded');
    expect(badgeStateFor(productFile(), at(900))).toBe('degraded');
  });

  it('reads unknown one second past the threshold', () => {
    expect(badgeStateFor(productFile(), at(901))).toBe('unknown');
  });

  it('honors a threshold from the file and falls back to the default when it is absent', () => {
    expect(badgeStateFor(productFile({ hardStaleAfterSeconds: 300 }), at(301))).toBe('unknown');
    const legacy = productFile({ hardStaleAfterSeconds: undefined as unknown as number });
    expect(badgeStateFor(legacy, at(900))).toBe('degraded');
    expect(badgeStateFor(legacy, at(901))).toBe('unknown');
  });

  it('reads unknown when the timestamp does not parse', () => {
    expect(badgeStateFor(productFile({ generatedAt: 'not-a-date' }), at(0))).toBe('unknown');
  });
});
