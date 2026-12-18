import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Static guard for the invariant in campaignSendSafeguards: every file that puts a campaign on
 * emailJobQueue runs a send check first. The route tests mock the check, so a new producer would
 * pass them ungated; a directory walk catches the producer that no fixed list names.
 */

// packages/server-utils/src/email -> the repo root is four levels up.
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const SEARCH_ROOTS = ['apps/client/server', 'apps/client/pages', 'apps/workers/src', 'packages/server-utils/src'];

const ENQUEUE = /sendToQueue\s*\(\s*(getSourceQueueUrl\(\s*['"]emailJobQueue['"]\s*\)|Resource\.emailJobQueue\.url)/;
const GATE = /assert(Scheduled)?CampaignSendAllowed\s*\(/;

function* walkTsFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '__tests__') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* walkTsFiles(full);
    } else if (entry.name.endsWith('.ts') && !entry.name.includes('.test.')) {
      yield full;
    }
  }
}

const producers = SEARCH_ROOTS.flatMap(root => [...walkTsFiles(join(REPO_ROOT, root))])
  .filter(file => ENQUEUE.test(readFileSync(file, 'utf8')))
  .map(file => relative(REPO_ROOT, file));

describe('emailJobQueue producers', () => {
  it('finds the known producers, so the pattern has not gone stale', () => {
    expect(producers).toEqual(
      expect.arrayContaining([
        'apps/client/pages/api/admin/email/jobs/[id]/send.ts',
        'apps/client/pages/api/admin/email/jobs/[id]/start.ts',
        'apps/workers/src/cron/emailCampaignScheduler.ts',
      ])
    );
  });

  it.each(producers)('%s runs a campaign send check', file => {
    expect(readFileSync(join(REPO_ROOT, file), 'utf8')).toMatch(GATE);
  });
});
