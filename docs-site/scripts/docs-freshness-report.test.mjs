import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildReport, cutoffDate, formatMarkdown, parseLastReviewed } from './docs-freshness-report.mjs';

const page = (frontMatter) => `---\ntitle: T\n${frontMatter}\n---\n\n# T\n`;

test('parseLastReviewed reads the front-matter date', () => {
  assert.equal(parseLastReviewed(page('last_reviewed: 2026-12-15')), '2026-12-15');
  assert.equal(parseLastReviewed(page("last_reviewed: '2026-12-15'")), '2026-12-15');
  assert.equal(parseLastReviewed(page('last_reviewed: 2026-12-15 # checked')), '2026-12-15');
});

test('parseLastReviewed returns null when absent or outside front matter', () => {
  assert.equal(parseLastReviewed(page('sidebar_position: 1')), null);
  assert.equal(parseLastReviewed('# T\n\nlast_reviewed: 2026-12-15\n'), null);
});

test('parseLastReviewed flags values that are not real dates', () => {
  assert.equal(parseLastReviewed(page('last_reviewed: 2026-02-30')), 'invalid');
  assert.equal(parseLastReviewed(page('last_reviewed: Dec 2026')), 'invalid');
  assert.equal(parseLastReviewed(page('last_reviewed:')), 'invalid');
});

test('cutoffDate goes back whole calendar months', () => {
  assert.equal(cutoffDate('2026-12-15', 6), '2026-06-15');
  assert.equal(cutoffDate('2026-01-10', 1), '2025-12-10');
});

test('buildReport sorts never-reviewed first, then oldest review, and flags stale pages', () => {
  const report = buildReport(
    [
      { path: 'fresh.md', lastReviewed: '2026-12-01', lastCommit: '2026-12-01' },
      { path: 'old.md', lastReviewed: '2025-01-01', lastCommit: '2026-11-01' },
      { path: 'never-b.md', lastReviewed: null, lastCommit: '2026-10-01' },
      { path: 'never-a.md', lastReviewed: null, lastCommit: '2025-10-01' },
      { path: 'bad.md', lastReviewed: 'invalid', lastCommit: '2026-12-01' },
      { path: 'edge.md', lastReviewed: '2026-06-15', lastCommit: '2026-06-15' },
    ],
    { now: '2026-12-15', months: 6 }
  );
  assert.deepEqual(
    report.rows.map((r) => [r.path, r.stale]),
    [
      ['never-a.md', true],
      ['never-b.md', true],
      ['bad.md', true],
      ['old.md', true],
      ['edge.md', false],
      ['fresh.md', false],
    ]
  );
});

test('formatMarkdown writes "never" for a page with no review date', () => {
  const md = formatMarkdown(
    buildReport([{ path: 'a.md', lastReviewed: null, lastCommit: null }], { now: '2026-12-15', months: 6 })
  );
  assert.match(md, /\| a\.md \| never \| uncommitted \| yes \|/);
  assert.match(md, /1 pages\. 0 have a `last_reviewed` date\. 1 were never reviewed/);
});

test('the CLI runs against the real docs tree and exits 0', () => {
  const script = join(dirname(fileURLToPath(import.meta.url)), 'docs-freshness-report.mjs');
  const result = spawnSync(process.execPath, [script, '--json', '--now', '2026-12-15'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.ok(report.rows.length > 0);
  assert.ok(report.rows.some((r) => r.path === 'index.md'));
});

test('the CLI rejects a bad --months value', () => {
  const script = join(dirname(fileURLToPath(import.meta.url)), 'docs-freshness-report.mjs');
  const result = spawnSync(process.execPath, [script, '--months', '0'], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
});
