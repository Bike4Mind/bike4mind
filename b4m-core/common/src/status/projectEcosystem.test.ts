import { describe, expect, it } from 'vitest';
import {
  NOW,
  SENTINEL_PREFIX,
  collectSentinelStrings,
  fillFromSchema,
  makeRichInput,
  minutesAgo,
} from './__fixtures__/statusFixtures';
import { StatusProjectionError, projectPublicSnapshot } from './project';
import { projectEcosystem, type EcosystemProjectionInput } from './projectEcosystem';
import { PUBLIC_SNAPSHOT_KEY_PATHS, collectPublicSnapshotKeyPaths, collectSchemaKeyPaths } from './publicKeyPaths';
import {
  ECOSYSTEM_INDEX_FILE,
  ecosystemProductFile,
  type StatusProductDoc,
  type StatusProductRuntime,
} from './registry';
import { StatusProductAdminSchema } from './schemas.admin';
import {
  ECOSYSTEM_KEY_PATHS,
  LenientPublicEcosystemIndexSchema,
  LenientPublicEcosystemProductSchema,
  PublicEcosystemIndexSchema,
  PublicEcosystemProductSchema,
  STRICT_ECOSYSTEM_SCHEMAS,
} from './schemas.ecosystem';
import { PUBLIC_FILE_KINDS } from './schemas.public';
import { STATUS_HARD_STALE_AFTER_SECONDS, STATUS_STALE_AFTER_SECONDS } from './types';

function makeProduct(overrides: Partial<StatusProductDoc> = {}): StatusProductDoc {
  return {
    key: 'example-app',
    publicSlug: 'example-app',
    name: 'Example App',
    description: 'A product built on the platform.',
    homepageUrl: 'https://app.example.org',
    order: 1,
    lifecycle: 'published',
    hosting: 'external',
    monitoring: 'contract',
    dependsOn: ['chat', 'sign-in'],
    sites: [
      {
        key: 'example-app-web',
        publicSlug: 'web-app',
        name: 'Web app',
        url: 'https://app.example.org',
        order: 0,
        probeKeys: ['example-app.web'],
      },
      {
        key: 'example-app-api',
        publicSlug: 'public-api',
        name: 'Public API',
        url: 'https://api.example.org',
        order: 1,
        probeKeys: ['example-app.api'],
      },
    ],
    ownerIds: ['owner-1'],
    publishedAt: minutesAgo(1_000),
    version: 1,
    createdBy: 'admin-1',
    createdAt: minutesAgo(2_000),
    updatedAt: minutesAgo(1_000),
    ...overrides,
  };
}

const hubComponents = [
  { key: 'chat', publicSlug: 'chat' },
  { key: 'sign-in', publicSlug: 'sign-in' },
];

function makeInput(overrides: Partial<EcosystemProjectionInput> = {}): EcosystemProjectionInput {
  return {
    now: NOW,
    seq: 48211,
    hubComponents,
    products: [
      {
        product: makeProduct(),
        automaticState: 'operational',
        siteStates: { 'example-app-web': 'operational', 'example-app-api': 'degraded' },
      },
      {
        product: makeProduct({ key: 'pending-app', publicSlug: 'pending-app', lifecycle: 'pending' }),
        automaticState: 'operational',
      },
      {
        product: makeProduct({ key: 'old-app', publicSlug: 'old-app', retiredAt: minutesAgo(10) }),
        automaticState: 'operational',
      },
    ],
    ...overrides,
  };
}

describe('projectEcosystem', () => {
  const projected = projectEcosystem(makeInput());

  it('projects a registry fixture to an index and product summary that pass the strict schemas', () => {
    expect(PublicEcosystemIndexSchema.safeParse(projected.index).success).toBe(true);
    expect(Object.keys(projected.products)).toEqual(['example-app']);
    const summary = projected.products['example-app'];
    expect(PublicEcosystemProductSchema.safeParse(summary).success).toBe(true);
    expect(projected.dropped).toEqual([]);
    expect(projected.index.products).toEqual([
      {
        slug: 'example-app',
        name: 'Example App',
        order: 1,
        state: 'operational',
        url: 'https://app.example.org',
        siteCount: 2,
      },
    ]);
    expect(summary.product.dependsOn).toEqual(['chat', 'sign-in']);
    expect(summary.product.sites.map(site => [site.slug, site.state])).toEqual([
      ['web-app', 'operational'],
      ['public-api', 'degraded'],
    ]);
  });

  it('stamps the default staleness thresholds on the index and every product file', () => {
    const thresholds = {
      staleAfterSeconds: STATUS_STALE_AFTER_SECONDS,
      hardStaleAfterSeconds: STATUS_HARD_STALE_AFTER_SECONDS,
    };
    expect(projected.index).toMatchObject(thresholds);
    expect(projected.products['example-app']).toMatchObject(thresholds);
  });

  it('stamps the thresholds it is given', () => {
    const custom = projectEcosystem({ ...makeInput(), staleAfterSeconds: 60, hardStaleAfterSeconds: 300 });
    expect(custom.index).toMatchObject({ staleAfterSeconds: 60, hardStaleAfterSeconds: 300 });
    expect(custom.products['example-app']).toMatchObject({ staleAfterSeconds: 60, hardStaleAfterSeconds: 300 });
  });

  it('requires positive integer thresholds in strict mode and accepts their absence in lenient mode', () => {
    const summary = projected.products['example-app'];
    for (const field of ['staleAfterSeconds', 'hardStaleAfterSeconds'] as const) {
      const { [field]: _omitted, ...missing } = summary;
      expect(PublicEcosystemProductSchema.safeParse(missing).success).toBe(false);
      expect(LenientPublicEcosystemProductSchema.safeParse(missing).success).toBe(true);
      for (const bad of [0, -1, 1.5]) {
        expect(PublicEcosystemProductSchema.safeParse({ ...summary, [field]: bad }).success).toBe(false);
        expect(PublicEcosystemIndexSchema.safeParse({ ...projected.index, [field]: bad }).success).toBe(false);
      }
      const { [field]: _indexOmitted, ...indexMissing } = projected.index;
      expect(PublicEcosystemIndexSchema.safeParse(indexMissing).success).toBe(false);
      expect(LenientPublicEcosystemIndexSchema.safeParse(indexMissing).success).toBe(true);
    }
  });

  it('lists only published, unretired products', () => {
    expect(projected.index.products.map(row => row.slug)).toEqual(['example-app']);
  });

  it('rejects an unknown key in either file', () => {
    expect(PublicEcosystemIndexSchema.safeParse({ ...projected.index, extra: 1 }).success).toBe(false);
    const summary = projected.products['example-app'];
    expect(
      PublicEcosystemProductSchema.safeParse({ ...summary, product: { ...summary.product, ownerIds: [] } }).success
    ).toBe(false);
    expect(LenientPublicEcosystemIndexSchema.safeParse({ ...projected.index, extra: 1 }).success).toBe(true);
  });

  it('reads a site with no state as unknown and leaves out retired sites and hidden dependencies', () => {
    const product = makeProduct({
      dependsOn: ['chat', 'internal-only'],
      sites: [
        ...makeProduct().sites,
        {
          key: 'gone',
          publicSlug: 'gone-site',
          name: 'Gone',
          url: 'https://gone.example.org',
          order: 2,
          probeKeys: [],
          retiredAt: minutesAgo(5),
        },
      ],
    });
    const result = projectEcosystem(makeInput({ products: [{ product, automaticState: 'major_outage' }] }));
    const summary = result.products['example-app'];
    expect(summary.product.state).toBe('major_outage');
    expect(summary.product.dependsOn).toEqual(['chat']);
    expect(summary.product.sites.map(site => site.state)).toEqual(['unknown', 'unknown']);
    expect(summary.product.sites.map(site => site.slug)).not.toContain('gone-site');
  });

  it('drops a duplicate product slug and an invalid site, and publishes the rest', () => {
    const result = projectEcosystem(
      makeInput({
        products: [
          { product: makeProduct(), automaticState: 'operational' },
          { product: makeProduct({ key: 'copy', order: 5 }), automaticState: 'operational' },
          {
            product: makeProduct({
              key: 'bad-site',
              publicSlug: 'bad-site',
              order: 6,
              sites: [
                {
                  key: 's1',
                  publicSlug: 'plain-http',
                  name: 'Plain',
                  url: 'http://plain.example.org',
                  order: 0,
                  probeKeys: [],
                },
              ],
            }),
            automaticState: 'operational',
          },
          {
            product: makeProduct({ key: 'bad-name', publicSlug: 'bad-name', order: 7, name: '' }),
            automaticState: 'operational',
          },
        ],
      })
    );
    expect(Object.keys(result.products).sort()).toEqual(['bad-site', 'example-app']);
    expect(result.products['bad-site'].product.sites).toEqual([]);
    expect(result.dropped).toEqual([
      { file: 'product', ref: 'copy', reason: 'duplicate_slug' },
      { file: 'product', ref: 'bad-site/s1', reason: 'site_url_invalid' },
      { file: 'product', ref: 'bad-name', reason: 'schema_invalid' },
    ]);
  });

  it('reads a site keyed like an Object.prototype member as unknown when it has no state', () => {
    const product = makeProduct({
      sites: [
        {
          key: 'toString',
          publicSlug: 'web-app',
          name: 'Web app',
          url: 'https://app.example.org',
          order: 0,
          probeKeys: [],
        },
      ],
    });
    const result = projectEcosystem(
      makeInput({ products: [{ product, automaticState: 'operational', siteStates: {} }] })
    );
    expect(result.dropped).toEqual([]);
    expect(result.products['example-app'].product.sites.map(site => site.state)).toEqual(['unknown']);
  });

  it('publishes child checks by name and state only, sorted, leaving out bad and repeated names', () => {
    const checks = [
      { name: 'queue', state: 'degraded', message: 'internal detail', critical: true },
      { name: 'api', state: 'major_outage' },
      { name: 'Bad Name', state: 'operational' },
      { name: 'api', state: 'operational' },
    ] as unknown as StatusProductRuntime['checks'];
    const result = projectEcosystem(
      makeInput({ products: [{ product: makeProduct(), automaticState: 'major_outage', checks }] })
    );
    const summary = result.products['example-app'];
    expect(summary.product.checks).toEqual([
      { name: 'api', state: 'major_outage' },
      { name: 'queue', state: 'degraded' },
    ]);
    expect(JSON.stringify(summary)).not.toContain('internal detail');
    expect(result.dropped).toEqual([]);
    expect(projected.products['example-app'].product.checks).toEqual([]);
  });

  it('requires checks in the strict schema and reads an older file without them as none', () => {
    const summary = projected.products['example-app'];
    const { checks: _checks, ...older } = summary.product;
    expect(PublicEcosystemProductSchema.safeParse({ ...summary, product: older }).success).toBe(false);
    const lenient = LenientPublicEcosystemProductSchema.safeParse({ ...summary, product: older });
    expect(lenient.success && lenient.data.product.checks).toEqual([]);
  });

  it('throws on an invalid now', () => {
    expect(() => projectEcosystem(makeInput({ now: new Date('nope') }))).toThrow(StatusProjectionError);
  });

  it('names files under the ecosystem prefix', () => {
    expect(ECOSYSTEM_INDEX_FILE).toBe('ecosystem/index.json');
    expect(ecosystemProductFile('example-app')).toBe('ecosystem/products/example-app.json');
  });
});

describe('value-level sentinel', () => {
  const filled = fillFromSchema(StatusProductAdminSchema) as StatusProductDoc;
  const sentinelProduct: StatusProductDoc = {
    ...filled,
    publicSlug: 'example-app',
    name: 'Example App',
    description: 'A product built on the platform.',
    homepageUrl: 'https://app.example.org',
    lifecycle: 'published',
    retiredAt: undefined,
    dependsOn: [...filled.dependsOn, 'chat'],
    sites: filled.sites.map(site => ({
      ...site,
      publicSlug: 'web-app',
      name: 'Web app',
      url: 'https://app.example.org',
      retiredAt: undefined,
    })),
  };
  const result = projectEcosystem(
    makeInput({ products: [{ product: sentinelProduct, automaticState: 'operational' }] })
  );
  const serialized = JSON.stringify([result.index, result.products]);

  it('fills every admin-only field with a sentinel, generated from the admin schema', () => {
    const sentinels = collectSentinelStrings(sentinelProduct);
    for (const path of [
      'key',
      'egress.checkUrl',
      'egress.allowedHosts[]',
      'ownerIds[]',
      'internalNotes',
      'contactEmail',
      'sites[].key',
      'sites[].probeKeys[]',
      'createdBy',
    ]) {
      expect(
        sentinels.some(value => value === `${SENTINEL_PREFIX}${path}`),
        path
      ).toBe(true);
    }
  });

  it('keeps every sentinel string out of both published files', () => {
    expect(result.products['example-app']).toBeDefined();
    expect(result.dropped).toEqual([]);
    expect(serialized).not.toContain(SENTINEL_PREFIX);
  });
});

describe('ECOSYSTEM_KEY_PATHS', () => {
  it('equals every key path of the strict ecosystem schemas', () => {
    const all = (Object.keys(STRICT_ECOSYSTEM_SCHEMAS) as (keyof typeof STRICT_ECOSYSTEM_SCHEMAS)[])
      .flatMap(kind => collectSchemaKeyPaths(STRICT_ECOSYSTEM_SCHEMAS[kind], kind))
      .sort();
    expect([...ECOSYSTEM_KEY_PATHS]).toEqual(all);
  });

  it('names no internal identifier', () => {
    const joined = ECOSYSTEM_KEY_PATHS.join('\n');
    for (const forbidden of [
      'key',
      'egress',
      'owner',
      'internalNotes',
      'contact',
      'probeKeys',
      'lifecycle',
      'hosting',
      'createdBy',
    ]) {
      expect(joined.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
  });
});

describe('hub files', () => {
  it('are unchanged: no ecosystem file kind or key path joins the hub snapshot', () => {
    expect(PUBLIC_FILE_KINDS).not.toContain('ecosystem' as never);
    expect([...PUBLIC_SNAPSHOT_KEY_PATHS]).toEqual(collectPublicSnapshotKeyPaths());
    expect(PUBLIC_SNAPSHOT_KEY_PATHS.some(path => /ecosystem|product/i.test(path))).toBe(false);
  });

  it('project the same summary whatever the registry holds', () => {
    const before = projectPublicSnapshot(makeRichInput());
    projectEcosystem(makeInput());
    const after = projectPublicSnapshot(makeRichInput());
    expect(JSON.stringify(after.summary)).toBe(JSON.stringify(before.summary));
  });
});
