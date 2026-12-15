/**
 * @vitest-environment node
 *
 * Pins the contributed-queue spreads in the web links: a contributed pair gets its DLQ URL into
 * `dlqUrls` and its source queue URL into `sourceQueueUrls` only through these spreads.
 *
 * Text-matched, not executed: infra/ is an SST program and does not load outside `sst`.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WEB = readFileSync(path.join(REPO_ROOT, 'infra/web.ts'), 'utf8')
  .split('\n')
  .filter(line => !line.trim().startsWith('//'))
  .join('\n');

function linkableBlock(name: string): string {
  const start = WEB.indexOf(`new sst.Linkable('${name}'`);
  expect(start, `Linkable '${name}' not found in infra/web.ts`).toBeGreaterThanOrEqual(0);
  const end = WEB.indexOf('\n});', start);
  expect(end).toBeGreaterThan(start);
  return WEB.slice(start, end);
}

const spread = (field: 'spec.label' | 'spec.name', url: 'dlq.url' | 'queue.url') =>
  new RegExp(
    String.raw`\.\.\.Object\.fromEntries\(\s*Object\.values\(contributedQueues\)\.map\(\(\{\s*spec,\s*` +
      url.split('.')[0] +
      String.raw`\s*\}\)\s*=>\s*\[` +
      field.replace('.', String.raw`\.`) +
      String.raw`,\s*` +
      url.replace('.', String.raw`\.`) +
      String.raw`\]\)\)`
  );

describe('contributed queue links in infra/web.ts', () => {
  it('spreads each contributed DLQ URL into dlqUrls, keyed by its label', () => {
    expect(linkableBlock('dlqUrls')).toMatch(spread('spec.label', 'dlq.url'));
  });

  it('spreads each contributed source queue URL into sourceQueueUrls, keyed by its name', () => {
    expect(linkableBlock('sourceQueueUrls')).toMatch(spread('spec.name', 'queue.url'));
  });
});
