import { describe, expect, it } from 'vitest';
import type { StatusProductDoc } from '@bike4mind/common/status';
import { NOW, runtimeOf } from './__fixtures__/projectionInput';
import {
  buildEcosystemFiles,
  buildProductRuntimes,
  deriveProductState,
  productDraftStates,
  productIntervalEntries,
  productIntervalKey,
  planEcosystemDeletes,
} from './ecosystem';
import { serializePublicFile } from './publish/types';

const product = (overrides: Partial<StatusProductDoc> = {}): StatusProductDoc => ({
  key: 'example-app',
  publicSlug: 'example-app',
  name: 'Example App',
  order: 1,
  lifecycle: 'published',
  hosting: 'hub',
  monitoring: 'derived',
  dependsOn: ['chat', 'web-app'],
  sites: [{ key: 'web', publicSlug: 'web-site', name: 'Web', url: 'https://app.example.org', order: 0, probeKeys: [] }],
  ownerIds: ['owner-1'],
  createdBy: 'admin-1',
  createdAt: NOW,
  updatedAt: NOW,
  ...overrides,
});

const pinned = (key: string, automatic: 'operational' | 'major_outage', pin: 'operational' | 'major_outage') => ({
  ...runtimeOf(key, automatic),
  activePin: pin,
});

describe('deriveProductState', () => {
  it('takes the worst dependency state', () => {
    const state = deriveProductState(product(), [runtimeOf('chat', 'major_outage'), runtimeOf('web-app')]);
    expect(state).toEqual({ automaticState: 'major_outage', displayedState: 'major_outage' });
  });

  it('shows a pin but keeps the raw state for history', () => {
    const state = deriveProductState(product(), [pinned('chat', 'operational', 'major_outage'), runtimeOf('web-app')]);
    expect(state).toEqual({ automaticState: 'operational', displayedState: 'major_outage' });
  });

  it('reads unknown when no dependency is known', () => {
    expect(deriveProductState(product({ dependsOn: ['gone'] }), [runtimeOf('chat')])).toEqual({
      automaticState: 'unknown',
      displayedState: 'unknown',
    });
  });

  it('is null for an external or non-derived product', () => {
    expect(deriveProductState(product({ hosting: 'external' }), [runtimeOf('chat')])).toBeNull();
    expect(deriveProductState(product({ monitoring: 'manual' }), [runtimeOf('chat')])).toBeNull();
  });
});

describe('buildProductRuntimes', () => {
  it('gives derived sites the product state and other modes their fallback', () => {
    const [derived, manual, contract] = buildProductRuntimes(
      [product(), product({ key: 'm', monitoring: 'manual' }), product({ key: 'c', monitoring: 'contract' })],
      [runtimeOf('chat', 'partial_outage')]
    );
    expect(derived).toMatchObject({ automaticState: 'partial_outage', siteStates: { web: 'partial_outage' } });
    expect(manual.automaticState).toBe('operational');
    expect(contract.automaticState).toBe('unknown');
  });

  it('gives a probed product and its sites the probe state and carries its child checks', () => {
    const checks = [{ name: 'api', state: 'major_outage' as const }];
    const probe = { state: 'major_outage' as const, lastChangeAt: NOW, lastResultAt: NOW, checks };
    const [contract, alias] = buildProductRuntimes(
      [
        { ...product({ key: 'c', hosting: 'external', monitoring: 'contract' }), probe },
        { ...product({ key: 'a', hosting: 'external', monitoring: 'alias' }), probe: { ...probe, checks: undefined } },
      ],
      []
    );
    expect(contract).toMatchObject({ automaticState: 'major_outage', siteStates: { web: 'major_outage' }, checks });
    expect(alias).toMatchObject({ automaticState: 'major_outage', checks: [] });
  });
});

describe('productDraftStates', () => {
  it('lists probed contract and static products with a probe state, never alias, derived or unlisted ones', () => {
    const view = { state: 'major_outage' as const, lastChangeAt: NOW, lastResultAt: NOW };
    const views = new Map(['c', 's', 'a', 'd', 'p', 'n'].map(key => [key, view]));
    const rows = productDraftStates(
      [
        product({ key: 'c', name: 'C', monitoring: 'contract' }),
        product({ key: 's', name: 'S', monitoring: 'static' }),
        product({ key: 'a', monitoring: 'alias' }),
        product({ key: 'd' }),
        product({ key: 'p', monitoring: 'contract', lifecycle: 'pending' }),
        product({ key: 'x', monitoring: 'contract' }),
      ],
      views
    );
    expect(rows).toEqual([
      { key: 'c', name: 'C', state: 'major_outage' },
      { key: 's', name: 'S', state: 'major_outage' },
    ]);
  });
});

describe('productIntervalEntries', () => {
  it('records listed derived products under their own key from the raw state', () => {
    const entries = productIntervalEntries(
      [product(), product({ key: 'draft', lifecycle: 'pending' }), product({ key: 'old', retiredAt: NOW })],
      [pinned('chat', 'operational', 'major_outage')]
    );
    expect(entries).toEqual([
      { componentKey: productIntervalKey('example-app'), monitoring: 'probed', state: 'operational' },
    ]);
    expect(productIntervalKey('example-app')).toBe('product:example-app');
  });

  it('records probed products from their probe state and skips those never probed', () => {
    const views = new Map([['probed', { state: 'major_outage' as const, lastChangeAt: NOW, lastResultAt: NOW }]]);
    const entries = productIntervalEntries(
      [
        product({ key: 'probed', hosting: 'external', monitoring: 'contract' }),
        product({ key: 'fresh', hosting: 'external', monitoring: 'contract' }),
      ],
      [],
      views
    );
    expect(entries).toEqual([{ componentKey: 'product:probed', monitoring: 'probed', state: 'major_outage' }]);
  });
});

describe('buildEcosystemFiles', () => {
  it('writes product summaries then the index, each passing the strict parse', () => {
    const { files, warnings } = buildEcosystemFiles({
      now: NOW,
      seq: 3,
      products: [product()],
      components: [runtimeOf('chat', 'major_outage'), runtimeOf('web-app')],
    });
    expect(files.map(file => file.key)).toEqual(['ecosystem/products/example-app.json', 'ecosystem/index.json']);
    for (const file of files) expect(() => serializePublicFile(file)).not.toThrow();
    const summary = JSON.parse(serializePublicFile(files[0]).body);
    expect(summary.product).toMatchObject({ state: 'major_outage', dependsOn: ['chat', 'web-app'] });
    expect(warnings).toEqual([]);
  });

  it('names only public hub components as dependencies', () => {
    const { files } = buildEcosystemFiles({
      now: NOW,
      seq: 3,
      products: [product()],
      components: [runtimeOf('chat'), runtimeOf('web-app', 'operational', { visibility: 'admin' })],
    });
    expect(JSON.parse(serializePublicFile(files[0]).body).product.dependsOn).toEqual(['chat']);
  });

  it('stamps the hub thresholds it is given on every product file and the index', () => {
    const { files } = buildEcosystemFiles({
      now: NOW,
      seq: 3,
      products: [product()],
      components: [runtimeOf('chat')],
      staleness: { staleAfterSeconds: 120, hardStaleAfterSeconds: 600 },
    });
    for (const file of files) {
      expect(JSON.parse(serializePublicFile(file).body)).toMatchObject({
        staleAfterSeconds: 120,
        hardStaleAfterSeconds: 600,
      });
    }
  });
});

describe('planEcosystemDeletes', () => {
  const key = (slug: string) => `ecosystem/products/${slug}.json`;
  const activeFiles = () =>
    buildEcosystemFiles({
      now: NOW,
      seq: 3,
      products: [product({ publicSlug: 'active-app' })],
      components: [runtimeOf('chat'), runtimeOf('web-app')],
    }).files;

  it('deduplicates and sorts pending plus newly stale keys, canceling current product writes', () => {
    const pendingKeys = Object.freeze([key('old-app'), key('active-app')]);
    const staleKeys = Object.freeze([key('renamed-app'), key('old-app')]);
    expect(planEcosystemDeletes({ pendingKeys, staleKeys, files: activeFiles() })).toEqual([
      key('old-app'),
      key('renamed-app'),
    ]);
    expect(pendingKeys).toEqual([key('old-app'), key('active-app')]);
    expect(staleKeys).toEqual([key('renamed-app'), key('old-app')]);
  });

  it('plans feed deletes beside product deletes and cancels them for a product still written', () => {
    const feed = (slug: string, extension: string) => `ecosystem/products/${slug}.${extension}`;
    const pendingKeys = [feed('old-app', 'atom'), feed('active-app', 'atom'), feed('active-app', 'rss')];
    expect(planEcosystemDeletes({ pendingKeys, staleKeys: [feed('old-app', 'rss')], files: activeFiles() })).toEqual([
      feed('old-app', 'atom'),
      feed('old-app', 'rss'),
    ]);
  });

  it('plans badge deletes and cancels them for a product still written', () => {
    const badge = (slug: string) => `ecosystem/badges/${slug}.svg`;
    const pendingKeys = [badge('old-app'), badge('active-app')];
    expect(planEcosystemDeletes({ pendingKeys, staleKeys: [], files: activeFiles() })).toEqual([badge('old-app')]);
  });

  it('plans unfurl stub deletes and cancels them for a product still written', () => {
    const stub = (slug: string) => `ecosystem/unfurl/${slug}.html`;
    const pendingKeys = [stub('old-app'), stub('active-app')];
    expect(planEcosystemDeletes({ pendingKeys, staleKeys: [], files: activeFiles() })).toEqual([stub('old-app')]);
  });

  it('accepts empty legacy intent and an empty valid active set', () => {
    expect(planEcosystemDeletes({ pendingKeys: [], staleKeys: [], files: [] })).toEqual([]);
    expect(planEcosystemDeletes({ pendingKeys: [key('old-app')], staleKeys: [], files: [] })).toEqual([key('old-app')]);
  });

  it.each([
    '../summary.json',
    'summary.json',
    'ecosystem/index.json',
    'ecosystem/products/../old-app.json',
    'ecosystem/products/old-app.json?query=1',
    'ecosystem/products/old-app.xml',
    'ecosystem/products/../old-app.atom',
    'ecosystem/badges/_unknown.svg',
    'ecosystem/badges/../old-app.svg',
    'ecosystem/products/old-app.svg',
    'ecosystem/unfurl/../old-app.html',
    'ecosystem/unfurl/old-app.svg',
    '',
  ])('refuses out-of-contract pending or stale key %j', invalid => {
    expect(() => planEcosystemDeletes({ pendingKeys: [invalid], staleKeys: [], files: activeFiles() })).toThrow();
    expect(() => planEcosystemDeletes({ pendingKeys: [], staleKeys: [invalid], files: activeFiles() })).toThrow();
  });
});
