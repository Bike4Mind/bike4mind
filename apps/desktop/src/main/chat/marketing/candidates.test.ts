import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ProductBrandFrontmatterSchema } from '@bike4mind/common';
import { describe, expect, it } from 'vitest';
import { git } from '../project/git';
import { gitFixture } from '../project/gitFixture.testHelper';
import { listCandidates, parsePrNumber } from './candidates';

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
  it('lists first-parent commits after the cursor, newest first', async () => {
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

  it('never returns more than maxCommits', async () => {
    const { work } = await setup();
    const options = { brand: { ...brand, features: [] }, recentFeatureNames: [], now: new Date() };

    expect((await listCandidates(work, { ...options, maxCommits: 2 })).candidates).toHaveLength(2);
    expect((await listCandidates(work, { ...options, maxCommits: 0 })).candidates).toHaveLength(1);
    expect((await listCandidates(work, { ...options, maxCommits: 9999 })).candidates).toHaveLength(3);
  });

  it('without a cursor lists only the last 7 days', async () => {
    const { work } = await setup();
    const options = { brand: { ...brand, features: [] }, recentFeatureNames: [] };

    expect((await listCandidates(work, { ...options, now: new Date() })).candidates).toHaveLength(3);
    const later = new Date(Date.now() + NOW_OFFSET_FAR);
    expect((await listCandidates(work, { ...options, now: later })).candidates).toHaveLength(0);
  });

  it('falls back to the 7-day window for an unknown or malformed cursor', async () => {
    const { work } = await setup();
    const options = { brand: { ...brand, features: [] }, recentFeatureNames: [], now: new Date() };

    const unknown = await listCandidates(work, { ...options, cursorSha: 'deadbeefdeadbeef' });
    const malformed = await listCandidates(work, { ...options, cursorSha: '--output=/tmp/x' });

    expect(unknown.candidates).toHaveLength(3);
    expect(malformed.candidates).toHaveLength(3);
  });

  it('drops features used in the last 5 drafts and caps the rest at 5', async () => {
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

  it('bounds the body excerpt and diffstat', async () => {
    const { work, shas } = await setup();
    await writeFile(join(work, 'long.txt'), 'x\n', 'utf8');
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
  });

  it('uses the local origin ref when the fetch fails, and fails clearly when there is none', async () => {
    const { work } = await setup();
    const options = { brand: { ...brand, features: [] }, recentFeatureNames: [], now: new Date() };
    await git(work, ['remote', 'set-url', 'origin', join(work, 'does-not-exist.git')]);

    expect((await listCandidates(work, options)).candidates).toHaveLength(3);

    await git(work, ['update-ref', '-d', 'refs/remotes/origin/main']);
    await expect(listCandidates(work, options)).rejects.toThrow(/Could not fetch origin\/main/);
  });
});
