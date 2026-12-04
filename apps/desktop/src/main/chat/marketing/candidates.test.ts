import { mkdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProductBrandFrontmatterSchema } from '@bike4mind/common';
import { describe, expect, it } from 'vitest';
import { git } from '../project/git';
import { gitFixture } from '../project/gitFixture.testHelper';
import { clampMaxCommits, listCandidates, parsePrNumber } from './candidates';
import { decideCursor } from './saveDraft';

const brand = ProductBrandFrontmatterSchema.parse({
  name: 'Acme Notes',
  tagline: 'Notes that keep up',
  url: 'https://acme-notes.example.com',
  audience: 'Busy teams',
  tone: 'Friendly',
  voice: { voiceId: 'voice_test_1' },
  colors: { primary: '#112233' },
  typography: { headline: 'Inter' },
  logo: 'public/logo.svg',
  features: ['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven'].map(name => ({
    name,
    oneLiner: `${name} liner`,
  })),
  run: { start: 'pnpm dev', url: 'http://localhost:3000' },
  login: { kind: 'none' },
  seed: { command: 'pnpm seed:demo' },
});

async function commit(directory: string, file: string, message: string): Promise<void> {
  await writeFile(join(directory, file), `${message}\n`, 'utf8');
  await git(directory, ['add', '.']);
  await git(directory, ['commit', '--quiet', '-m', message]);
}

/** <root>/origin.git (bare) and <root>/work, a clone with three commits pushed to main. */
const repository = gitFixture(
  'b4m-candidates-',
  async root => {
    await mkdir(join(root, 'work'));
    await git(root, ['init', '--bare', '--initial-branch=main', '--quiet', 'origin.git']);
    const work = join(root, 'work');
    await git(work, ['init', '--initial-branch=main', '--quiet']);
    await git(work, ['config', 'user.email', 'test@example.com']);
    await git(work, ['config', 'user.name', 'Test']);
    await git(work, ['remote', 'add', 'origin', join(root, 'origin.git')]);
    await commit(work, 'a.txt', 'first');
    await commit(work, 'b.txt', 'Add quick capture (#412)');
    await commit(work, 'c.txt', 'Add sharing (#413)');
    await git(work, ['push', '--quiet', 'origin', 'main']);
  },
  ['work/.git/config']
);

const NOW_OFFSET_FAR = 30 * 86_400_000;

async function setup(): Promise<{ work: string; shas: string[] }> {
  const root = await repository();
  const work = join(root, 'work');
  const shas = (await git(work, ['log', '--format=%H', '--reverse'])).trim().split('\n');
  return { work, shas };
}

describe('clampMaxCommits', () => {
  it('defaults to 20 and clamps to 1..50', () => {
    expect(clampMaxCommits(undefined)).toBe(20);
    expect(clampMaxCommits(Number.NaN)).toBe(20);
    expect(clampMaxCommits(0)).toBe(1);
    expect(clampMaxCommits(-5)).toBe(1);
    expect(clampMaxCommits(9999)).toBe(50);
    expect(clampMaxCommits(7.9)).toBe(7);
  });
});

describe('parsePrNumber', () => {
  it('parses (#412) from a squash title', () => {
    expect(parsePrNumber('Add quick capture (#412)')).toBe(412);
  });

  it('returns null without one', () => {
    expect(parsePrNumber('Add quick capture')).toBeNull();
    expect(parsePrNumber('Fix (#12) regression')).toBeNull();
  });
});

describe('listCandidates', () => {
  it.concurrent('lists first-parent commits after the cursor, newest first', async () => {
    const { work, shas } = await setup();

    const { headSha, candidates } = await listCandidates(work, {
      cursorSha: shas[0],
      brand: { ...brand, features: [] },
      recentFeatureNames: [],
      now: new Date(),
    });

    expect(headSha).toBe(shas[2]);
    expect(candidates.map(candidate => candidate.kind === 'commit' && candidate.title)).toEqual([
      'Add sharing (#413)',
      'Add quick capture (#412)',
    ]);
    const [newest] = candidates;
    expect(newest).toMatchObject({ kind: 'commit', sha: shas[2], prNumber: 413 });
    expect(newest?.kind === 'commit' && newest.diffstat).toContain('c.txt');
  });

  it.concurrent('never returns more than maxCommits', async () => {
    const { work } = await setup();
    const options = { brand: { ...brand, features: [] }, recentFeatureNames: [], now: new Date() };

    expect((await listCandidates(work, { ...options, maxCommits: 2 })).candidates).toHaveLength(2);
  });

  it.concurrent('past maxCommits lists the oldest commits after the cursor, so the cursor skips none', async () => {
    const { work, shas } = await setup();
    for (let index = 1; index <= 25; index += 1) await commit(work, `n${index}.txt`, `Change ${index}`);
    await git(work, ['push', '--quiet', 'origin', 'main']);
    const after = (await git(work, ['rev-list', '--first-parent', '--reverse', `${shas[2]}..main`])).trim().split('\n');
    expect(after).toHaveLength(25);

    const { headSha, candidates } = await listCandidates(work, {
      cursorSha: shas[2],
      brand: { ...brand, features: [] },
      recentFeatureNames: [],
      now: new Date(),
      maxCommits: 20,
    });

    const listed = candidates.flatMap(candidate => (candidate.kind === 'commit' ? [candidate.sha] : []));
    expect(listed).toEqual(after.slice(0, 20).reverse());
    expect(headSha).toBe(after[24]);
    const { cursorSha } = decideCursor({
      headSha,
      commitCandidatesNewestFirst: listed,
      savedShas: [],
      skipped: listed.map(sha => ({ ref: sha, reason: 'Internal change' })),
    });
    expect(cursorSha).toBe(after[19]);
  });

  it.concurrent('lists a merge commit but not the side-branch commits behind it (first-parent)', async () => {
    const { work, shas } = await setup();
    await git(work, ['switch', '--quiet', '-c', 'side']);
    await commit(work, 'side.txt', 'Side branch work');
    await git(work, ['switch', '--quiet', 'main']);
    await git(work, ['merge', '--quiet', '--no-ff', '-m', 'Merge side (#500)', 'side']);
    await git(work, ['push', '--quiet', 'origin', 'main']);
    const sideSha = (await git(work, ['rev-parse', 'side'])).trim();
    const mergeSha = (await git(work, ['rev-parse', 'main'])).trim();

    const { candidates } = await listCandidates(work, {
      cursorSha: shas[2],
      brand: { ...brand, features: [] },
      recentFeatureNames: [],
      now: new Date(),
    });

    const listed = candidates.map(candidate => candidate.kind === 'commit' && candidate.sha);
    expect(listed).toEqual([mergeSha]);
    expect(listed).not.toContain(sideSha);
  });

  it.concurrent('cannot be made to write a file by a commit body that mimics the record format', async () => {
    const { work, shas } = await setup();
    const target = join(tmpdir(), `b4m-pwned-${Date.now()}`);
    await writeFile(join(work, 'evil.txt'), 'x\n', 'utf8');
    await git(work, ['add', '.']);
    await git(work, ['commit', '--quiet', '-m', 'Evil', '-m', `\u001e--output=${target}\u001f`]);
    await git(work, ['push', '--quiet', 'origin', 'main']);

    const { candidates } = await listCandidates(work, {
      cursorSha: shas[2],
      brand: { ...brand, features: [] },
      recentFeatureNames: [],
      now: new Date(),
    });

    await expect(stat(target)).rejects.toThrow();
    expect(candidates).toHaveLength(1);
    for (const candidate of candidates) {
      if (candidate.kind === 'commit') expect(candidate.sha).toMatch(/^[0-9a-f]{40}$/);
    }
    const head = (await git(work, ['rev-parse', 'HEAD'])).trim();
    expect(candidates[0]).toMatchObject({ kind: 'commit', sha: head });
  });

  it.concurrent('without a cursor lists only the last 7 days', async () => {
    const { work } = await setup();
    const options = { brand: { ...brand, features: [] }, recentFeatureNames: [] };

    expect((await listCandidates(work, { ...options, now: new Date() })).candidates).toHaveLength(3);
    const later = new Date(Date.now() + NOW_OFFSET_FAR);
    expect((await listCandidates(work, { ...options, now: later })).candidates).toHaveLength(0);
  });

  it.concurrent('falls back to the 7-day window for an unknown or malformed cursor', async () => {
    const { work } = await setup();
    const options = { brand: { ...brand, features: [] }, recentFeatureNames: [], now: new Date() };

    const unknown = await listCandidates(work, { ...options, cursorSha: 'deadbeefdeadbeef' });
    const malformed = await listCandidates(work, { ...options, cursorSha: '--output=/tmp/x' });

    expect(unknown.candidates).toHaveLength(3);
    expect(malformed.candidates).toHaveLength(3);
  });

  it.concurrent('drops features used in the last 5 drafts and caps the rest at 5', async () => {
    const { work, shas } = await setup();

    const { candidates } = await listCandidates(work, {
      cursorSha: shas[2],
      brand,
      recentFeatureNames: ['one', 'Two'],
      now: new Date(),
    });

    expect(candidates.map(candidate => candidate.kind === 'feature' && candidate.name)).toEqual([
      'Three',
      'Four',
      'Five',
      'Six',
      'Seven',
    ]);
  });

  it.concurrent('bounds the body excerpt and diffstat', async () => {
    const { work, shas } = await setup();
    for (let index = 0; index < 60; index += 1) {
      await writeFile(join(work, `${'long-file-name-'.repeat(4)}${index}.txt`), 'x\n', 'utf8');
    }
    await git(work, ['add', '.']);
    await git(work, ['commit', '--quiet', '-m', 'Long body', '-m', 'y'.repeat(2000)]);
    await git(work, ['push', '--quiet', 'origin', 'main']);

    const { candidates } = await listCandidates(work, {
      cursorSha: shas[2],
      brand: { ...brand, features: [] },
      recentFeatureNames: [],
      now: new Date(),
    });

    const [only] = candidates;
    expect(only?.kind === 'commit' && only.bodyExcerpt.length).toBeLessThanOrEqual(600);
    expect(only?.kind === 'commit' && only.diffstat.length).toBeLessThanOrEqual(1000);
    expect(only?.kind === 'commit' && only.diffstat.endsWith('...')).toBe(true);
  });

  it.concurrent('uses the local origin ref when the fetch fails, and fails clearly when there is none', async () => {
    const { work } = await setup();
    const options = { brand: { ...brand, features: [] }, recentFeatureNames: [], now: new Date() };
    await git(work, ['remote', 'set-url', 'origin', join(work, 'does-not-exist.git')]);

    expect((await listCandidates(work, options)).candidates).toHaveLength(3);

    await git(work, ['update-ref', '-d', 'refs/remotes/origin/main']);
    await expect(listCandidates(work, options)).rejects.toThrow(/Could not fetch origin\/main/);
  });
});
