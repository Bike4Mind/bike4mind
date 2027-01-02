// Shared by scripts/fetch-whats-new.mjs (Node, build time), the WhatsNewFeed component (browser)
// and scripts/whats-new-feed.test.mjs. Plain ESM with no imports so all three can load it as is.

/**
 * @typedef {'new' | 'improved' | 'fixed'} Category
 * @typedef {{ category: Category, text: string }} FeedItem
 * @typedef {{ text: string, url: string }} FeedLink
 * @typedef {{ date: string, headline: string, items: FeedItem[], links: FeedLink[] }} FeedEntry
 * @typedef {{ entries: FeedEntry[], floorDate: string | null }} FetchResult
 */

export const WINDOW_DAYS = 90;
/** @type {Category[]} */
export const CATEGORIES = ['new', 'improved', 'fixed'];
/** @type {Record<Category, string>} */
export const LABELS = { new: 'New', improved: 'Improved', fixed: 'Fixed' };

export const WEB_FEED_URL = 'https://app.bike4mind.com/api/v1/whats-new';
export const WEB_RELEASE_URL = 'https://github.com/Bike4Mind/bike4mind/releases/tag/';
export const DESKTOP_RELEASES_URL = 'https://api.github.com/repos/Bike4Mind/desktop-releases/releases';
export const CLI_CHANGELOG_RAW_URL =
  'https://raw.githubusercontent.com/Bike4Mind/bike4mind/main/packages/cli/CHANGELOG.md';
export const CLI_CHANGELOG_URL = 'https://github.com/Bike4Mind/bike4mind/blob/main/packages/cli/CHANGELOG.md';
export const NPM_PACKUMENT_URL = 'https://registry.npmjs.org/@bike4mind/cli';

/** Web importance 1 is the most important; the page shows 1 and 2 only. */
const MAX_WEB_IMPORTANCE = 2;
const DAY_MS = 86_400_000;

/** UTC calendar day (YYYY-MM-DD) of an ISO timestamp. */
export const dayOf = (iso) => iso.slice(0, 10);

/** First calendar day (YYYY-MM-DD, UTC) still inside the window. */
export const windowStart = (now) => new Date(now.getTime() - WINDOW_DAYS * DAY_MS).toISOString().slice(0, 10);

/** @param {FeedEntry[]} entries */
export const pruneWindow = (entries, now) => {
  const start = windowStart(now);
  return entries.filter((entry) => entry.date >= start);
};

/** Numeric, segment-wise comparison: 'v0.9.0' < 'v0.10.0', 'v2026.12.14.1' < 'v2026.12.14.2'. */
export function compareVersions(a, b) {
  const left = a.match(/\d+/g) ?? [];
  const right = b.match(/\d+/g) ?? [];
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = Number(left[i] ?? 0) - Number(right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** Drops repeated category+text pairs, then orders New > Improved > Fixed, keeping source order within each. */
function normalizeItems(items) {
  const seen = new Set();
  const unique = items.filter((item) => {
    const key = `${item.category}\n${item.text}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return unique
    .map((item, index) => ({ item, index }))
    .sort((a, b) => CATEGORIES.indexOf(a.item.category) - CATEGORIES.indexOf(b.item.category) || a.index - b.index)
    .map(({ item }) => item);
}

/** Groups releases (newest first) by UTC day, newest day first, keeping input order inside a day. */
function groupByDay(releases) {
  const days = new Map();
  for (const release of releases) {
    if (!days.has(release.date)) days.set(release.date, []);
    days.get(release.date).push(release);
  }
  return [...days.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1)).map(([date, group]) => ({ date, group }));
}

const hasText = (value) => typeof value === 'string' && value.trim() !== '';

// ---------------------------------------------------------------- web app

/** @returns {FeedEntry[]} entries for the web app tab from `GET /api/v1/whats-new` notes (newest first). */
export function buildWebEntries(notes) {
  const releases = [];
  for (const note of notes) {
    if (!hasText(note.published_at) || !hasText(note.release_tag)) continue;
    const items = (note.items ?? []).filter(
      (item) =>
        CATEGORIES.includes(item.category) && hasText(item.text) && Number(item.importance) <= MAX_WEB_IMPORTANCE
    );
    if (items.length === 0) continue;
    releases.push({
      date: dayOf(note.published_at),
      tag: note.release_tag,
      headline: note.headline,
      topImportance: Math.min(...items.map((item) => Number(item.importance))),
      items: items.map((item) => ({ category: item.category, text: item.text.trim() })),
    });
  }
  return groupByDay(releases).map(({ date, group }) => {
    // Strict "<" keeps the newest release when two share the lowest importance number.
    const lead = group.reduce((best, release) => (release.topImportance < best.topImportance ? release : best));
    return {
      date,
      headline: lead.headline,
      items: normalizeItems(group.flatMap((release) => release.items)),
      links: [...group]
        .sort((a, b) => compareVersions(a.tag, b.tag))
        .map((release) => ({ text: release.tag, url: WEB_RELEASE_URL + encodeURIComponent(release.tag) })),
    };
  });
}

// ---------------------------------------------------------------- desktop

/** Reads the `## What's new` > `### New/Improved/Fixed` lists that scripts/desktop_whats_new.py writes. */
export function parseDesktopNotes(body) {
  const items = [];
  let inSection = false;
  let inDetails = false;
  /** @type {Category | null} */
  let category = null;
  for (const line of String(body ?? '').split(/\r?\n/)) {
    if (/^## /.test(line)) {
      inSection = /^## What's new\s*$/i.test(line);
      category = null;
      inDetails = false;
      continue;
    }
    if (!inSection) continue;
    if (/<details[\s>]/i.test(line)) inDetails = true;
    if (inDetails) {
      if (/<\/details>/i.test(line)) inDetails = false;
      continue;
    }
    const heading = line.match(/^### (New|Improved|Fixed)\s*$/i);
    if (heading) {
      category = /** @type {Category} */ (heading[1].toLowerCase());
      continue;
    }
    const bullet = line.match(/^- (.+)$/);
    if (bullet && category && hasText(bullet[1])) items.push({ category, text: bullet[1].trim() });
  }
  return items;
}

/** @returns {FeedEntry[]} entries for the Desktop tab from GitHub releases (newest first). */
export function buildDesktopEntries(releases) {
  const parsed = [];
  for (const release of releases) {
    if (release.draft || release.prerelease || !hasText(release.published_at) || !hasText(release.tag_name)) continue;
    const items = parseDesktopNotes(release.body);
    if (items.length === 0) continue;
    parsed.push({
      date: dayOf(release.published_at),
      version: release.tag_name.replace(/^desktop-/, ''),
      url: release.html_url,
      items,
    });
  }
  return groupByDay(parsed).map(({ date, group }) => {
    const byVersion = [...group].sort((a, b) => compareVersions(a.version, b.version));
    const first = byVersion[0].version;
    const last = byVersion[byVersion.length - 1].version;
    return {
      date,
      headline: first === last ? `Desktop ${first}` : `Desktop ${first} to ${last}`,
      items: normalizeItems(group.flatMap((release) => release.items)),
      links: [...byVersion].reverse().map((release) => ({ text: release.version, url: release.url })),
    };
  });
}

// ---------------------------------------------------------------- CLI

const CHANGESET_PREFIX =
  /^(?:\[#\d+\]\([^)]*\)\s*)?(?:\[`[0-9a-f]+`\]\([^)]*\)\s*)?(?:Thanks \[@[^\]]+\]\([^)]*\)!\s*)?(?:-\s+)?(?:[0-9a-f]{7,40}:\s*)?/;

/** First sentence of a changeset entry, with the PR/commit/thanks prefix and inline markup removed. */
function firstSentence(raw) {
  const paragraph = raw.replace(CHANGESET_PREFIX, '').split(/\n\s*\n/)[0];
  const plain = paragraph
    .replace(/\s*\n\s*/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`/g, '')
    .trim();
  const sentence = (plain.match(/^.*?[.!?](?=\s|$)/) ?? [plain])[0].trim();
  // An entry that opens with an identifier (`b4m`, public_lakes, @scope/pkg) keeps its case.
  const firstWord = plain.split(/\s/)[0].replace(/[.,;:!?]+$/, '');
  if (paragraph.trimStart().startsWith('`') || /[_\d/.@]/.test(firstWord)) return sentence;
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

/** @returns {{ version: string, items: string[] }[]} Minor/Major entries per version; patch-only versions are skipped. */
export function parseCliChangelog(markdown) {
  const versions = [];
  let current = null;
  let wanted = false;
  let entry = null;
  const flush = () => {
    if (entry && current) {
      const text = firstSentence(entry.join('\n'));
      if (text) current.items.push(text);
    }
    entry = null;
  };
  for (const line of String(markdown).split(/\r?\n/)) {
    const version = line.match(/^## (\d+\.\d+\.\d+\S*)\s*$/);
    if (version) {
      flush();
      current = { version: version[1], items: [] };
      versions.push(current);
      wanted = false;
      continue;
    }
    if (/^### /.test(line)) {
      flush();
      wanted = /^### (?:Minor|Major) Changes\s*$/.test(line);
      continue;
    }
    if (!wanted) continue;
    if (/^- /.test(line)) {
      flush();
      entry = [line.slice(2)];
    } else if (entry) {
      entry.push(line);
    }
  }
  flush();
  return versions.filter((version) => version.items.length > 0);
}

/**
 * @param {{ version: string, items: string[] }[]} versions
 * @param {Record<string, string>} publishTimes ISO publish time per version; a version with none is skipped
 * @returns {FeedEntry[]}
 */
export function buildCliEntries(versions, publishTimes) {
  return versions
    .filter(({ version }) => hasText(publishTimes[version]))
    .map(({ version, items }) => ({
      date: dayOf(publishTimes[version]),
      version,
      headline: `CLI ${version}`,
      items: normalizeItems(items.map((text) => ({ category: /** @type {Category} */ ('new'), text }))),
      links: [{ text: 'Changelog', url: CLI_CHANGELOG_URL }],
    }))
    .sort((a, b) => (a.date === b.date ? compareVersions(b.version, a.version) : a.date < b.date ? 1 : -1))
    .map(({ date, headline, items, links }) => ({ date, headline, items, links }));
}

// ---------------------------------------------------------------- fetching

async function getJson(fetchImpl, url, init) {
  const response = await fetchImpl(url, init);
  if (!response.ok) throw new Error(`${url} responded ${response.status}`);
  return response.json();
}

async function getText(fetchImpl, url, init) {
  const response = await fetchImpl(url, init);
  if (!response.ok) throw new Error(`${url} responded ${response.status}`);
  return response.text();
}

/**
 * Walks the web feed newest first until a note falls outside the window or the cursor runs out.
 * @param {{ fetchImpl?: typeof fetch, now?: Date, pageSize?: number, maxPages?: number }} [options]
 * @returns {Promise<FetchResult>} `floorDate` is the oldest day fetched when older notes remain unfetched, else null.
 */
export async function fetchWeb({ fetchImpl = fetch, now = new Date(), pageSize = 100, maxPages = 6 } = {}) {
  const notes = [];
  let cursor = null;
  let oldestDay = null;
  let truncated = false;
  for (let page = 0; page < maxPages; page++) {
    const query = new URLSearchParams({ limit: String(pageSize) });
    if (cursor) query.set('cursor', cursor);
    const body = await getJson(fetchImpl, `${WEB_FEED_URL}?${query}`, { headers: { Accept: 'application/json' } });
    if (!Array.isArray(body.data)) throw new Error('whats-new feed returned an unexpected shape');
    notes.push(...body.data);
    const oldest = body.data[body.data.length - 1];
    if (oldest && hasText(oldest.published_at)) oldestDay = dayOf(oldest.published_at);
    // The feed hides notes after paging, so a page can be empty and still carry a cursor: only a note older than
    // the window or a missing cursor ends the walk.
    const reachedWindowEnd = oldestDay !== null && oldestDay < windowStart(now);
    if (!body.next_cursor || reachedWindowEnd) {
      truncated = false;
      break;
    }
    cursor = body.next_cursor;
    truncated = true;
  }
  return {
    entries: pruneWindow(buildWebEntries(notes), now),
    floorDate: truncated ? (oldestDay ?? dayOf(now.toISOString())) : null,
  };
}

/**
 * @param {{ fetchImpl?: typeof fetch, now?: Date, pageSize?: number, maxPages?: number, since?: string | null }} [options]
 * `since` is when the snapshot the result will be laid over was fetched. Paging then continues until a page reaches a
 * day before it, so no day between the snapshot and the newest release is left out, and stops there instead of
 * walking the whole window.
 * @returns {Promise<FetchResult>}
 */
export async function fetchDesktop({ fetchImpl = fetch, now = new Date(), pageSize = 100, maxPages = 8, since = null } = {}) {
  const sinceDay = hasText(since) ? dayOf(since) : null;
  const releases = [];
  let floorDate = null;
  for (let page = 1; page <= maxPages; page++) {
    const batch = await getJson(fetchImpl, `${DESKTOP_RELEASES_URL}?per_page=${pageSize}&page=${page}`, {
      headers: { Accept: 'application/vnd.github+json' },
    });
    if (!Array.isArray(batch)) throw new Error('desktop releases returned an unexpected shape');
    releases.push(...batch);
    const oldest = batch[batch.length - 1];
    const reachedWindowEnd = !oldest || !hasText(oldest.published_at) || dayOf(oldest.published_at) < windowStart(now);
    if (batch.length < pageSize || reachedWindowEnd) {
      floorDate = null;
      break;
    }
    floorDate = dayOf(oldest.published_at);
    // The snapshot is complete for every day before the one it was fetched on, and the floor day itself comes from it.
    if (sinceDay !== null && floorDate < sinceDay) break;
  }
  return { entries: pruneWindow(buildDesktopEntries(releases), now), floorDate };
}

/**
 * The entries the build stores for a source. A source that stopped at its page cap (`floorDate` set) keeps the previous
 * snapshot from the floor day down; the web feed is authoritative, so it never does.
 * @param {string} name
 * @param {FeedEntry[]} previous
 * @param {FetchResult} result
 * @param {Date} now
 */
export function entriesForSnapshot(name, previous, result, now) {
  return pruneWindow(mergeRefresh(previous, result, { authoritative: name === 'web' }), now);
}

/** Publish time per version for the CLI. The packument is about 78 MB, so only the build script calls this. */
export async function fetchCliPublishTimes(fetchImpl = fetch) {
  const packument = await getJson(fetchImpl, NPM_PACKUMENT_URL, { headers: { Accept: 'application/json' } });
  if (!packument.time || typeof packument.time !== 'object') throw new Error('npm registry returned no publish times');
  return packument.time;
}

const GITHUB_API = 'https://api.github.com';
const CLI_TAG_REF_URL = `${GITHUB_API}/repos/Bike4Mind/bike4mind/git/ref/tags/@bike4mind/cli@`;
const MAX_TAG_LOOKUPS = 5;

/** Date of the `@bike4mind/cli@<version>` git tag: a small stand-in for the npm publish time, a few minutes earlier. */
async function fetchCliTagDate(version, fetchImpl) {
  const init = { headers: { Accept: 'application/vnd.github+json' } };
  const ref = await getJson(fetchImpl, CLI_TAG_REF_URL + version, init);
  const { type, url } = ref.object ?? {};
  if (typeof url !== 'string' || !url.startsWith(`${GITHUB_API}/`)) throw new Error('unexpected tag reference');
  const object = await getJson(fetchImpl, url, init);
  const date = type === 'tag' ? object.tagger?.date : object.committer?.date;
  if (!hasText(date)) throw new Error(`no date for @bike4mind/cli@${version}`);
  return new Date(date).toISOString();
}

/**
 * @param {{ fetchImpl?: typeof fetch, now?: Date, publishTimes?: Record<string, string>, fetchMissingTimes?: boolean, resolveMissingFromTags?: boolean, unpublished?: string[] }} [options]
 * `publishTimes` are the dates already known. Without them the npm record (about 78 MB) is always fetched; with them it
 * is fetched only when `fetchMissingTimes` is set and a changelog version has no known date. `resolveMissingFromTags` is
 * the browser's alternative: releases newer than the newest known date get their date from the git tag instead.
 * `unpublished` lists changelog versions npm skipped, which never get a date and must not trigger lookups.
 * @returns {Promise<FetchResult & { dates: Record<string, string>, unpublished: string[] }>} `dates` is the publish time of every changelog version with one.
 */
export async function fetchCli({
  fetchImpl = fetch,
  now = new Date(),
  publishTimes,
  fetchMissingTimes = false,
  resolveMissingFromTags = false,
  unpublished = [],
} = {}) {
  const versions = parseCliChangelog(await getText(fetchImpl, CLI_CHANGELOG_RAW_URL));
  if (versions.length === 0) throw new Error('CLI changelog has no Minor or Major entries');
  let times = publishTimes ?? {};
  const skipped = new Set(unpublished);
  const missing = versions.some(({ version }) => !hasText(times[version]) && !skipped.has(version));
  if (!publishTimes || (fetchMissingTimes && missing)) {
    const npmTimes = await fetchCliPublishTimes(fetchImpl);
    times = { ...times, ...npmTimes };
    // npm publishes in order, so a changelog version with no time that sits below a published one was skipped for good.
    const npmVersions = Object.keys(npmTimes).filter((key) => /^\d/.test(key));
    for (const { version } of versions) {
      if (!hasText(times[version]) && npmVersions.some((published) => compareVersions(published, version) > 0)) {
        skipped.add(version);
      }
    }
  } else if (resolveMissingFromTags && missing) {
    // The changelog is newest first, so the versions above the first dated one were released since the snapshot.
    const added = [];
    for (const { version } of versions) {
      if (skipped.has(version)) continue;
      if (hasText(times[version])) break;
      added.push(version);
    }
    const lookups = added.slice(0, MAX_TAG_LOOKUPS);
    const resolved = await Promise.allSettled(lookups.map((version) => fetchCliTagDate(version, fetchImpl)));
    times = { ...times };
    resolved.forEach((result, index) => {
      if (result.status === 'fulfilled') times[lookups[index]] = result.value;
    });
  }
  const entries = pruneWindow(buildCliEntries(versions, times), now);
  const dates = {};
  for (const { version } of versions) if (hasText(times[version])) dates[version] = times[version];
  return { entries, floorDate: null, dates, unpublished: [...skipped] };
}

/**
 * Lays a partial refresh over the snapshot. When the refresh stopped short of the window (`floorDate` set), the
 * floor day may be incomplete. Prefer the snapshot for that day when it has an entry, or keep the
 * fetched entry when it is the only one available. Older days come from the snapshot.
 * An `authoritative` source (the web feed) never imports snapshot entries, even at its page limit: a note it no
 * longer lists must not survive, so the result is only what was fetched.
 * @param {FeedEntry[]} snapshot
 * @param {FetchResult} fresh
 * @param {{ authoritative?: boolean }} [options]
 */
export function mergeRefresh(snapshot, fresh, { authoritative = false } = {}) {
  if (authoritative || !fresh.floorDate) return fresh.entries;
  const floor = fresh.floorDate;
  const snapshotHasFloorDay = snapshot.some((entry) => entry.date === floor);
  const freshDays = fresh.entries.filter((entry) => snapshotHasFloorDay ? entry.date > floor : entry.date >= floor);
  return [...freshDays, ...snapshot.filter((entry) => entry.date <= floor)];
}
