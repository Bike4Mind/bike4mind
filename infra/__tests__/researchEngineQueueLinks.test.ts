/**
 * @vitest-environment node
 *
 * infra/ is an SST program and does not load outside `sst`, so the link lists are text-matched.
 * researchTaskJobs enqueues through the directly linked `researchEngineQueue` resource, so every function
 * that enqueues to it (researchTaskJobs callers and the scheduler cron) must link that resource. The
 * `sourceQueueUrls` registry is linked on the web function only.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const INFRA = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file: string) => readFileSync(path.join(INFRA, file), 'utf8');

/** The `link: [...]` list of the first block that follows `anchor`. */
const linkListAfter = (source: string, anchor: string): string => {
  const start = source.indexOf(anchor);
  expect(start, `anchor not found: ${anchor}`).toBeGreaterThanOrEqual(0);
  const match = /link:\s*\[([^\]]*)\]/.exec(source.slice(start));
  expect(match, `no link list after: ${anchor}`).not.toBeNull();
  return match![1];
};

const hasLink = (list: string, name: string) => new RegExp(`(^|[\\s,])${name}(\\s*,|\\s*$)`).test(list);

describe('research task enqueue dependencies', () => {
  it('resolves the queue URL from the directly linked resource, not the sourceQueueUrls registry', () => {
    const source = readFileSync(path.resolve(INFRA, '../packages/server-utils/src/utils/researchTasks.ts'), 'utf8');
    expect(source).toContain('Resource.researchEngineQueue.url');
    expect(source).not.toContain('getSourceQueueUrl');
  });

  it('links researchEngineQueue on the research engine subscriber', () => {
    const list = linkListAfter(read('queues.ts'), 'researchEngineQueue.subscribe(');
    expect(hasLink(list, 'researchEngineQueue')).toBe(true);
  });

  it('links researchEngineQueue on the cron function', () => {
    expect(hasLink(linkListAfter(read('cron.ts'), 'scheduleTaskCron'), 'researchEngineQueue')).toBe(true);
  });

  it('links researchEngineQueue on the web function', () => {
    // web.ts's link list has comments with brackets in them, so cut it at its own closing line instead of
    // the first `]`. The entry may sit anywhere in the list; a commented-out one does not count.
    const source = read('web.ts');
    const start = source.indexOf('\n    link: [');
    expect(start, 'web link list not found').toBeGreaterThanOrEqual(0);
    const list = source.slice(start, source.indexOf('\n    ],', start));
    expect(list).toMatch(/^\s+researchEngineQueue,\s*$/m);
  });
});
