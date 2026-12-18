#!/usr/bin/env node
// Lists every docs page with its `last_reviewed` front-matter date and its last git commit date,
// oldest review first, and flags pages not reviewed within the threshold. Report only: it never
// fails on stale pages, because most pages have no `last_reviewed` yet (see STYLE.md).
//
//   node scripts/docs-freshness-report.mjs [--months 6] [--json] [--now YYYY-MM-DD]
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_MONTHS = 6;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

// Returns the `last_reviewed` value as written ('YYYY-MM-DD'), 'invalid' when present but not a real
// date, or null when absent.
export function parseLastReviewed(text) {
  const lines = text.split('\n');
  if (lines[0]?.trim() !== '---') return null;
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
  if (end === -1) return null;
  const line = lines.slice(1, end).find((l) => /^last_reviewed:/.test(l));
  if (!line) return null;
  const value = line
    .replace(/^last_reviewed:/, '')
    .replace(/(^|\s)#.*$/, '')
    .trim()
    .replace(/^(["'])(.*)\1$/, '$2');
  return isRealDate(value) ? value : 'invalid';
}

function isRealDate(value) {
  if (!ISO_DATE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

// The date `months` calendar months before `now` (both 'YYYY-MM-DD', UTC).
export function cutoffDate(now, months) {
  const d = new Date(`${now}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - months);
  return d.toISOString().slice(0, 10);
}

// pages: [{ path, lastReviewed, lastCommit }]. Never-reviewed and invalid dates sort first, then the
// oldest review; ties break on the older commit, then the path.
export function buildReport(pages, { now, months = DEFAULT_MONTHS }) {
  const cutoff = cutoffDate(now, months);
  const reviewKey = (p) => (p.lastReviewed && p.lastReviewed !== 'invalid' ? p.lastReviewed : '');
  const rows = pages.map((p) => ({
    ...p,
    stale: reviewKey(p) === '' || reviewKey(p) < cutoff,
  }));
  rows.sort(
    (a, b) =>
      reviewKey(a).localeCompare(reviewKey(b)) ||
      (a.lastCommit ?? '').localeCompare(b.lastCommit ?? '') ||
      a.path.localeCompare(b.path)
  );
  return { now, months, cutoff, rows };
}

export function formatMarkdown(report) {
  const { rows, months, cutoff, now } = report;
  const stale = rows.filter((r) => r.stale).length;
  const reviewed = rows.filter((r) => r.lastReviewed && r.lastReviewed !== 'invalid').length;
  const out = [
    `# Docs freshness report (${now})`,
    '',
    `${rows.length} pages. ${reviewed} have a \`last_reviewed\` date. ${stale} were never reviewed or were last reviewed before ${cutoff} (${months} months).`,
    '',
    '| Page | last_reviewed | Last commit | Stale |',
    '| --- | --- | --- | --- |',
    ...rows.map(
      (r) => `| ${r.path} | ${r.lastReviewed ?? 'never'} | ${r.lastCommit ?? 'uncommitted'} | ${r.stale ? 'yes' : ''} |`
    ),
  ];
  return out.join('\n');
}

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

// One git log pass: the first time a path appears is its most recent commit.
function lastCommitDates(repoRoot, docsDir) {
  const log = execFileSync(
    'git',
    ['log', '--format=commit %cs', '--name-only', '--no-renames', '--', relative(repoRoot, docsDir)],
    { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
  );
  const dates = new Map();
  let current = null;
  for (const line of log.split('\n')) {
    if (line.startsWith('commit ')) current = line.slice('commit '.length);
    else if (line && current && !dates.has(line)) dates.set(line, current);
  }
  return dates;
}

function parseArgs(argv) {
  const args = { months: DEFAULT_MONTHS, json: false, now: new Date().toISOString().slice(0, 10) };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--json') args.json = true;
    else if (argv[i] === '--months') args.months = Number(argv[++i]);
    else if (argv[i] === '--now') args.now = argv[++i];
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  if (!Number.isInteger(args.months) || args.months < 1) throw new Error('--months must be a positive integer');
  if (!isRealDate(args.now)) throw new Error('--now must be a YYYY-MM-DD date');
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const docsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'docs');
  const repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: docsDir, encoding: 'utf8' }).trim();
  const commits = lastCommitDates(repoRoot, docsDir);
  const pages = walk(docsDir)
    .filter((f) => /\.mdx?$/.test(f))
    .map((file) => ({
      path: relative(docsDir, file).split(sep).join('/'),
      lastReviewed: parseLastReviewed(readFileSync(file, 'utf8')),
      lastCommit: commits.get(relative(repoRoot, file).split(sep).join('/')) ?? null,
    }));
  const report = buildReport(pages, args);
  console.log(args.json ? JSON.stringify(report, null, 2) : formatMarkdown(report));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
