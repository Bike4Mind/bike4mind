import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StudioTimelineSchema } from '@bike4mind/common';
import type { ProductionLocalExportEvent, ProductionRenderJob } from '@shared/productions';
import { ProductionMediaStore } from '../ProductionMediaStore';
import type { ExportRender } from './exportWindow';
import { LocalExports } from './LocalExports';

const PRODUCTION = 'a'.repeat(24);
const LIBRARY = 'b'.repeat(24);
const SCOPE = 'example-account';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function setup(options: { library?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'b4m-local-export-'));
  roots.push(root);
  await mkdir(join(root, 'work'));
  const source = join(root, 'work', 'clip.mp4');
  await writeFile(source, 'local clip');
  const store = new ProductionMediaStore(join(root, 'media'), SCOPE);
  const clip = await store.keep(PRODUCTION, source, 'video/mp4');
  const timeline = StudioTimelineSchema.parse({
    version: 1,
    durationMs: 4_000,
    fps: 30,
    outputs: [
      { id: 'wide', aspectRatio: '16:9', width: 1920, height: 1080 },
      { id: 'tall', aspectRatio: '9:16', width: 1080, height: 1920 },
    ],
    tracks: [
      { id: 'v', kind: 'video', clips: [{ id: 'one', fileId: clip, startMs: 0, durationMs: 4_000 }] },
      ...(options.library
        ? [{ id: 'm', kind: 'music', clips: [{ id: 'bed', fileId: LIBRARY, startMs: 0, durationMs: 4_000 }] }]
        : []),
    ],
  });
  const files = {
    getFile: vi.fn(async () => ({
      mime_type: 'audio/mpeg',
      download_url: 'https://cdn.example.test/bed.mp3',
      moderation_status: 'clean',
    })),
    openVideoDownload: vi.fn(async () => ({ stream: Readable.from(['library music']), contentType: 'audio/mpeg' })),
  };
  const render = vi.fn(async (request: ExportRender) => writeFile(request.outputPath, 'finished video'));
  const events: ProductionRenderJob[] = [];
  const create = () =>
    new LocalExports({
      store: () => store,
      currentScope: () => SCOPE,
      render,
      onChanged: ({ job }: ProductionLocalExportEvent) => void events.push(job),
      warn: () => {},
    });
  const exports = create();
  const start = (outputIds = ['wide']) =>
    exports.start({
      scope: SCOPE,
      composition: {
        id: PRODUCTION,
        title: 'Launch cut',
        shots: [{ id: 's1', title: 'Hero shot', fileIds: [clip], clipFileId: clip }],
        timeline,
      } as unknown as Parameters<LocalExports['start']>[0]['composition'],
      outputIds,
      files: files as unknown as Parameters<LocalExports['start']>[0]['files'],
    });
  const settled = (id: string, state: ProductionRenderJob['state']) =>
    vi.waitFor(() => expect(events.filter(job => job.id === id).at(-1)?.state).toBe(state));
  const folder = join(root, 'media', SCOPE, PRODUCTION);
  return { root, store, clip, files, render, events, exports, create, start, settled, folder };
}

const workFolders = async (folder: string) => (await readdir(folder)).filter(name => name.endsWith('.work'));

describe('LocalExports', () => {
  it('renders each picked size, reports progress and lists the files again after a restart', async () => {
    const { render, events, create, start, settled, folder, files } = await setup();
    render.mockImplementation(async request => {
      request.onProgress(0.5);
      await writeFile(request.outputPath, 'finished video');
    });
    const jobs = await start(['wide', 'tall']);
    await settled(jobs[1].id, 'succeeded');
    expect(events.some(job => job.state === 'running' && job.progress === 0.5)).toBe(true);
    expect(render.mock.calls.map(([request]) => request.job.output.aspectRatio)).toEqual(['16:9', '9:16']);
    expect(files.getFile).not.toHaveBeenCalled();
    expect(await workFolders(folder)).toEqual([]);

    const restarted = create();
    const listed = await restarted.list(SCOPE, PRODUCTION);
    expect(listed.map(job => job.id)).toEqual(jobs.map(job => job.id));
    expect(listed.every(job => job.state === 'succeeded' && job.local?.url && job.durationSeconds === 4)).toBe(true);
    const kept = await restarted.locate(SCOPE, PRODUCTION, jobs[0].id);
    expect(kept.fileName).toBe('Launch cut 16x9.mp4');
    expect(await readFile(kept.path, 'utf8')).toBe('finished video');
  });

  it('plays the file made for each size, and the clip itself where there is none', async () => {
    const { root, store, clip, render, start, settled } = await setup();
    const tall = await store.keep(PRODUCTION, join(root, 'work', 'clip.mp4'), 'video/mp4');
    await store.writeVariants(PRODUCTION, clip, { '9:16': tall });
    const jobs = await start(['wide', 'tall']);
    await settled(jobs[1].id, 'succeeded');
    const played = render.mock.calls.map(([{ job }]) =>
      job.timeline.tracks.flatMap(track => (track.kind === 'video' ? track.clips.map(({ fileId }) => fileId) : []))
    );
    expect(played).toEqual([[clip], [tall]]);
    const { job, paths } = render.mock.calls[1]![0];
    expect(job.sources[tall]).toBeDefined();
    expect(paths.get(tall)).toBe((await store.locate(PRODUCTION, tall))?.path);
  });

  it('keeps a size queued until its own render begins', async () => {
    const { render, events, start, settled } = await setup();
    const [first, second] = await start(['wide', 'tall']);
    render.mockImplementationOnce(async request => {
      expect(events.some(job => job.id === first.id && job.state === 'running')).toBe(true);
      expect(events.some(job => job.id === second.id)).toBe(false);
      await writeFile(request.outputPath, 'finished video');
    });
    await settled(second.id, 'succeeded');
    expect(events.find(job => job.id === first.id && job.state === 'failed')).toBeUndefined();
  });

  it('downloads Library media beside the render and removes it afterwards', async () => {
    const { render, clip, start, settled, folder, store } = await setup({ library: true });
    let downloaded = '';
    render.mockImplementation(async ({ paths, outputPath, job }) => {
      const path = paths.get(LIBRARY) as string;
      downloaded = await readFile(path, 'utf8');
      expect(basename(dirname(path))).toMatch(/^export-[a-f0-9]{32}\.work$/);
      expect(paths.get(clip)).toBe((await store.locate(PRODUCTION, clip))?.path);
      expect(job.sources[LIBRARY]).toEqual({ kind: 'audio', mimeType: 'audio/mpeg', size: 13 });
      await writeFile(outputPath, 'finished video');
    });
    const [job] = await start();
    await settled(job.id, 'succeeded');
    expect(downloaded).toBe('library music');
    expect(await workFolders(folder)).toEqual([]);
  });

  it('names the missing clips instead of starting', async () => {
    const { store, clip, render, start } = await setup();
    await rm((await store.locate(PRODUCTION, clip))!.path);
    await expect(start()).rejects.toThrow(/Not on this computer: Hero shot\. .*generate them again here/);
    expect(render).not.toHaveBeenCalled();
  });

  it('stops a cancelled render and leaves no files behind', async () => {
    const { render, exports, create, start, settled, folder, clip } = await setup();
    render.mockImplementation(async ({ signal, outputPath }) => {
      await writeFile(outputPath, 'half a video');
      await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    });
    const [job] = await start();
    await vi.waitFor(() => expect(render).toHaveBeenCalled());
    exports.cancel(SCOPE, PRODUCTION, job.id);
    await settled(job.id, 'cancelled');
    await exports.stop(SCOPE, PRODUCTION);
    expect(await readdir(folder)).toEqual([clip]);
    expect(await create().list(SCOPE, PRODUCTION)).toEqual([]);
  });

  it('cleans up after a failure, hides its internals and still runs the next export', async () => {
    const { render, events, start, settled, folder } = await setup();
    render.mockRejectedValueOnce(new Error('/private/path exploded'));
    const [failed] = await start();
    const [next] = await start();
    await settled(failed.id, 'failed');
    await settled(next.id, 'succeeded');
    expect(events.find(job => job.state === 'failed')?.errorMessage).toBe('The video could not be made. Try again.');
    expect(await workFolders(folder)).toEqual([]);
  });

  it('says so when a finished file was deleted', async () => {
    const { exports, create, start, settled } = await setup();
    const [job] = await start();
    await settled(job.id, 'succeeded');
    await rm((await exports.locate(SCOPE, PRODUCTION, job.id)).path);
    expect((await create().list(SCOPE, PRODUCTION))[0].local).toEqual({ url: null });
    await expect(exports.locate(SCOPE, PRODUCTION, job.id)).rejects.toThrow(/no longer on this computer/);
  });

  it('saves a copy where the user picks, and nothing when they cancel', async () => {
    const { root, exports, start, settled } = await setup();
    const [job] = await start();
    await settled(job.id, 'succeeded');
    const target = join(root, 'copy.mp4');
    const pick = vi.fn(async (): Promise<string | null> => null);
    expect(await exports.saveCopy(SCOPE, PRODUCTION, job.id, pick)).toBe(false);
    pick.mockResolvedValue(target);
    expect(await exports.saveCopy(SCOPE, PRODUCTION, job.id, pick)).toBe(true);
    expect(pick).toHaveBeenCalledWith('Launch cut 16x9.mp4');
    expect(await readFile(target, 'utf8')).toBe('finished video');
    pick.mockResolvedValue(join(root, 'gone', 'copy.mp4'));
    await expect(exports.saveCopy(SCOPE, PRODUCTION, job.id, pick)).rejects.toThrow(
      /^The copy could not be saved there\. Try another folder\.$/
    );
  });

  it('clears work left by a run the app did not finish', async () => {
    const { store, create, folder } = await setup();
    await store.createExportWorkDirectory(PRODUCTION);
    expect(await workFolders(folder)).toHaveLength(1);
    await create().list(SCOPE, PRODUCTION);
    expect(await workFolders(folder)).toEqual([]);
  });
});
