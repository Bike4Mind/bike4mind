import { mkdir, mkdtemp, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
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
const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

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

/** `h.input` as a still draft: the video cuts swapped for one written PNG per entry of `aspects`. */
async function asStills(h: Harness, format: 'image' | 'carousel', aspects: ('1:1' | '4:5')[]): Promise<DraftInput> {
  const images = await Promise.all(
    aspects.map(async (aspect, index) => {
      const path = join(h.folder, `still-${index}.png`);
      await writeFile(path, 'png');
      return { aspect, path };
    })
  );
  const { cuts: _cuts, ...rest } = h.input;
  return { ...rest, format, formatReason: 'A small static change.', images };
}

async function unsavedDrafts(folder: string): Promise<string[]> {
  return (await readdir(folder)).filter(name => name.startsWith('unsaved-draft-'));
}

async function readUnsavedDraft(folder: string): Promise<{ runId: string; draft: Record<string, unknown> }> {
  const [name] = await unsavedDrafts(folder);
  if (name === undefined) throw new Error('no unsaved draft was kept');
  return JSON.parse(await readFile(join(folder, name), 'utf8')) as { runId: string; draft: Record<string, unknown> };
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
        fileIds: ['file-5', 'file-6'],
        chosenFileId: 'file-5',
      },
      { id: 'scene-2', title: 'Detail', fileIds: ['file-7'], chosenFileId: 'file-7' },
    ]);
    expect(body.deliverables).toEqual([
      { kind: 'video', aspectRatio: '9:16', fileId: 'file-1', posterFileId: 'file-3', durationMs: 20_000 },
      { kind: 'video', aspectRatio: '16:9', fileId: 'file-2', posterFileId: 'file-4', durationMs: 20_000 },
    ]);
    expect(body.source?.format).toBe('video');
    expect(body.timeline?.outputs.map(output => output.aspectRatio)).toEqual(['9:16', '16:9']);
    // Videos first, so a server that will not store them refuses before anything else is uploaded.
    expect(h.upload.mock.calls.map(call => call[1])).toEqual([
      'video/mp4',
      'video/mp4',
      'image/jpeg',
      'image/jpeg',
      'image/png',
      'image/png',
      'image/png',
    ]);
    // Only the cuts opt in as Studio deliverables, which is what lets the server admit an mp4.
    expect(h.upload.mock.calls.map(call => (call[3] as { purpose?: string }).purpose)).toEqual([
      'studio_deliverable',
      'studio_deliverable',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(await unsavedDrafts(h.folder)).toEqual([]);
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

  it('refuses a second did-you-know draft today without uploading', async () => {
    await h.store.appendDraft(PRODUCT, {
      productionId: 'p0',
      angle: 'did_you_know',
      savedAt: NOW.toISOString(),
      chainDepth: 0,
    });

    await expect(
      saveDraft(h.deps, h.run, { ...h.input, angle: 'did_you_know', item: { kind: 'feature', name: 'Folders' } })
    ).rejects.toThrow(/did-you-know/);
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('refuses two cuts of the same aspect', async () => {
    const [first] = h.input.cuts ?? [];
    if (!first) throw new Error('fixture');
    h.input.cuts = [first, { ...first }];

    await expect(saveDraft(h.deps, h.run, h.input)).rejects.toThrow(/9:16 cut and one 16:9/);
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('saves an image post as 1:1 and 4:5 image deliverables with no posters and no videos', async () => {
    await saveDraft(h.deps, h.run, await asStills(h, 'image', ['1:1', '4:5']));

    const body = h.create.mock.calls[0]?.[0] as StudioCompositionCreateBody;
    expect(body.source?.format).toBe('image');
    expect(body.brief?.summary).toBe('Folders landed.\n\nFormat: image. A small static change.');
    expect(body.deliverables).toEqual([
      { kind: 'image', aspectRatio: '1:1', fileId: 'file-1' },
      { kind: 'image', aspectRatio: '4:5', fileId: 'file-2' },
    ]);
    expect(h.upload.mock.calls.map(call => call[1])).not.toContain('video/mp4');
    expect(h.upload.mock.calls[0]?.[3]).toMatchObject({ purpose: 'studio_deliverable' });
    expect(ledgerDrafts(h.store)).toHaveLength(1);
  });

  it('saves carousel frames in order', async () => {
    await saveDraft(h.deps, h.run, await asStills(h, 'carousel', ['4:5', '4:5', '4:5']));

    const body = h.create.mock.calls[0]?.[0] as StudioCompositionCreateBody;
    expect(body.deliverables).toEqual([
      { kind: 'image', aspectRatio: '4:5', fileId: 'file-1', order: 0 },
      { kind: 'image', aspectRatio: '4:5', fileId: 'file-2', order: 1 },
      { kind: 'image', aspectRatio: '4:5', fileId: 'file-3', order: 2 },
    ]);
  });

  it.each([
    ['an image post missing its 4:5', 'image', ['1:1'], /one 1:1 image and one 4:5/],
    ['a one-frame carousel', 'carousel', ['4:5'], /2 to 4 images/],
    ['a carousel frame that is not 4:5', 'carousel', ['4:5', '1:1'], /all 4:5/],
  ] as const)('refuses %s before uploading', async (_label, format, aspects, error) => {
    await expect(saveDraft(h.deps, h.run, await asStills(h, format, [...aspects]))).rejects.toThrow(error);
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('refuses a still draft that also carries video cuts, and a video draft with images', async () => {
    const stills = await asStills(h, 'image', ['1:1', '4:5']);
    await expect(saveDraft(h.deps, h.run, { ...stills, cuts: h.input.cuts })).rejects.toThrow(/not video cuts/);
    await expect(saveDraft(h.deps, h.run, { ...h.input, images: stills.images })).rejects.toThrow(/no images/);
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('refuses an over-long voice line before uploading', async () => {
    const scene = h.input.scenes[0];
    if (scene) scene.voiceLine = 'x'.repeat(501);

    await expect(saveDraft(h.deps, h.run, h.input)).rejects.toThrow();
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('refuses a run identity the server would reject before uploading', async () => {
    await expect(saveDraft(h.deps, { ...h.run, runId: 'bad id!' }, h.input)).rejects.toThrow();
    await expect(saveDraft(h.deps, { ...h.run, productName: '' }, h.input)).rejects.toThrow();
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('refuses a short commit sha', async () => {
    await expect(
      saveDraft(h.deps, h.run, { ...h.input, item: { kind: 'commit', sha: 'a1b2c3d', prNumber: null } })
    ).rejects.toThrow();
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('gives a scene with no screenshots empty fileIds and no chosen file', async () => {
    h.input.scenes = [{ title: 'Title card', screenshots: [] }];

    await saveDraft(h.deps, h.run, h.input);

    const body = h.create.mock.calls[0]?.[0] as StudioCompositionCreateBody;
    expect(body.shots).toEqual([{ id: 'scene-1', title: 'Title card', fileIds: [] }]);
  });

  it('accepts exactly the upload cap and refuses one more', async () => {
    const shot = h.input.scenes[0]?.screenshots[0] ?? '';
    const withScreenshots = (count: number) => [
      { title: 'A', screenshots: Array.from({ length: Math.min(count, 20) }, () => shot) },
      { title: 'B', screenshots: Array.from({ length: Math.max(count - 20, 0) }, () => shot) },
    ];
    h.input.scenes = withScreenshots(MAX_UPLOADS_PER_DRAFT - 4);
    await saveDraft(h.deps, h.run, h.input);
    expect(h.upload).toHaveBeenCalledTimes(MAX_UPLOADS_PER_DRAFT);

    const over = await harness({ maxDraftsPerDay: 5 });
    const overShot = over.input.scenes[0]?.screenshots[0] ?? '';
    over.input.scenes = [
      { title: 'A', screenshots: Array.from({ length: 20 }, () => overShot) },
      { title: 'B', screenshots: Array.from({ length: MAX_UPLOADS_PER_DRAFT - 4 - 20 + 1 }, () => overShot) },
    ];
    await expect(saveDraft(over.deps, over.run, over.input)).rejects.toThrow(/file limit/);
    expect(over.upload).not.toHaveBeenCalled();
  });

  it('saves one draft and three same-day redos at the default cap of 2', async () => {
    let next = 0;
    h.create.mockImplementation(async () => ({ id: `prod-${++next}` }));
    const first = await saveDraft(h.deps, h.run, h.input);
    let previous = first.productionId;
    for (const depth of [0, 1, 2]) {
      const run = { ...h.run, supersedes: { id: previous, depth, note: `redo ${depth}` } };
      previous = (await saveDraft(h.deps, run, h.input)).productionId;
    }

    expect(ledgerDrafts(h.store).map(entry => entry.chainDepth)).toEqual([0, 1, 2, 3]);
    // The chain counted once: a second original still fits under the cap of 2.
    await expect(saveDraft(h.deps, h.run, h.input)).resolves.toEqual({ productionId: 'prod-5' });
  });

  it('saves a did-you-know redo when today already has its did-you-know draft', async () => {
    await h.store.appendDraft(PRODUCT, {
      productionId: 'prod-old',
      angle: 'did_you_know',
      savedAt: NOW.toISOString(),
      chainDepth: 0,
    });
    const run = { ...h.run, supersedes: { id: 'prod-old', depth: 0, note: 'Shorter' } };

    await expect(
      saveDraft(h.deps, run, { ...h.input, angle: 'did_you_know', item: { kind: 'feature', name: 'Folders' } })
    ).resolves.toEqual({ productionId: 'prod-new' });
  });

  it('saves a redo when the day is already at its draft cap', async () => {
    const capped = await harness({ maxDraftsPerDay: 1 });
    await capped.store.appendDraft(PRODUCT, {
      productionId: 'prod-old',
      angle: 'launch_clip',
      savedAt: NOW.toISOString(),
      chainDepth: 0,
    });
    const run = { ...capped.run, supersedes: { id: 'prod-old', depth: 0, note: 'Again' } };

    await expect(saveDraft(capped.deps, run, capped.input)).resolves.toEqual({ productionId: 'prod-new' });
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
    h.input.cuts = h.input.cuts?.slice(0, 1);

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
    expect(await unsavedDrafts(h.folder)).toHaveLength(1);
  });

  it('says the videos could not be stored, uploads nothing else and keeps the draft in the run folder', async () => {
    h.upload.mockRejectedValueOnce(
      new Error(
        'Saving the marketing draft failed: File "v.mp4" has an unsupported file type (video/mp4). Supported types include documents.'
      )
    );

    const failure = saveDraft(h.deps, h.run, h.input);
    await expect(failure).rejects.toMatchObject({ name: 'DraftVideosNotStoredError' });
    await expect(failure).rejects.toThrow(
      /^Saving the marketing draft failed: the videos could not be stored \(File "v\.mp4" has an unsupported file type \(video\/mp4\)\. Supported types include documents\.\)\. The rendered cuts stay in the run folder and the draft is kept in unsaved-draft-2026-12-04T10-00-00-000Z\.json; do not retry the save in this run\.$/
    );
    expect(h.upload).toHaveBeenCalledTimes(1);
    expect(h.create).not.toHaveBeenCalled();
    expect(ledgerDrafts(h.store)).toEqual([]);

    const kept = await readUnsavedDraft(h.folder);
    expect(kept.runId).toBe('run-1');
    expect(kept.draft).toMatchObject({
      title: 'Acme Notes ships folders',
      socialCopy: h.input.socialCopy,
      brief: 'Folders landed.',
      scenes: [
        { title: 'Hook', screenshots: ['a.png', 'b.png'] },
        { title: 'Detail', screenshots: ['c.png'] },
      ],
      cuts: [
        { aspect: '9:16', videoPath: 'v.mp4', posterPath: 'v.jpg', durationMs: 20_000 },
        { aspect: '16:9', videoPath: 'w.mp4', posterPath: 'w.jpg', durationMs: 20_000 },
      ],
    });
    expect(kept.draft.error).toMatch(/unsupported file type/);
  });

  it('still says the videos could not be stored when the draft cannot be kept', async () => {
    // A leftover with the same name makes the exclusive write fail; the save error must not change cause.
    await writeFile(join(h.folder, 'unsaved-draft-2026-12-04T10-00-00-000Z.json'), 'earlier');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.upload.mockRejectedValueOnce(new Error('HTTP 400'));

    await expect(saveDraft(h.deps, h.run, h.input)).rejects.toThrow(
      'Saving the marketing draft failed: the videos could not be stored (HTTP 400). The rendered cuts stay in the run folder; do not retry the save in this run.'
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not keep the unsaved draft'));
    warn.mockRestore();
  });

  it('keeps the draft when the production create fails after the uploads', async () => {
    h.create.mockRejectedValueOnce(new Error('Saving the production failed with HTTP 400.'));

    await expect(saveDraft(h.deps, h.run, h.input)).rejects.toThrow('Saving the production failed with HTTP 400.');
    expect((await readUnsavedDraft(h.folder)).draft.error).toBe('Saving the production failed with HTTP 400.');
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

  it('matches a short saved sha, a short skip ref and an upper-case ref to full candidates', () => {
    const newest = 'b'.repeat(40);
    const middle = 'c1d2e3f4'.repeat(5);
    const oldest = 'd'.repeat(40);
    expect(
      decideCursor({
        commitCandidatesNewestFirst: [newest, middle, oldest],
        savedShas: [oldest.slice(0, 7)],
        skipped: [skip(middle.slice(0, 10).toUpperCase(), 'docs only'), skip(newest.slice(0, 8), 'chore')],
      })
    ).toEqual({ cursorSha: newest });
  });

  it('treats a prefix that matches more than one candidate as unmatched', () => {
    const first = `abcdef1${'0'.repeat(33)}`;
    const second = `abcdef1${'2'.repeat(33)}`;
    expect(decideCursor({ commitCandidatesNewestFirst: [second, first], savedShas: ['abcdef1'], skipped: [] })).toEqual(
      {}
    );
  });

  it('does not match a ref shorter than 7 characters by prefix', () => {
    const sha = 'e'.repeat(40);
    expect(decideCursor({ commitCandidatesNewestFirst: [sha], savedShas: ['eeeeee'], skipped: [] })).toEqual({});
  });

  it('is not moved by feature candidates', () => {
    expect(
      decideCursor({ commitCandidatesNewestFirst: ['c1'], savedShas: [], skipped: [skip('feature:Folders', 'seen')] })
    ).toEqual({});
  });
});
