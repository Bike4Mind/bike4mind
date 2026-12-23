// Writes src/data/whats-new.json, the snapshot the What's new page renders before (and without) JavaScript.
// A product whose fetch fails keeps its entries from the last committed snapshot, and this script never
// fails the build.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { entriesForSnapshot, fetchCli, fetchDesktop, fetchWeb } from '../src/components/WhatsNewFeed/feed.mjs';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'data', 'whats-new.json');
const TIMEOUT_MS = 180_000;

const emptySnapshot = () => ({
  web: { fetchedAt: null, entries: [] },
  desktop: { fetchedAt: null, entries: [] },
  cli: { fetchedAt: null, entries: [], dates: {}, unpublished: [] },
});

const GITHUB_TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;

/** Fetch with a deadline, so a hung source cannot stall the build. A GitHub token, when set, goes to api.github.com only. */
const timedFetch = (url, init = {}) => {
  const headers = { ...init.headers };
  if (GITHUB_TOKEN && new URL(url).hostname === 'api.github.com') headers.Authorization = `Bearer ${GITHUB_TOKEN}`;
  return fetch(url, { ...init, headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
};

const withoutFetchTimes = (snapshot) =>
  JSON.stringify(Object.fromEntries(Object.entries(snapshot).map(([name, source]) => [name, { ...source, fetchedAt: null }])));

async function main() {
  let snapshot;
  try {
    snapshot = { ...emptySnapshot(), ...JSON.parse(readFileSync(OUT, 'utf8')) };
  } catch {
    snapshot = emptySnapshot();
  }
  const before = withoutFetchTimes(snapshot);

  const now = new Date();
  const sources = [
    ['web', () => fetchWeb({ fetchImpl: timedFetch, now })],
    ['desktop', () => fetchDesktop({ fetchImpl: timedFetch, now })],
    ['cli', () => fetchCli({
        fetchImpl: timedFetch,
        now,
        publishTimes: snapshot.cli.dates ?? {},
        fetchMissingTimes: true,
        unpublished: snapshot.cli.unpublished ?? [],
      })],
  ];
  const results = await Promise.allSettled(sources.map(([, run]) => run()));

  let updated = false;
  results.forEach((result, index) => {
    const name = sources[index][0];
    if (result.status === 'rejected') {
      const reason = String(result.reason?.message ?? result.reason);
      console.warn(`[whats-new] ${name}: fetch failed, keeping the last snapshot (${reason})`);
      // stdout, so the runner turns it into a job annotation instead of leaving it buried in the log
      if (process.env.GITHUB_ACTIONS === 'true') {
        console.log(`::warning title=whats-new snapshot fallback::${name} fetch failed, kept the committed snapshot (${reason.replace(/%/g, '%25').replace(/\s+/g, ' ')})`);
      }
      return;
    }
    const { dates, unpublished, floorDate } = result.value;
    if (floorDate) console.warn(`[whats-new] ${name}: older than ${floorDate} not fetched (page limit reached)`);
    const entries = entriesForSnapshot(name, snapshot[name].entries ?? [], result.value, now);
    snapshot[name] = { fetchedAt: now.toISOString(), entries, ...(dates && { dates }), ...(unpublished && { unpublished }) };
    console.log(`[whats-new] ${name}: ${entries.length} entries`);
    updated = true;
  });

  // Rewriting only the fetch times would leave a tracked file modified after every local build.
  if (updated && withoutFetchTimes(snapshot) === before) {
    console.log('[whats-new] snapshot content unchanged, file left as is');
  } else if (updated) {
    mkdirSync(dirname(OUT), { recursive: true });
    writeFileSync(OUT, `${JSON.stringify(snapshot, null, 2)}\n`);
  }
}

main().catch((error) => {
  console.warn(`[whats-new] snapshot not refreshed (${error?.message ?? error})`);
});
