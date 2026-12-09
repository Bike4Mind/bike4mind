// @vitest-environment jsdom
// The package compiles for Node; parsing the feeds back needs the DOM types.
/// <reference lib="dom" />
import { describe, expect, it } from 'vitest';
import type { PublicIncidentDetail } from '@bike4mind/common/status';
import type { PublicEcosystemProduct, PublicIncidentsIndex, PublicSummary } from '@bike4mind/common/status';
import {
  buildAtomFeed,
  buildFeedEntries,
  buildProductFeedInput,
  buildRssFeed,
  FEED_MAX_ENTRIES,
  FEED_MAX_INCIDENTS,
  feedIncidentIds,
  feedIncidentIdsFor,
  type FeedInput,
} from './feeds';

const policy = { linkHosts: ['docs.example.com'], supportEmail: null };
const SITE = 'https://app.example.com/status';
const link = (n: number) => `${SITE}/incidents/a${String(n).padStart(9, '0')}`;

const detail = (
  n: number,
  updates: { id?: string; at?: string; status?: string; body?: string }[] = [{}],
  postmortem: PublicIncidentDetail['postmortem'] = null,
  title = `Incident ${n}`
): PublicIncidentDetail =>
  ({
    schemaVersion: 1,
    generatedAt: '2026-11-23T19:40:00Z',
    incident: {
      id: `a${String(n).padStart(9, '0')}`,
      kind: 'incident',
      title,
      status: 'resolved',
      impact: 'major',
      components: [{ slug: 'chat', impact: 'partial_outage' }],
      startedAt: '2026-11-23T19:00:00Z',
      resolvedAt: null,
      scheduledStartAt: null,
      scheduledEndAt: null,
      completedEarlyAt: null,
      updatedAt: '2026-11-23T19:30:00Z',
      updateCount: updates.length,
      updates: updates.map((u, i) => ({
        id: u.id ?? `u${String(i).padStart(7, '0')}`,
        at: u.at ?? `2026-11-23T19:${String((n + i) % 60).padStart(2, '0')}:00Z`,
        status: u.status ?? 'investigating',
        body: u.body ?? 'We are looking into it.',
        edited: false,
        truncated: false,
      })),
    },
    postmortem,
  }) as PublicIncidentDetail;

const input = (details: PublicIncidentDetail[], extra: Partial<FeedInput> = {}): FeedInput => ({
  title: 'Example Status',
  siteUrl: 'https://app.example.com/status',
  feedUrl: 'https://app.example.com/api/status/feed.atom',
  updatedAt: '2026-11-23T19:40:07Z',
  entries: buildFeedEntries(details, policy, SITE),
  ...extra,
});

const parseXml = (body: string) => {
  const parsed = new DOMParser().parseFromString(body, 'application/xml');
  if (parsed.querySelector('parsererror')) throw new Error('Feed is not well-formed XML');
  return parsed;
};

const hostile = detail(
  1,
  [{ body: 'Text with <script>alert(1)</script> & **bold** \u0000 \u0008 \ud800 end' }],
  null,
  'A <script>alert(1)</script> & "quotes" \u0000 end'
);

describe('buildFeedEntries', () => {
  it('makes one entry per update with the id, title and html the format names', () => {
    const entries = buildFeedEntries(
      [
        detail(7, [
          { id: 'u0000001', at: '2026-11-23T19:07:00Z', status: 'investigating', body: 'Looking.' },
          { id: 'u0000002', at: '2026-11-23T19:20:00Z', status: 'resolved', body: 'Fixed **now**.' },
        ]),
      ],
      policy,
      SITE
    );
    expect(entries.map(entry => entry.id)).toEqual([`${link(7)}#u0000002`, `${link(7)}#u0000001`]);
    expect(entries[0].title).toBe('[major] Incident 7: Resolved (2026-11-23 19:20 UTC)');
    expect(entries[0].html).toBe('<p>Fixed <strong>now</strong>.</p>');
  });

  it('adds a postmortem entry with its own id when one is attached', () => {
    const entries = buildFeedEntries(
      [
        detail(3, [{ id: 'u0000001', at: '2026-11-23T19:00:00Z' }], {
          url: 'https://docs.example.com/pm',
          body: 'Root cause.',
          publishedAt: '2026-11-24T10:00:00Z',
        }),
      ],
      policy,
      SITE
    );
    expect(entries.map(entry => entry.id)).toEqual([`${link(3)}#postmortem`, `${link(3)}#u0000001`]);
    expect(entries[0].title).toBe('[major] Incident 3: Postmortem (2026-11-24 10:00 UTC)');
    expect(entries[0].html).toContain('<p>Root cause.</p>');
    expect(entries[0].html).toContain('href="https://docs.example.com/pm"');
  });

  it('skips a postmortem that is not published', () => {
    const entries = buildFeedEntries(
      [detail(3, [{}], { url: 'https://docs.example.com/pm', body: null, publishedAt: null })],
      policy,
      SITE
    );
    expect(entries).toHaveLength(1);
  });

  it.each([
    ['credentials', 'https://user:secret@docs.example.com/pm'],
    ['a port', 'https://docs.example.com:8443/pm'],
    ['a host off the allowlist', 'https://evil.example.net/pm'],
  ])('keeps the entry but drops a postmortem link with %s', (_name, url) => {
    const feed = input([detail(3, [{}], { url, body: 'Root cause.', publishedAt: '2026-11-24T10:00:00Z' })]);
    const entry = feed.entries[0];
    expect(entry.id).toBe(`${link(3)}#postmortem`);
    expect(entry.html).toBe('<p>Root cause.</p>');
    for (const xml of [buildAtomFeed(feed), buildRssFeed(feed)]) {
      expect(xml).toContain('Root cause.');
      expect(xml).not.toMatch(/secret|8443|evil\.example|user:/);
    }
  });

  it('omits the impact prefix when the impact is none and keeps it otherwise', () => {
    const maintenance = detail(5, [{ status: 'scheduled' }], null, 'Database upgrade');
    maintenance.incident.impact = 'none';
    const [maint] = buildFeedEntries([maintenance], policy, SITE);
    expect(maint.title).toMatch(/^Database upgrade: Scheduled \(/);
    const [normal] = buildFeedEntries([detail(6)], policy, SITE);
    expect(normal.title).toMatch(/^\[major\] Incident 6: Investigating \(/);
  });

  it('gives every entry a unique id that is the same on every rebuild', () => {
    const details = [
      detail(1, [{}, {}]),
      detail(2, [{}, {}], { url: null, body: 'x', publishedAt: '2026-11-25T00:00:00Z' }),
    ];
    const ids = buildFeedEntries(details, policy, SITE).map(entry => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(buildFeedEntries(details, policy, SITE).map(entry => entry.id)).toEqual(ids);
  });

  it('keeps only the newest 50 entries across incidents', () => {
    const entries = buildFeedEntries(
      Array.from({ length: 30 }, (_, n) => detail(n, [{}, {}])),
      policy,
      SITE
    );
    expect(entries).toHaveLength(FEED_MAX_ENTRIES);
    expect(entries.map(entry => entry.at)).toEqual([...entries.map(entry => entry.at)].sort().reverse());
  });
});

describe('buildAtomFeed', () => {
  it('is well-formed with entries, an empty feed and hostile text', () => {
    for (const details of [[], [detail(1), detail(2, [{}, {}])], [hostile]]) {
      const feed = input(details);
      const doc = parseXml(buildAtomFeed(feed));
      expect(doc.documentElement.localName).toBe('feed');
      expect(doc.getElementsByTagName('entry').length).toBe(feed.entries.length);
    }
  });

  it('uses an absolute URL for every entry id', () => {
    const doc = parseXml(
      buildAtomFeed(
        input([detail(1, [{}, {}]), detail(2, [{}], { url: null, body: 'x', publishedAt: '2026-11-25T00:00:00Z' })])
      )
    );
    const ids = Array.from(doc.getElementsByTagName('entry')).map(
      entry => entry.getElementsByTagName('id')[0].textContent ?? ''
    );
    expect(ids).toHaveLength(4);
    for (const id of ids) expect(() => new URL(id)).not.toThrow();
  });

  it('puts the update id, title, permalink and html content in each entry', () => {
    const doc = parseXml(buildAtomFeed(input([detail(7, [{ id: 'u0000001', at: '2026-11-23T19:07:00Z' }])])));
    const entry = doc.getElementsByTagName('entry')[0];
    expect(entry.getElementsByTagName('id')[0].textContent).toBe(`${link(7)}#u0000001`);
    expect(entry.getElementsByTagName('name')[0].textContent).toBe('Example Status');
    expect(entry.getElementsByTagName('link')[0].getAttribute('href')).toBe(
      'https://app.example.com/status/incidents/a000000007'
    );
    expect(entry.getElementsByTagName('title')[0].textContent).toBe(
      '[major] Incident 7: Investigating (2026-11-23 19:07 UTC)'
    );
    const content = entry.getElementsByTagName('content')[0];
    expect(content.getAttribute('type')).toBe('html');
    expect(content.textContent).toBe('<p>We are looking into it.</p>');
  });

  it('escapes update text and drops characters XML cannot carry', () => {
    const body = buildAtomFeed(input([hostile]));
    expect(body).not.toContain('<script>');
    expect(body).toContain('&lt;script&gt;');
    expect([...body].some(char => char.charCodeAt(0) < 9 || char === '\ud800')).toBe(false);
    const entry = parseXml(body).getElementsByTagName('entry')[0];
    expect(entry.getElementsByTagName('title')[0].textContent).toContain('A <script>alert(1)</script> & "quotes"');
    const html = entry.getElementsByTagName('content')[0].textContent ?? '';
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('<strong>bold</strong>');
  });

  it('produces the same bytes for the same data', () => {
    expect(buildAtomFeed(input([detail(1), detail(2)]))).toBe(buildAtomFeed(input([detail(2), detail(1)])));
  });
});

describe('buildRssFeed', () => {
  it('is well-formed with entries, an empty feed and hostile text', () => {
    for (const details of [[], [detail(1), detail(2)], [hostile]]) {
      const feed = input(details);
      const doc = parseXml(buildRssFeed(feed));
      expect(doc.documentElement.localName).toBe('rss');
      expect(doc.getElementsByTagName('item').length).toBe(feed.entries.length);
    }
  });

  it('gives each update its own non-permalink guid so readers show new updates', () => {
    const doc = parseXml(
      buildRssFeed(input([detail(7, [{ id: 'u0000001' }, { id: 'u0000002', at: '2026-11-23T19:30:00Z' }])]))
    );
    const guids = Array.from(doc.getElementsByTagName('guid'));
    expect(guids.map(guid => guid.textContent)).toEqual([`${link(7)}#u0000002`, `${link(7)}#u0000001`]);
    expect(guids.every(guid => guid.getAttribute('isPermaLink') === 'false')).toBe(true);
    const item = doc.getElementsByTagName('item')[0];
    expect(item.getElementsByTagName('pubDate')[0].textContent).toBe('Mon, 23 Nov 2026 19:30:00 GMT');
    expect(item.getElementsByTagName('link')[0].textContent).toBe(
      'https://app.example.com/status/incidents/a000000007'
    );
    expect(doc.getElementsByTagName('lastBuildDate')[0].textContent).toBe('Mon, 23 Nov 2026 19:40:07 GMT');
  });

  it('keeps only 50 items', () => {
    const doc = parseXml(buildRssFeed(input(Array.from({ length: 80 }, (_, n) => detail(n)))));
    expect(doc.getElementsByTagName('item')).toHaveLength(FEED_MAX_ENTRIES);
  });
});

describe('product feeds', () => {
  const row = (n: number, slug: string) => ({
    id: `a${String(n).padStart(9, '0')}`,
    components: [{ slug, impact: 'partial_outage' }],
    updatedAt: `2026-11-23T${String(10 + Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}:00Z`,
  });
  const index = (rows: ReturnType<typeof row>[]) =>
    ({ generatedAt: '2026-11-23T19:40:00Z', incidents: rows }) as unknown as PublicIncidentsIndex;
  const summary = { page: { linkHosts: ['docs.example.com'], supportEmail: null } } as unknown as PublicSummary;
  const product = (name: string, dependsOn: string[]) =>
    ({
      generatedAt: '2026-11-23T19:40:00Z',
      product: { slug: 'example-app', name, dependsOn },
    }) as unknown as PublicEcosystemProduct;

  it('keeps only incidents on the given components, filtering before the cap', () => {
    const busy = [...Array.from({ length: 30 }, (_, i) => row(100 + i, 'web-app')), row(1, 'chat'), row(2, 'sign-in')];
    expect(feedIncidentIds(index(busy))).not.toContain(row(1, 'chat').id);
    expect(feedIncidentIdsFor(index(busy), ['chat', 'sign-in'])).toEqual([row(2, 'x').id, row(1, 'x').id]);
    expect(feedIncidentIdsFor(index(busy), ['web-app'])).toHaveLength(FEED_MAX_INCIDENTS);
    expect(feedIncidentIdsFor(index(busy), [])).toEqual([]);
  });

  it('titles the feed after the product and builds entries only from its dependencies', () => {
    const chat = detail(1);
    const other = detail(2);
    const built = buildProductFeedInput(
      product('Example App', ['chat']),
      summary,
      index([row(1, 'chat'), row(2, 'web-app')]),
      [chat, other],
      SITE,
      'https://app.example.com/api/status/ecosystem/products/example-app.atom'
    );
    expect(built.title).toBe('Example App status');
    expect(built.entries.map(entry => entry.incidentId)).toEqual([chat.incident.id]);
    expect(built.updatedAt).toBe(built.entries[0].at);
  });

  it('is a valid empty feed for a product with no dependencies, dated by the product file', () => {
    const built = buildProductFeedInput(
      product('Example App', []),
      summary,
      index([row(1, 'chat')]),
      [detail(1)],
      SITE,
      SITE
    );
    expect(built.entries).toEqual([]);
    expect(built.updatedAt).toBe('2026-11-23T19:40:00Z');
    expect(parseXml(buildAtomFeed(built)).querySelectorAll('entry')).toHaveLength(0);
    expect(parseXml(buildRssFeed(built)).querySelectorAll('item')).toHaveLength(0);
  });

  it('escapes the product name', () => {
    const built = buildProductFeedInput(product('A <b>&"x"', []), summary, index([]), [], SITE, SITE);
    const atom = buildAtomFeed(built);
    expect(atom).toContain('<title>A &lt;b&gt;&amp;&quot;x&quot; status</title>');
    expect(parseXml(atom).querySelector('feed > title')?.textContent).toBe('A <b>&"x" status');
    expect(parseXml(buildRssFeed(built)).querySelector('channel > title')?.textContent).toBe('A <b>&"x" status');
  });
});
