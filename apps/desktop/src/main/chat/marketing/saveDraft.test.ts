import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StudioCompositionCreateBody } from '@bike4mind/common';
import { FileTooLargeError } from '../files/FilesApiClient';
import { MAX_REDOS, MAX_UPLOADS_PER_DRAFT } from './caps';
import { MarketingStore, marketingStatePath } from './MarketingStore';
import { decideCursor, saveDraft, type DraftInput, type SaveDraftDeps, type SaveDraftRun } from './saveDraft';

const PRODUCT = 'abcdef012345';
const NOW = new Date('2026-12-04T10:00:00.000Z');
const SHA = 'a1b2c3d4e5f6';

type Harness = {
  deps: SaveDraftDeps;
  run: SaveDraftRun;
  input: DraftInput;
  folder: string;
  upload: ReturnType<typeof vi.fn>;
  create: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  store: MarketingStore;
};

async function harness(overrides: { maxDraftsPerDay?: number } = {}): Promise<Harness> {
  const base = await mkdtemp(join(tmpdir(), 'b4m-save-draft-'));
  const folder = join(base, 'run');
  await mkdir(folder);
  const make = async (name: string): Promise<string> => {
    const path = join(folder, name);
    await writeFile(path, name);
    return path;
  };
  const store = new MarketingStore(marketingStatePath(base));
  await store.load();
  await store.setProduct(PRODUCT, { root: '/repos/acme-notes', enabled: true });
  let counter = 0;
  const upload = vi.fn(async () => ({ id: `file-${++counter}` }));
  const create = vi.fn(async (_body: StudioCompositionCreateBody) => ({ id: 'prod-new' }));
  const update = vi.fn(async () => ({}));
  const input: DraftInput = {
    title: 'Acme Notes ships folders',
    angle: 'launch_clip',
    item: { kind: 'commit', sha: SHA, prNumber: 42 },
    footage: 'real',
    scenes: [
      { title: 'Hook', voiceLine: 'Folders are here.', screenshots: [await make('a.png'), await make('b.png')] },
      { title: 'Detail', screenshots: [await make('c.png')] },
    ],
    cuts: [
      { aspect: '9:16', videoPath: await make('v.mp4'), posterPath: await make('v.jpg'), durationMs: 20_000 },
      { aspect: '16:9', videoPath: await make('w.mp4'), posterPath: await make('w.jpg'), durationMs: 20_000 },
    ],
    socialCopy: { x: 'x', linkedin: 'l', instagram: 'i', tiktok: 't' },
    brief: 'Folders landed.',
  };
  return {
    deps: {
      files: { upload } as unknown as SaveDraftDeps['files'],
      productions: { create, update } as unknown as SaveDraftDeps['productions'],
      store,
      now: () => NOW,
      maxDraftsPerDay: overrides.maxDraftsPerDay ?? 2,
    },
    run: { productId: PRODUCT, productName: 'Acme Notes', runId: 'run-1', runFolder: folder },
    input,
    folder,
    upload,
    create,
    update,
    store,
  };
}

function ledgerDrafts(store: MarketingStore) {
  return store.current().products[PRODUCT]?.ledger.drafts ?? [];
}

describe('saveDraft', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await harness();
  });

  it('creates a needs_review product_story with shots, deliverables and copy', async () => {
    await expect(saveDraft(h.deps, h.run, h.input)).resolves.toEqual({ productionId: 'prod-new' });

    const body = h.create.mock.calls[0]?.[0] as StudioCompositionCreateBody;
    expect(body).toMatchObject({
      title: 'Acme Notes ships folders',
      template: 'product_story',
      brief: { summary: 'Folders landed.' },
      review: { status: 'needs_review' },
      source: {
        kind: 'repo',
        product: 'Acme Notes',
        prNumber: 42,
        commitSha: SHA,
        angle: 'launch_clip',
        footage: 'real',
        runId: 'run-1',
      },
      socialCopy: h.input.socialCopy,
    });
    expect(body.shots).toEqual([
      {
        id: 'scene-1',
        title: 'Hook',
        voiceLine: 'Folders are here.',
        fileIds: ['file-1', 'file-2'],
        chosenFileId: 'file-1',
      },
      { id: 'scene-2', title: 'Detail', fileIds: ['file-3'], chosenFileId: 'file-3' },
    ]);
    expect(body.deliverables).toEqual([
      { aspectRatio: '9:16', fileId: 'file-4', posterFileId: 'file-5', durationMs: 20_000 },
      { aspectRatio: '16:9', fileId: 'file-6', posterFileId: 'file-7', durationMs: 20_000 },
    ]);
    expect(body.timeline?.outputs.map(output => output.aspectRatio)).toEqual(['9:16', '16:9']);
    expect(h.upload.mock.calls.map(call => call[1])).toEqual([
      'image/png',
      'image/png',
      'image/png',
      'video/mp4',
      'image/jpeg',
      'video/mp4',
      'image/jpeg',
    ]);
  });

  it('appends the ledger entry with the commit sha and depth 0', async () => {
    await saveDraft(h.deps, h.run, h.input);

    expect(ledgerDrafts(h.store)).toEqual([
      { productionId: 'prod-new', angle: 'launch_clip', savedAt: NOW.toISOString(), chainDepth: 0, commitSha: SHA },
    ]);
  });

  it('records the feature name for a feature item', async () => {
    await saveDraft(h.deps, h.run, { ...h.input, angle: 'did_you_know', item: { kind: 'feature', name: 'Folders' } });

    expect(ledgerDrafts(h.store)[0]).toMatchObject({ feature: 'Folders', chainDepth: 0 });
    expect(ledgerDrafts(h.store)[0]).not.toHaveProperty('commitSha');
    expect((h.create.mock.calls[0]?.[0] as StudioCompositionCreateBody).source).not.toHaveProperty('commitSha');
  });

  it('uploads nothing when the daily cap is reached', async () => {
    const capped = await harness({ maxDraftsPerDay: 1 });
    await capped.store.appendDraft(PRODUCT, {
      productionId: 'p0',
      angle: 'launch_clip',
      savedAt: NOW.toISOString(),
      chainDepth: 0,
    });

    await expect(saveDraft(capped.deps, capped.run, capped.input)).rejects.toThrow(/daily draft cap/);
    expect(capped.upload).not.toHaveBeenCalled();
    expect(capped.create).not.toHaveBeenCalled();
  });

  it('refuses a redo past the redo cap before uploading', async () => {
    const run = { ...h.run, supersedes: { id: 'prod-old', depth: MAX_REDOS, note: 'again' } };

    await expect(saveDraft(h.deps, run, h.input)).rejects.toThrow(/redo limit/);
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('refuses a screenshot outside the run folder', async () => {
    const outside = join(await mkdtemp(join(tmpdir(), 'b4m-outside-')), 'x.png');
    await writeFile(outside, 'x');
    h.input.scenes[0]?.screenshots.push(outside);

    await expect(saveDraft(h.deps, h.run, h.input)).rejects.toThrow(/outside the run folder/);
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('refuses a symlink that escapes the run folder', async () => {
    const outside = join(await mkdtemp(join(tmpdir(), 'b4m-outside-')), 'x.png');
    await writeFile(outside, 'x');
    const link = join(h.folder, 'link.png');
    await symlink(outside, link);
    h.input.scenes[0]?.screenshots.push(link);

    await expect(saveDraft(h.deps, h.run, h.input)).rejects.toThrow(/outside the run folder/);
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('refuses a draft missing one of the two aspects', async () => {
    h.input.cuts = h.input.cuts.slice(0, 1);

    await expect(saveDraft(h.deps, h.run, h.input)).rejects.toThrow(/9:16 cut and one 16:9/);
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('refuses up front when the draft would exceed the upload cap', async () => {
    const shot = h.input.scenes[0]?.screenshots[0] ?? '';
    h.input.scenes = Array.from({ length: 3 }, (_, scene) => ({
      title: `Scene ${scene}`,
      screenshots: Array.from({ length: 13 }, () => shot),
    }));
    expect(3 * 13 + 4).toBeGreaterThan(MAX_UPLOADS_PER_DRAFT);

    await expect(saveDraft(h.deps, h.run, h.input)).rejects.toThrow(/exceeds the 40-file limit/);
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('surfaces FileTooLargeError with the server limit and saves nothing', async () => {
    h.upload.mockRejectedValueOnce(new FileTooLargeError('v.mp4', 10 * 1024 * 1024, 30 * 1024 * 1024));

    await expect(saveDraft(h.deps, h.run, h.input)).rejects.toMatchObject({
      name: 'FileTooLargeError',
      limitBytes: 10 * 1024 * 1024,
    });
    expect(h.create).not.toHaveBeenCalled();
    expect(ledgerDrafts(h.store)).toEqual([]);
  });

  it('creates nothing when an upload fails part-way', async () => {
    h.upload.mockResolvedValueOnce({ id: 'file-ok' }).mockRejectedValueOnce(new Error('network down'));

    await expect(saveDraft(h.deps, h.run, h.input)).rejects.toThrow('network down');
    expect(h.create).not.toHaveBeenCalled();
    expect(ledgerDrafts(h.store)).toEqual([]);
  });

  it('marks the superseded production rejected with the redo note, at the next chain depth', async () => {
    const run = { ...h.run, supersedes: { id: 'prod-old', depth: 1, note: 'Too long' } };

    await saveDraft(h.deps, run, h.input);

    expect((h.create.mock.calls[0]?.[0] as StudioCompositionCreateBody).source).toMatchObject({
      supersedes: 'prod-old',
    });
    expect(h.update).toHaveBeenCalledWith(
      'prod-old',
      { review: { status: 'rejected', note: 'Too long', decidedAt: NOW } },
      expect.any(String)
    );
    expect(h.create.mock.invocationCallOrder[0]).toBeLessThan(h.update.mock.invocationCallOrder[0] ?? 0);
    expect(ledgerDrafts(h.store)[0]?.chainDepth).toBe(2);
  });

  it('keeps the new draft and logs when marking the superseded one fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    h.update.mockRejectedValueOnce(new Error('patch failed'));
    const run = { ...h.run, supersedes: { id: 'prod-old', depth: 0, note: 'n' } };

    await expect(saveDraft(h.deps, run, h.input)).resolves.toEqual({ productionId: 'prod-new' });
    expect(ledgerDrafts(h.store)).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('patch failed'));
    warn.mockRestore();
  });

  it('does not patch anything when the create fails', async () => {
    h.create.mockRejectedValueOnce(new Error('create failed'));
    const run = { ...h.run, supersedes: { id: 'prod-old', depth: 0, note: 'n' } };

    await expect(saveDraft(h.deps, run, h.input)).rejects.toThrow('create failed');
    expect(h.update).not.toHaveBeenCalled();
    expect(ledgerDrafts(h.store)).toEqual([]);
  });
});

describe('decideCursor', () => {
  const skip = (ref: string, reason: string) => ({ ref, reason });

  it('advances to head when there were no commit candidates', () => {
    expect(decideCursor({ headSha: 'head', commitCandidatesNewestFirst: [], savedShas: [], skipped: [] })).toEqual({
      cursorSha: 'head',
    });
  });

  it('stays put with no candidates and no known head', () => {
    expect(decideCursor({ commitCandidatesNewestFirst: [], savedShas: [], skipped: [] })).toEqual({});
  });

  it('advances to the newest commit whose older commits are all handled', () => {
    expect(
      decideCursor({
        headSha: 'head',
        commitCandidatesNewestFirst: ['c3', 'c2', 'c1'],
        savedShas: ['c1'],
        skipped: [skip('c2', 'docs only'), skip('c3', 'chore')],
      })
    ).toEqual({ cursorSha: 'c3' });
    expect(
      decideCursor({ commitCandidatesNewestFirst: ['c3', 'c2', 'c1'], savedShas: ['c1', 'c3'], skipped: [] })
    ).toEqual({ cursorSha: 'c1' });
  });

  it('keeps the cursor when the oldest commit is unhandled', () => {
    expect(
      decideCursor({ headSha: 'head', commitCandidatesNewestFirst: ['c2', 'c1'], savedShas: ['c2'], skipped: [] })
    ).toEqual({});
  });

  it('ignores a skip with an empty reason', () => {
    expect(decideCursor({ commitCandidatesNewestFirst: ['c1'], savedShas: [], skipped: [skip('c1', '  ')] })).toEqual(
      {}
    );
  });

  it('is not moved by feature candidates', () => {
    expect(
      decideCursor({ commitCandidatesNewestFirst: ['c1'], savedShas: [], skipped: [skip('feature:Folders', 'seen')] })
    ).toEqual({});
  });
});
