import { describe, expect, it } from 'vitest';
import type { PublicEcosystemProduct } from '@bike4mind/common/status';
import { productPreviewMetadata, type ProductPreviewSource } from './productPreviewMetadata';

const GENERATED_AT = '2026-11-23T19:30:00.000Z';
const NOW = Date.parse(GENERATED_AT);

const source = (overrides: Partial<ProductPreviewSource> = {}): ProductPreviewSource => ({
  file: {
    generatedAt: GENERATED_AT,
    hardStaleAfterSeconds: 900,
    product: { slug: 'example-app', name: 'Example App', state: 'partial_outage', dependsOn: ['chat'], sites: [] },
  } as unknown as PublicEcosystemProduct,
  page: { title: 'Example Status', appUrl: 'https://app.example.com/' },
  componentNames: new Map([['chat', 'Chat and AI responses']]),
  ...overrides,
});

describe('productPreviewMetadata', () => {
  it('titles the preview "<name> status" and describes the state and dependencies', () => {
    const meta = productPreviewMetadata(source(), NOW);
    const description = 'Partial outage. Depends on: Chat and AI responses.';
    expect(meta.description).toBe(description);
    expect(meta.openGraph).toEqual({
      type: 'website',
      title: 'Example App status',
      description,
      siteName: 'Example Status',
      url: 'https://app.example.com/status/products/example-app',
    });
    expect(meta.twitter).toEqual({ card: 'summary', title: 'Example App status', description });
    expect(meta.alternates).toEqual({ canonical: 'https://app.example.com/status/products/example-app' });
    expect(meta).not.toHaveProperty('title');
  });

  it('says unknown once the product file is past its hard-stale threshold', () => {
    expect(productPreviewMetadata(source(), NOW + 901_000).description).toBe(
      'Unknown. Depends on: Chat and AI responses.'
    );
  });

  it('omits the URL and canonical link when the app URL is not http(s)', () => {
    const meta = productPreviewMetadata(
      source({ page: { title: 'Example Status', appUrl: 'javascript:alert(1)' } }),
      NOW
    );
    expect(meta.openGraph).not.toHaveProperty('url');
    expect(meta).not.toHaveProperty('alternates');
  });
});
