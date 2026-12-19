import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCliEntries,
  buildDesktopEntries,
  buildWebEntries,
  compareVersions,
  entriesForSnapshot,
  fetchCli,
  fetchDesktop,
  fetchWeb,
  mergeRefresh,
  parseCliChangelog,
  parseDesktopNotes,
  pruneWindow,
  windowStart,
} from '../src/components/WhatsNewFeed/feed.mjs';

const NOW = new Date('2026-12-16T12:00:00Z');

const note = (tag, publishedAt, headline, items) => ({
  id: tag,
  release_tag: tag,
  headline,
  summary: 's',
  published_at: publishedAt,
  items,
});

test('compareVersions compares numeric segments, not strings', () => {
  assert.ok(compareVersions('v0.9.0', 'v0.10.0') < 0);
  assert.ok(compareVersions('v2026.12.14.2', 'v2026.12.14.1') > 0);
  assert.equal(compareVersions('5.7.0', '5.7.0'), 0);
});

test('windowStart is 90 days before now and pruneWindow keeps only that window', () => {
  assert.equal(windowStart(NOW), '2026-09-17');
  const entries = [{ date: '2026-09-17' }, { date: '2026-09-16' }];
  assert.deepEqual(pruneWindow(entries, NOW), [{ date: '2026-09-17' }]);
});

test('web: keeps importance 1-2, merges a day, leads with the lowest importance number', () => {
  const entries = buildWebEntries([
    note('v2026.12.14.2', '2026-12-14T18:00:00Z', 'Second', [
      { category: 'fixed', text: 'A fix.', importance: 2 },
      { category: 'new', text: 'Hidden minor change.', importance: 3 },
    ]),
    note('v2026.12.14.1', '2026-12-14T09:00:00Z', 'First', [
      { category: 'new', text: 'A feature.', importance: 1 },
      { category: 'improved', text: 'A tweak.', importance: 2 },
    ]),
    note('v2026.12.13.1', '2026-12-13T09:00:00Z', 'Only minor', [{ category: 'new', text: 'x', importance: 3 }]),
  ]);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].date, '2026-12-14');
  assert.equal(entries[0].headline, 'First');
  assert.deepEqual(
    entries[0].items.map((item) => `${item.category}:${item.text}`),
    ['new:A feature.', 'improved:A tweak.', 'fixed:A fix.']
  );
  assert.deepEqual(
    entries[0].links.map((link) => link.text),
    ['v2026.12.14.1', 'v2026.12.14.2']
  );
  assert.equal(entries[0].links[0].url, 'https://github.com/Bike4Mind/bike4mind/releases/tag/v2026.12.14.1');
});

test('web: a tie on importance keeps the newest release as the headline', () => {
  const [entry] = buildWebEntries([
    note('v2026.12.14.2', '2026-12-14T18:00:00Z', 'Newer', [{ category: 'new', text: 'a', importance: 1 }]),
    note('v2026.12.14.1', '2026-12-14T09:00:00Z', 'Older', [{ category: 'new', text: 'b', importance: 1 }]),
  ]);
  assert.equal(entry.headline, 'Newer');
});

test('web: ignores unknown categories and blank text', () => {
  const entries = buildWebEntries([
    note('v1', '2026-12-14T09:00:00Z', 'H', [
      { category: 'other', text: 'x', importance: 1 },
      { category: 'new', text: '   ', importance: 1 },
    ]),
  ]);
  assert.deepEqual(entries, []);
});

const DESKTOP_BODY = `# Desktop 0.373.0

Version selection: minor.

## What's new

### Fixed

- Fix one.

### New

- Add one.

<details><summary>Commits</summary>

- feat(desktop): add one (#1) ([\`abc\`](https://example.com))

</details>

## Installation

- not a note
`;

test('desktop: reads the What\'s new lists only, ignoring commits and other sections', () => {
  assert.deepEqual(parseDesktopNotes(DESKTOP_BODY), [
    { category: 'fixed', text: 'Fix one.' },
    { category: 'new', text: 'Add one.' },
  ]);
  assert.deepEqual(parseDesktopNotes('## Installation\n\n- x'), []);
  assert.deepEqual(parseDesktopNotes(undefined), []);
});

const release = (version, publishedAt, body, extra = {}) => ({
  tag_name: `desktop-${version}`,
  html_url: `https://github.com/Bike4Mind/desktop-releases/releases/tag/desktop-${version}`,
  published_at: publishedAt,
  draft: false,
  prerelease: false,
  body,
  ...extra,
});

test('desktop: merges a day into one range headline, newest link first, skipping empty versions', () => {
  const body = (text) => `## What's new\n\n### New\n\n- ${text}\n`;
  const entries = buildDesktopEntries([
    release('v0.370.1', '2026-12-15T20:00:00Z', body('Three.')),
    release('v0.369.0', '2026-12-15T15:00:00Z', '## What\'s new\n\n'),
    release('v0.368.0', '2026-12-15T10:00:00Z', body('Two.')),
    release('v0.364.0', '2026-12-14T10:00:00Z', body('One.')),
    release('v0.363.0', '2026-12-14T09:00:00Z', body('Draft.'), { draft: true }),
  ]);
  assert.deepEqual(
    entries.map((entry) => entry.headline),
    ['Desktop v0.368.0 to v0.370.1', 'Desktop v0.364.0']
  );
  assert.deepEqual(
    entries[0].links.map((link) => link.text),
    ['v0.370.1', 'v0.368.0']
  );
  assert.equal(entries[0].items.length, 2);
});

const CHANGELOG = `# @bike4mind/cli

## 5.8.2

### Patch Changes

- [#1](https://github.com/o/r/pull/1) [\`abc1234\`](https://github.com/o/r/commit/abc1234) Thanks [@dev](https://github.com/dev)! - patch only

## 5.7.0

### Minor Changes

- [#2](https://github.com/o/r/pull/2) [\`def5678\`](https://github.com/o/r/commit/def5678) Thanks [@dev](https://github.com/dev)! - \`b4m mcp serve\` now runs on [the shared package](https://example.com), so both match. New \`--toolsets\` option.

  Renamed tools:

  - \`a\` -> \`b\`

- [#3](https://github.com/o/r/pull/3) [\`1234567\`](https://github.com/o/r/commit/1234567) Thanks [@dev](https://github.com/dev)! - run on the shared package

### Patch Changes

- [#4](https://github.com/o/r/pull/4) Thanks [@dev](https://github.com/dev)! - a patch inside a minor version

## 5.6.0

### Minor Changes

- model servers over SSH verify host keys

## 5.5.1

### Patch Changes

- nothing user visible
`;

test('cli: takes the first sentence of Minor/Major entries and skips patch-only versions', () => {
  assert.deepEqual(parseCliChangelog(CHANGELOG), [
    {
      version: '5.7.0',
      items: ['b4m mcp serve now runs on the shared package, so both match.', 'Run on the shared package'],
    },
    { version: '5.6.0', items: ['Model servers over SSH verify host keys'] },
  ]);
});

test('cli: an entry that opens with an identifier keeps its case, plain words are capitalized', () => {
  const markdown =
    '## 1.0.0\n\n### Minor Changes\n\n- `public_lakes` option keeps callers on every lake.\n- public_lakes option keeps callers on every lake\n- @bike4mind/cli now reads the config\n- model servers verify host keys\n';
  assert.deepEqual(parseCliChangelog(markdown), [
    {
      version: '1.0.0',
      items: [
        'public_lakes option keeps callers on every lake.',
        'public_lakes option keeps callers on every lake',
        '@bike4mind/cli now reads the config',
        'Model servers verify host keys',
      ],
    },
  ]);
});

test('cli: dates come from publish times, a version without one is skipped, same-day versions stay separate', () => {
  const versions = parseCliChangelog(CHANGELOG);
  const entries = buildCliEntries(versions, {
    '5.7.0': '2026-12-14T14:49:27.260Z',
    '5.6.0': '2026-12-14T10:00:00.000Z',
  });
  assert.deepEqual(
    entries.map((entry) => [entry.date, entry.headline]),
    [
      ['2026-12-14', 'CLI 5.7.0'],
      ['2026-12-14', 'CLI 5.6.0'],
    ]
  );
  assert.equal(entries[0].links[0].text, 'Changelog');
  assert.ok(entries[0].items.every((item) => item.category === 'new'));
  assert.deepEqual(buildCliEntries(versions, { '5.6.0': '2026-12-14T10:00:00Z' }).length, 1);
});

const jsonResponse = (body, ok = true, status = 200) => ({ ok, status, json: async () => body, text: async () => body });

test('fetchWeb pages until the window ends and reports no floor when it got there', async () => {
  const calls = [];
  const pages = {
    '': { data: [note('v2', '2026-12-10T00:00:00Z', 'H2', [{ category: 'new', text: 'a', importance: 1 }])], next_cursor: 'c1' },
    c1: { data: [note('v1', '2026-06-01T00:00:00Z', 'H1', [{ category: 'new', text: 'old', importance: 1 }])], next_cursor: 'c2' },
  };
  const fetchImpl = async (url) => {
    calls.push(url);
    return jsonResponse(pages[new URL(url).searchParams.get('cursor') ?? '']);
  };
  const result = await fetchWeb({ fetchImpl, now: NOW, pageSize: 1 });
  assert.equal(calls.length, 2);
  assert.equal(result.floorDate, null);
  assert.deepEqual(
    result.entries.map((entry) => entry.date),
    ['2026-12-10']
  );
});

test('fetchWeb stops at maxPages and reports the floor day it reached', async () => {
  const fetchImpl = async () =>
    jsonResponse({
      data: [note('v2', '2026-12-10T05:00:00Z', 'H', [{ category: 'new', text: 'a', importance: 1 }])],
      next_cursor: 'more',
    });
  const result = await fetchWeb({ fetchImpl, now: NOW, pageSize: 1, maxPages: 1 });
  assert.equal(result.floorDate, '2026-12-10');
});

test('fetchWeb follows the cursor past an empty page, because the feed hides notes after paging', async () => {
  const visible = note('v2', '2026-12-10T00:00:00Z', 'H', [{ category: 'new', text: 'a', importance: 1 }]);
  const pages = { '': { data: [], next_cursor: 'c1' }, c1: { data: [visible], next_cursor: null } };
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return jsonResponse(pages[new URL(url).searchParams.get('cursor') ?? '']);
  };
  const result = await fetchWeb({ fetchImpl, now: NOW });
  assert.equal(calls.length, 2);
  assert.deepEqual(
    result.entries.map((entry) => entry.date),
    ['2026-12-10']
  );
  assert.equal(result.floorDate, null);
});

test('fetchWeb with only empty pages and a cursor left reports today as the floor, so the snapshot is kept', async () => {
  const fetchImpl = async () => jsonResponse({ data: [], next_cursor: 'more' });
  const result = await fetchWeb({ fetchImpl, now: NOW, maxPages: 2 });
  assert.equal(result.floorDate, '2026-12-16');
  assert.deepEqual(result.entries, []);
});

test('fetchWeb result is authoritative: an empty feed replaces the snapshot with nothing', async () => {
  const result = await fetchWeb({ fetchImpl: async () => jsonResponse({ data: [], next_cursor: null }), now: NOW });
  const snapshot = [{ date: '2026-12-10', headline: 'withdrawn', items: [], links: [] }];
  assert.deepEqual(mergeRefresh(snapshot, result), []);
});

test('an authoritative web result stays authoritative at the page limit: no snapshot note older than the walk survives', async () => {
  const fetchImpl = async () =>
    jsonResponse({
      data: [note('v2', '2026-12-15T05:00:00Z', 'Newest', [{ category: 'new', text: 'a', importance: 1 }])],
      next_cursor: 'more',
    });
  const result = await fetchWeb({ fetchImpl, now: NOW, pageSize: 1, maxPages: 1 });
  assert.equal(result.floorDate, '2026-12-15');
  const withdrawn = { date: '2026-12-10', headline: 'withdrawn', items: [], links: [] };
  const merged = mergeRefresh([withdrawn], result, { authoritative: true });
  assert.deepEqual(
    merged.map((entry) => entry.headline),
    ['Newest']
  );
  // The Desktop partial merge keeps older snapshot entries.
  assert.deepEqual(
    mergeRefresh([withdrawn], result).map((entry) => entry.headline),
    ['Newest', 'withdrawn']
  );
});

test('fetchWeb rejects on an HTTP error or an unexpected shape', async () => {
  await assert.rejects(fetchWeb({ fetchImpl: async () => jsonResponse({}, false, 503), now: NOW }), /503/);
  await assert.rejects(fetchWeb({ fetchImpl: async () => jsonResponse({ nope: 1 }), now: NOW }), /unexpected shape/);
});

test('fetchDesktop reports the floor day when a short page leaves older releases unfetched', async () => {
  const body = "## What's new\n\n### New\n\n- x\n";
  const fetchImpl = async () => jsonResponse([release('v0.2.0', '2026-12-15T00:00:00Z', body)]);
  const result = await fetchDesktop({ fetchImpl, now: NOW, pageSize: 1, maxPages: 1 });
  assert.equal(result.floorDate, '2026-12-15');
  assert.equal(result.entries.length, 1);
});

const RELEASE_NOTE_BODY = "## What's new\n\n### New\n\n- x\n";
const dayBefore = (days) => new Date(Date.UTC(2026, 11, 16) - days * 86_400_000).toISOString();

test('fetchDesktop pages back to the snapshot day so a stale snapshot leaves no missing days', async () => {
  const requested = [];
  // Two releases a day, newest first, and an endless supply of older ones.
  const fetchImpl = async (url) => {
    requested.push(url);
    const page = Number(new URL(url).searchParams.get('page'));
    const first = (page - 1) * 2;
    return jsonResponse([0, 1].map((offset) => release(`v${first + offset}`, dayBefore(first + offset), RELEASE_NOTE_BODY)));
  };
  const result = await fetchDesktop({ fetchImpl, now: NOW, pageSize: 2, since: '2026-12-11T09:00:00Z' });
  assert.equal(requested.length, 4);
  assert.equal(result.floorDate, '2026-12-09');
  const day = (date) => ({ date, headline: `snapshot-${date}`, items: [], links: [] });
  const merged = mergeRefresh([day('2026-12-11'), day('2026-12-10'), day('2026-12-09')], result);
  const dates = merged.map((entry) => entry.date);
  for (let offset = 0; offset <= 6; offset++) assert.ok(dates.includes(dayBefore(offset).slice(0, 10)), `missing day ${offset} back`);
  assert.equal(merged.find((entry) => entry.date === '2026-12-09').headline, 'snapshot-2026-12-09');
});

test('fetchDesktop makes one request when the snapshot is fresh', async () => {
  const requested = [];
  const fetchImpl = async (url) => {
    requested.push(url);
    return jsonResponse(Array.from({ length: 30 }, (_, index) => release(`v${index}`, dayBefore(index), RELEASE_NOTE_BODY)));
  };
  const result = await fetchDesktop({ fetchImpl, now: NOW, pageSize: 30, since: '2026-12-16T06:00:00Z' });
  assert.equal(requested.length, 1);
  assert.equal(result.floorDate, '2026-11-17');
});

test('fetchCli uses supplied publish times and returns the dates it used', async () => {
  const fetchImpl = async () => jsonResponse(CHANGELOG);
  const result = await fetchCli({
    fetchImpl,
    now: NOW,
    publishTimes: { '5.7.0': '2026-12-14T14:49:27.260Z', '5.8.2': '2026-12-15T00:00:00Z' },
  });
  assert.deepEqual(result.dates, { '5.7.0': '2026-12-14T14:49:27.260Z' });
  assert.equal(result.entries.length, 1);
});

test('fetchCli downloads the npm record only for versions with no known date', async () => {
  const requested = [];
  const fetchImpl = async (url) => {
    requested.push(url);
    return url.endsWith('CHANGELOG.md')
      ? jsonResponse(CHANGELOG)
      : jsonResponse({ time: { '5.7.0': '2026-12-14T14:49:27.260Z', '5.6.0': '2026-12-14T10:00:00.000Z' } });
  };
  const known = { '5.7.0': '2026-12-14T14:49:27.260Z', '5.6.0': '2026-12-14T10:00:00.000Z' };

  await fetchCli({ fetchImpl, now: NOW, publishTimes: known, fetchMissingTimes: true });
  assert.equal(requested.filter((url) => url.includes('registry.npmjs.org')).length, 0);

  const partial = await fetchCli({ fetchImpl, now: NOW, publishTimes: { '5.7.0': known['5.7.0'] }, fetchMissingTimes: true });
  assert.equal(requested.filter((url) => url.includes('registry.npmjs.org')).length, 1);
  assert.deepEqual(Object.keys(partial.dates).sort(), ['5.6.0', '5.7.0']);

  await fetchCli({ fetchImpl, now: NOW, publishTimes: { '5.7.0': known['5.7.0'] } });
  assert.equal(requested.filter((url) => url.includes('registry.npmjs.org')).length, 1);
});

const TAG_BASE = 'https://api.github.com/repos/Bike4Mind/bike4mind/git';

function cliFetch({ tags, requested }) {
  return async (url) => {
    requested.push(url);
    if (url.endsWith('CHANGELOG.md')) return jsonResponse(CHANGELOG);
    const ref = url.match(/git\/ref\/tags\/@bike4mind\/cli@(.+)$/);
    if (ref) {
      return tags[ref[1]]
        ? jsonResponse({ object: { type: 'tag', url: `${TAG_BASE}/tags/sha-${ref[1]}` } })
        : jsonResponse({}, false, 404);
    }
    const object = url.match(/git\/tags\/sha-(.+)$/);
    return jsonResponse({ tagger: { date: tags[object[1]] } });
  };
}

test('fetchCli remembers a version npm skipped, so it no longer triggers the npm download or a tag lookup', async () => {
  const requested = [];
  const fetchImpl = async (url) => {
    requested.push(url);
    if (url.endsWith('CHANGELOG.md')) return jsonResponse(CHANGELOG);
    return jsonResponse({ time: { created: '2020-01-01T00:00:00Z', '5.6.0': '2026-12-14T10:00:00.000Z', '5.7.1': '2026-12-15T00:00:00.000Z' } });
  };
  const first = await fetchCli({ fetchImpl, now: NOW, publishTimes: {}, fetchMissingTimes: true });
  assert.deepEqual(first.unpublished, ['5.7.0']);
  assert.deepEqual(Object.keys(first.dates), ['5.6.0']);

  requested.length = 0;
  const second = await fetchCli({
    fetchImpl,
    now: NOW,
    publishTimes: first.dates,
    unpublished: first.unpublished,
    fetchMissingTimes: true,
    resolveMissingFromTags: true,
  });
  assert.deepEqual(requested, [requested[0]]);
  assert.ok(requested[0].endsWith('CHANGELOG.md'));
  assert.deepEqual(second.unpublished, ['5.7.0']);
});

test('fetchCli resolves dates for releases newer than the snapshot from their git tags, not from npm', async () => {
  const requested = [];
  const fetchImpl = cliFetch({ tags: { '5.7.0': '2026-12-15T10:00:00Z' }, requested });
  const result = await fetchCli({
    fetchImpl,
    now: NOW,
    publishTimes: { '5.6.0': '2026-12-14T10:00:00.000Z' },
    resolveMissingFromTags: true,
  });
  assert.deepEqual(
    result.entries.map((entry) => [entry.date, entry.headline]),
    [
      ['2026-12-15', 'CLI 5.7.0'],
      ['2026-12-14', 'CLI 5.6.0'],
    ]
  );
  assert.equal(result.dates['5.7.0'], '2026-12-15T10:00:00.000Z');
  assert.equal(requested.filter((url) => url.includes('registry.npmjs.org')).length, 0);
});

test('fetchCli only looks up versions above the newest dated one and skips a tag that is not there yet', async () => {
  const requested = [];
  const fetchImpl = cliFetch({ tags: {}, requested });
  const result = await fetchCli({
    fetchImpl,
    now: NOW,
    publishTimes: { '5.6.0': '2026-12-14T10:00:00.000Z' },
    resolveMissingFromTags: true,
  });
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].headline, 'CLI 5.6.0');
  const refLookups = requested.filter((url) => url.includes('/git/ref/tags/'));
  assert.equal(refLookups.length, 1);
  assert.ok(refLookups[0].endsWith('@bike4mind/cli@5.7.0'));
});

test('mergeRefresh prefers the snapshot on a shared floor day and keeps a new floor day', () => {
  const day = (date, headline) => ({ date, headline, items: [], links: [] });
  const snapshot = [day('2026-12-12', 'old-12'), day('2026-12-10', 'old-10'), day('2026-12-09', 'old-09')];
  const fresh = { entries: [day('2026-12-15', 'new-15'), day('2026-12-12', 'new-12')], floorDate: '2026-12-12' };
  assert.deepEqual(
    mergeRefresh(snapshot, fresh).map((entry) => entry.headline),
    ['new-15', 'old-12', 'old-10', 'old-09']
  );
  assert.deepEqual(
    mergeRefresh(snapshot.slice(1), fresh).map((entry) => entry.headline),
    ['new-15', 'new-12', 'old-10', 'old-09']
  );
  assert.deepEqual(mergeRefresh(snapshot, { entries: fresh.entries, floorDate: null }), fresh.entries);
});

test('entriesForSnapshot keeps older snapshot days at the page cap, except for the authoritative web feed', () => {
  const day = (date, headline) => ({ date, headline, items: [], links: [] });
  const previous = [day('2026-12-12', 'old-12'), day('2026-12-10', 'old-10')];
  const capped = { entries: [day('2026-12-15', 'new-15'), day('2026-12-12', 'new-12')], floorDate: '2026-12-12' };
  const headlines = (entries) => entries.map((entry) => entry.headline);
  assert.deepEqual(headlines(entriesForSnapshot('desktop', previous, capped, NOW)), ['new-15', 'old-12', 'old-10']);
  assert.deepEqual(headlines(entriesForSnapshot('web', previous, capped, NOW)), ['new-15', 'new-12']);
  const complete = { entries: capped.entries, floorDate: null };
  assert.deepEqual(headlines(entriesForSnapshot('desktop', previous, complete, NOW)), ['new-15', 'new-12']);
});
