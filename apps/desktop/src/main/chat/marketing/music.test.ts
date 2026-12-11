import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MusicGeneration, ProductBrandMusic, PublicMusicModel } from '@bike4mind/common';
import {
  MUSIC_BED_GAIN,
  musicBedElement,
  musicBedPrompt,
  prepareMusicBed,
  type MusicBedClient,
  type PrepareMusicBedDeps,
} from './music';
import type { ExecFn } from './toolchain';

const MODEL: PublicMusicModel = {
  id: 'lyria',
  object: 'music_model',
  display_name: 'Lyria',
  provider: 'google',
  vocals: 'optional',
  lyrics: null,
  duration: { control: 'approximate', min: 10, max: 180, default: 60 },
  output_formats: ['mp3'],
  typical_render_seconds: 60,
  pricing: { unit: 'per_song', credits: 10 },
  preview: false,
  deprecation_date: null,
};

const SUCCEEDED = {
  id: 'job-1',
  state: 'succeeded',
  output: { availability: 'ready', url: 'https://cdn.example/bed.mp3', content_type: 'audio/mpeg', file_id: 'file-1' },
} as unknown as MusicGeneration;

describe('musicBedElement', () => {
  it('trims the bed to the cut with a fade at each end at the bed gain', () => {
    const element = musicBedElement(18.6);
    expect(element).toMatch(/^<audio id="music" data-start="0" data-duration="18.6" data-track-index="3"/);
    expect(element).toContain('src="music/bed.mp3"');
    expect(element).not.toContain('data-volume');
    const automation: unknown = JSON.parse(/data-automation='([^']*)'/.exec(element)![1]!);
    expect(automation).toEqual({
      version: 1,
      lanes: [
        {
          target: 'volume',
          points: [
            { t: 0, v: 0 },
            { t: 1, v: MUSIC_BED_GAIN },
            { t: 17.6, v: MUSIC_BED_GAIN },
            { t: 18.6, v: 0 },
          ],
        },
      ],
    });
  });
});

describe('musicBedPrompt', () => {
  it("uses the brand file's prompt, else an instrumental bed in the brand tone", () => {
    expect(musicBedPrompt({ generate: true, prompt: 'warm lo-fi' }, { tone: 'x' })).toBe('warm lo-fi');
    const fallback = musicBedPrompt({ generate: true }, { tone: 'Friendly,\n brief' });
    expect(fallback).toMatch(/Instrumental background music bed/);
    expect(fallback).toContain('Mood: Friendly, brief.');
  });
});

describe('prepareMusicBed', () => {
  let projectRoot: string;
  let productFolder: string;
  let runFolder: string;
  let client: { [Key in keyof MusicBedClient]: ReturnType<typeof vi.fn> };
  let exec: ReturnType<typeof vi.fn<ExecFn>>;
  let deps: PrepareMusicBedDeps;
  const signal = new AbortController().signal;

  beforeEach(async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'b4m-music-')));
    projectRoot = join(base, 'product');
    productFolder = join(base, 'userData', 'marketing', 'p1');
    runFolder = join(productFolder, 'run-1');
    await mkdir(join(projectRoot, '.bike4mind', 'marketing'), { recursive: true });
    await mkdir(runFolder, { recursive: true });
    client = {
      listMusicModels: vi.fn(async () => [MODEL]),
      createMusicGeneration: vi.fn(async () => SUCCEEDED),
      getMusicGeneration: vi.fn(),
      cancelMusicGeneration: vi.fn(),
      fetchGenerated: vi.fn(async () => ({ bytes: Buffer.from('generated-bed'), contentType: 'audio/mpeg' })),
    };
    exec = vi.fn<ExecFn>(async (_file, args) => {
      await writeFile(args.at(-1)!, 'run-copy');
      return { stdout: '', stderr: '', code: 0 };
    });
    deps = {
      client: client as unknown as MusicBedClient,
      exec,
      toolchain: { env: () => ({ PATH: '/usr/bin' }) },
      measureDurationMs: vi.fn(async () => 30_000),
      beforeGenerate: vi.fn(),
    };
  });

  const prepare = (music: ProductBrandMusic, runId = 'run-1') =>
    prepareMusicBed(deps, {
      music,
      brand: { tone: 'Friendly' },
      projectRoot,
      productFolder,
      runFolder: join(productFolder, runId),
      signal,
      idempotencyKey: `marketing-music:${runId}`,
    });

  it("loops or trims the brand file's own track into the run folder, with no API call", async () => {
    await writeFile(join(projectRoot, '.bike4mind', 'marketing', 'bed.wav'), 'wav');

    const bed = await prepare({ file: 'bed.wav' });

    expect(bed).toEqual({ path: join(runFolder, 'music', 'bed.mp3'), source: 'file', sourceDurationMs: 30_000 });
    expect(await readFile(bed.path, 'utf8')).toBe('run-copy');
    const [file, args, options] = exec.mock.calls[0]!;
    expect(file).toBe('ffmpeg');
    expect(args).toEqual(
      expect.arrayContaining(['-stream_loop', '-1', '-i', join(projectRoot, '.bike4mind', 'marketing', 'bed.wav')])
    );
    expect(args.slice(args.indexOf('-t'), args.indexOf('-t') + 2)).toEqual(['-t', '26']);
    expect(options.signal).toBe(signal);
    expect(client.listMusicModels).not.toHaveBeenCalled();
    expect(deps.beforeGenerate).not.toHaveBeenCalled();
  });

  it("refuses a track that a link takes out of the brand file's folder", async () => {
    const outside = join(projectRoot, 'secret.mp3');
    await writeFile(outside, 'x');
    await symlink(outside, join(projectRoot, '.bike4mind', 'marketing', 'bed.mp3'));
    await expect(prepare({ file: 'bed.mp3' })).rejects.toThrow(/not inside the brand file's folder/);
    await expect(prepare({ file: 'missing.mp3' })).rejects.toThrow(/was not found/);
    expect(exec).not.toHaveBeenCalled();
  });

  it('generates a bed once, keeps it in the product folder with its prompt and length, and reuses it', async () => {
    const first = await prepare({ generate: true, prompt: 'warm lo-fi' });

    expect(first).toMatchObject({ source: 'generated', sourceDurationMs: 30_000, prompt: 'warm lo-fi' });
    expect(deps.beforeGenerate).toHaveBeenCalledOnce();
    expect(client.createMusicGeneration).toHaveBeenCalledWith(
      { model: 'lyria', prompt: 'warm lo-fi', instrumental: true, duration_seconds: 30 },
      'marketing-music:run-1'
    );
    const kept = join(productFolder, 'music');
    expect(await readFile(join(kept, 'bed.mp3'), 'utf8')).toBe('generated-bed');
    expect(JSON.parse(await readFile(join(kept, 'bed.json'), 'utf8'))).toMatchObject({
      file: 'bed.mp3',
      prompt: 'warm lo-fi',
      durationMs: 30_000,
      model: 'lyria',
      fabFileId: 'file-1',
    });
    expect(exec.mock.calls[0]?.[1]).toEqual(expect.arrayContaining(['-i', join(kept, 'bed.mp3')]));

    await mkdir(join(productFolder, 'run-2'), { recursive: true });
    const second = await prepare({ generate: true, prompt: 'warm lo-fi' }, 'run-2');

    expect(second).toMatchObject({ source: 'reused', path: join(productFolder, 'run-2', 'music', 'bed.mp3') });
    expect(client.createMusicGeneration).toHaveBeenCalledOnce();
    expect(deps.beforeGenerate).toHaveBeenCalledOnce();
  });

  it('generates a new bed when the brand file prompt changes', async () => {
    await prepare({ generate: true, prompt: 'warm lo-fi' });
    const changed = await prepare({ generate: true, prompt: 'bright synth' });
    expect(changed.source).toBe('generated');
    expect(client.createMusicGeneration).toHaveBeenCalledTimes(2);
    expect(JSON.parse(await readFile(join(productFolder, 'music', 'bed.json'), 'utf8'))).toMatchObject({
      prompt: 'bright synth',
    });
  });

  it('spends nothing when beforeGenerate refuses', async () => {
    deps.beforeGenerate = () => {
      throw new Error('Refused: this run has used its 1 music generations.');
    };
    await expect(prepare({ generate: true })).rejects.toThrow(/1 music generations/);
    expect(client.listMusicModels).not.toHaveBeenCalled();
    expect(client.createMusicGeneration).not.toHaveBeenCalled();
  });

  it('fails clearly when the server offers no music model, or ffmpeg fails', async () => {
    client.listMusicModels.mockResolvedValueOnce([]);
    await expect(prepare({ generate: true })).rejects.toThrow(/No music models/);

    await writeFile(join(projectRoot, '.bike4mind', 'marketing', 'bed.mp3'), 'mp3');
    exec.mockResolvedValueOnce({ stdout: '', stderr: 'Invalid data found', code: 1 });
    await expect(prepare({ file: 'bed.mp3' })).rejects.toThrow(/ffmpeg \(exit 1\): Invalid data found/);
  });
});
