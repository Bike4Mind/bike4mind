// Writes src/data/whats-new.json, the snapshot the What's new page renders before (and without) JavaScript.
// A product whose fetch fails keeps its entries from the last committed snapshot, and this script never
// fails the build.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchCli, fetchDesktop, fetchWeb } from '../src/components/WhatsNewFeed/feed.mjs';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'data', 'whats-new.json');
const TIMEOUT_MS = 180_000;

const emptySnapshot = () => ({
  web: { fetchedAt: null, entries: [] },
  desktop: { fetchedAt: null, entries: [] },
  cli: { fetchedAt: null, entries: [], dates: {} },
});

/** Fetch with a deadline, so a hung source cannot stall the build. */
const timedFetch = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });

async function main() {
  let snapshot;
  try {
    snapshot = { ...emptySnapshot(), ...JSON.parse(readFileSync(OUT, 'utf8')) };
  } catch {
    snapshot = emptySnapshot();
  }

  const now = new Date();
  const sources = [
    ['web', () => fetchWeb({ fetchImpl: timedFetch, now })],
    ['desktop', () => fetchDesktop({ fetchImpl: timedFetch, now })],
    ['cli', () => fetchCli({ fetchImpl: timedFetch, now })],
  ];
  const results = await Promise.allSettled(sources.map(([, run]) => run()));

  let updated = false;
  results.forEach((result, index) => {
    const name = sources[index][0];
    if (result.status === 'rejected') {
      console.warn(`[whats-new] ${name}: fetch failed, keeping the last snapshot (${result.reason?.message ?? result.reason})`);
      return;
    }
    const { entries, dates, floorDate } = result.value;
    if (floorDate) console.warn(`[whats-new] ${name}: older than ${floorDate} not fetched (page limit reached)`);
    snapshot[name] = { fetchedAt: now.toISOString(), entries, ...(dates && { dates }) };
    console.log(`[whats-new] ${name}: ${entries.length} entries`);
    updated = true;
  });

  if (updated) {
    mkdirSync(dirname(OUT), { recursive: true });
    writeFileSync(OUT, `${JSON.stringify(snapshot, null, 2)}\n`);
  }
}

main().catch((error) => {
  console.warn(`[whats-new] snapshot not refreshed (${error?.message ?? error})`);
});
