import { ProductBrandFrontmatterSchema, type ProductBrandFrontmatter } from '@bike4mind/common';
import { emptyRunScratch, type MarketingGrant } from './grant';

export const TEST_APP_URL = 'http://localhost:4100';

export function testBrand(
  overrides: Partial<Record<keyof ProductBrandFrontmatter, unknown>> = {}
): ProductBrandFrontmatter {
  return ProductBrandFrontmatterSchema.parse({
    name: 'Acme Notes',
    tagline: 'Notes that keep up',
    url: 'https://acme-notes.example.com',
    audience: 'Busy teams',
    tone: 'Friendly',
    voice: { voiceId: 'voice_test_1' },
    colors: { primary: '#112233' },
    typography: { headline: 'Inter' },
    logo: 'public/logo.svg',
    features: [{ name: 'Search', oneLiner: 'Find any note' }],
    run: { start: 'pnpm dev', url: TEST_APP_URL },
    login: { kind: 'none' },
    seed: { command: 'pnpm seed:demo' },
    ...overrides,
  });
}

/** A grant for session `session-1` on `root`, writing into `runFolder`. */
export function testGrant(root: string, runFolder: string, overrides: Partial<MarketingGrant> = {}): MarketingGrant {
  return {
    sessionId: 'session-1',
    productId: 'a1b2c3d4e5f6',
    productName: 'Acme Notes',
    runId: 'run-1',
    root,
    runFolder,
    brand: testBrand(),
    commands: { start: 'pnpm dev', seed: 'pnpm seed:demo', toolchain: [] },
    counters: { boots: 0, captures: 0, voice: 0, renders: 0, music: 0 },
    state: emptyRunScratch(),
    ...overrides,
  };
}
