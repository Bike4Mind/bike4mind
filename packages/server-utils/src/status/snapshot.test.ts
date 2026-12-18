import { describe, expect, it, vi } from 'vitest';
import { projectPublicSnapshot, StatusProjectionError, type DisplayState } from '@bike4mind/common/status';
import { componentDoc, incidentDoc, NOW, PAGE, projectionInput, runtimeOf } from './__fixtures__/projectionInput';
import { badgeFiles, buildComponentRuntimes, buildSnapshot, buildStatusJson } from './snapshot';
import { PublishValidationError, serializePublicFile, type PublicFile } from './publish/types';

vi.mock('@bike4mind/common/status', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/common/status')>();
  return { ...actual, projectPublicSnapshot: vi.fn(actual.projectPublicSnapshot) };
});

const probe = (componentKey: string) => ({
  key: `${componentKey}.check`,
  componentKey,
  tier: 'public' as const,
  intervalSec: 60,
});
const state = (probeKey: string, value: DisplayState, ageSeconds = 0) => ({
  probeKey,
  state: value,
  lastResultAt: new Date(NOW.getTime() - ageSeconds * 1000),
});

describe('buildComponentRuntimes', () => {
  const components = [
    componentDoc('web-app'),
    componentDoc('files', { monitoring: 'manual', probeKeys: [] }),
    componentDoc('chat'),
  ];
  const probes = [probe('web-app'), probe('chat')];

  it('reads the automatic state from the probes and falls back by monitoring kind', () => {
    const runtimes = buildComponentRuntimes({
      components,
      probes,
      states: new Map([['web-app.check', state('web-app.check', 'major_outage')]]),
      overrides: [],
      now: NOW,
    });
    expect(runtimes.map(r => [r.component.key, r.automaticState])).toEqual([
      ['web-app', 'major_outage'],
      ['files', 'operational'],
      ['chat', 'unknown'],
    ]);
  });

  it('reads a probe with no recent result as unknown', () => {
    const [web] = buildComponentRuntimes({
      components,
      probes,
      states: new Map([['web-app.check', state('web-app.check', 'operational', 400)]]),
      overrides: [],
      now: NOW,
    });
    expect(web.automaticState).toBe('unknown');
  });

  it('applies the newest pin and the suppressions in force', () => {
    const runtimes = buildComponentRuntimes({
      components,
      probes,
      states: new Map(),
      overrides: [
        { componentKey: 'web-app', kind: 'pin', state: 'degraded', from: new Date(NOW.getTime() - 7_200_000) },
        { componentKey: 'web-app', kind: 'pin', state: 'operational', from: new Date(NOW.getTime() - 3_600_000) },
        { componentKey: 'chat', kind: 'suppress', from: new Date(NOW.getTime() - 3_600_000) },
      ],
      now: NOW,
    });
    expect(runtimes[0].activePin).toBe('operational');
    expect(runtimes[0].suppressed).toBe(false);
    expect(runtimes[2].suppressed).toBe(true);
    expect(runtimes[2].activePin).toBeNull();
  });
});

describe('buildStatusJson', () => {
  const summaryFor = (value: DisplayState) => {
    const built = buildSnapshot(projectionInput({ components: [runtimeOf('web-app', value)] }), [], PAGE);
    return built.projected.summary;
  };

  it.each([
    ['operational', 'none'],
    ['degraded', 'minor'],
    ['partial_outage', 'major'],
    ['major_outage', 'critical'],
  ] as const)('maps %s to %s', (overall, indicator) => {
    const json = buildStatusJson(summaryFor(overall), PAGE.statusPageUrl);
    expect(json.status.indicator).toBe(indicator);
    expect(json.page.url).toBe(PAGE.statusPageUrl);
  });

  it('never reports none while the state is unknown', () => {
    const json = buildStatusJson(summaryFor('unknown'), PAGE.statusPageUrl);
    expect(json.status.indicator).not.toBe('none');
  });
});

describe('buildSnapshot', () => {
  it('orders the files with incidents first and the summary and status last', () => {
    const built = buildSnapshot(
      projectionInput({ incidents: [incidentDoc(), incidentDoc({ publicId: 'bcdefghijk', title: 'Another issue' })] }),
      [],
      PAGE
    );
    const keys = built.batch.files.map(file => file.key);
    expect(keys).toEqual([
      'incidents/abcdefghij.json',
      'incidents/bcdefghijk.json',
      expect.stringMatching(/^archive\/\d{4}\.json$/),
      'incidents.json',
      'feed.atom',
      'feed.rss',
      'uptime.json',
      'summary.json',
      'status.json',
    ]);
  });

  it('builds the feeds against the status site, with permalinks to its incident pages', () => {
    const built = buildSnapshot(projectionInput({ incidents: [incidentDoc()] }), [], PAGE);
    const atom = built.batch.files.find(file => file.kind === 'feedAtom');
    const rss = built.batch.files.find(file => file.kind === 'feedRss');
    expect(atom?.data).toContain(
      '<link rel="self" type="application/atom+xml" href="https://status.example.com/data/v1/feed.atom"/>'
    );
    expect(atom?.data).toContain('https://status.example.com/incidents/abcdefghij');
    expect(rss?.data).toContain('https://status.example.com/data/v1/feed.rss');
  });

  it('asks for the object of each retracted incident that is no longer projected', () => {
    const built = buildSnapshot(projectionInput({ incidents: [incidentDoc()] }), ['abcdefghij', 'zzzzzzzzzz'], PAGE);
    expect(built.batch.deleteKeys).toEqual(['incidents/zzzzzzzzzz.json']);
  });

  it('writes only the summary and status for a summary scope', () => {
    const built = buildSnapshot(projectionInput({ incidents: [incidentDoc()] }), ['zzzzzzzzzz'], PAGE, {
      kind: 'summary',
    });
    expect(built.batch.files.map(file => file.key)).toEqual(['summary.json', 'status.json']);
    expect(built.batch.deleteKeys).toEqual([]);
  });

  it('writes only the named incidents and archives for a full scope, keeping the index and uptime', () => {
    const incidents = [incidentDoc(), incidentDoc({ publicId: 'bcdefghijk', title: 'Another issue' })];
    const built = buildSnapshot(projectionInput({ incidents }), [], PAGE, {
      kind: 'full',
      incidentIds: new Set(['bcdefghijk']),
      archiveYears: new Set(),
    });
    expect(built.batch.files.map(file => file.key)).toEqual([
      'incidents/bcdefghijk.json',
      'incidents.json',
      'feed.atom',
      'feed.rss',
      'uptime.json',
      'summary.json',
      'status.json',
    ]);
  });

  it('asks for the archive of a named year that has no incidents left and writes the ones that do', () => {
    const built = buildSnapshot(projectionInput({ incidents: [incidentDoc()] }), [], PAGE, {
      kind: 'full',
      incidentIds: new Set(),
      archiveYears: new Set(['2026', '2024']),
    });
    expect(built.batch.deleteKeys).toEqual(['archive/2024.json']);
    expect(built.batch.files.map(file => file.key)).toContain('archive/2026.json');
    expect(built.batch.files.map(file => file.key)).not.toContain('archive/2024.json');
  });

  it('keeps the stored archive of a year whose archive failed the strict parse', async () => {
    const actual = await vi.importActual<typeof import('@bike4mind/common/status')>('@bike4mind/common/status');
    vi.mocked(projectPublicSnapshot).mockImplementationOnce(input => {
      const projected = actual.projectPublicSnapshot(input);
      const { ['2026']: _failed, ...archives } = projected.archives;
      return {
        ...projected,
        archives,
        dropped: [...projected.dropped, { file: 'archive', ref: '2026', reason: 'schema' }],
      };
    });
    const built = buildSnapshot(projectionInput({ incidents: [incidentDoc()] }), [], PAGE, {
      kind: 'full',
      incidentIds: new Set(),
      archiveYears: new Set(['2026', '2024']),
    });
    expect(built.batch.deleteKeys).toEqual(['archive/2024.json']);
    expect(built.batch.files.map(file => file.key)).not.toContain('archive/2026.json');
    expect(built.warnings).toContain('dropped_archive:2026:schema');
  });

  it('refuses a page address that is not an http or https url', () => {
    expect(() => buildSnapshot(projectionInput(), [], { ...PAGE, appUrl: 'javascript:alert(1)' })).toThrow(
      StatusProjectionError
    );
  });

  it('reports a dropped record as a warning and keeps the rest', () => {
    const built = buildSnapshot(
      projectionInput({
        components: [runtimeOf('web-app'), runtimeOf('bad-name', 'operational', { name: 'x'.repeat(200) })],
      }),
      [],
      PAGE
    );
    expect(built.projected.summary.components.map(c => c.slug)).toEqual(['web-app']);
    expect(built.warnings.some(w => w.startsWith('dropped_summary:bad-name'))).toBe(true);
    expect(built.batch.files.at(-1)?.key).toBe('status.json');
  });
});

describe('serializePublicFile', () => {
  const files = () => buildSnapshot(projectionInput({ incidents: [incidentDoc()] }), [], PAGE).batch.files;

  it('serializes every built file through the strict parse', () => {
    for (const file of files()) {
      const { body, etag } = serializePublicFile(file);
      if (file.kind === 'feedAtom' || file.kind === 'feedRss') expect(body).toBe(file.data);
      else expect(JSON.parse(body)).toEqual(file.data);
      expect(etag).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('refuses a file carrying a field the public schema does not name', () => {
    const summary = files().find(file => file.kind === 'summary')!;
    const tampered = { ...summary, data: { ...summary.data, internalNotes: ['hidden'] } } as unknown as typeof summary;
    expect(() => serializePublicFile(tampered)).toThrow(PublishValidationError);
  });

  it('keeps an incident etag across generations and changes the summary etag', () => {
    const first = files();
    const later = buildSnapshot(
      projectionInput({ incidents: [incidentDoc()], now: new Date(NOW.getTime() + 60_000), seq: 8 }),
      [],
      PAGE
    ).batch.files;
    const etag = (set: typeof first, kind: string) => serializePublicFile(set.find(file => file.kind === kind)!).etag;

    expect(etag(later, 'incident')).toBe(etag(first, 'incident'));
    expect(etag(later, 'summary')).not.toBe(etag(first, 'summary'));
  });
});

describe('badgeFiles', () => {
  const productOf = (hardStaleAfterSeconds?: number) =>
    ({
      kind: 'ecosystemProduct',
      key: 'ecosystem/products/example-app.json',
      data: {
        generatedAt: '2026-07-01T12:00:00.000Z',
        ...(hardStaleAfterSeconds === undefined ? {} : { hardStaleAfterSeconds }),
        product: { slug: 'example-app', name: 'Example App', state: 'operational', dependsOn: [], sites: [] },
      },
    }) as unknown as PublicFile;
  const badgeData = (file: PublicFile) => {
    const badge = badgeFiles([file]).find(out => out.kind === 'ecosystemBadge');
    return badge?.kind === 'ecosystemBadge' ? badge.data : undefined;
  };

  it("stamps each badge with its product file's hard-stale threshold, else the default", () => {
    expect(badgeData(productOf(600))).toMatchObject({
      generatedAt: '2026-07-01T12:00:00.000Z',
      hardStaleAfterSeconds: 600,
    });
    expect(badgeData(productOf())).toMatchObject({ hardStaleAfterSeconds: 900 });
  });
});
