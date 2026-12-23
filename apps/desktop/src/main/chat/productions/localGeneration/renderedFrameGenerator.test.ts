import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalGenerationRequest } from './LocalGenerator';
import {
  createRenderedFrameGenerator,
  keyFrameSize,
  keyFrameSnapshotArgs,
  memoizeBrandSource,
  sceneSnapshotSeconds,
  setKeyFrameBrandSource,
} from './renderedFrameGenerator';
import { hasSceneMark } from './sceneMark';
import { tinyPng } from './tinyPng.testUtil';

let workDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'keyframe-rendered-'));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

const request = (overrides: Partial<LocalGenerationRequest> = {}): LocalGenerationRequest => ({
  productionId: 'p1',
  step: 'images',
  shotId: 'shot-1',
  prompt: 'a runner at dawn',
  line: 'Run further.',
  durationSeconds: 5,
  aspectRatio: '9:16',
  options: { title: 'Hook', description: 'Meet the shoe', intent: 'Launch', shotIndex: 0, shotCount: 3 },
  workDir,
  signal: new AbortController().signal,
  ...overrides,
});

/** A fake CLI run that writes the still where HyperFrames would. */
const writingRun = vi.fn(async (args: string[]) => {
  const out = args[args.indexOf('--output') + 1];
  await mkdir(out, { recursive: true });
  await writeFile(join(out, `at-${args[args.indexOf('--at') + 1]}s.png`), tinyPng());
  return { stdout: '{}', stderr: '' };
});

describe('rendered frame timing and size', () => {
  it('renders at the production aspect ratio', () => {
    expect(keyFrameSize('9:16')).toEqual({ width: 1080, height: 1920 });
    expect(keyFrameSize('4:5')).toEqual({ width: 1080, height: 1350 });
    expect(keyFrameSize('nope')).toEqual({ width: 1920, height: 1080 });
  });

  it('snapshots the scene at 60% of the shot, when everything is on screen', () => {
    expect(sceneSnapshotSeconds(5)).toBe(3);
    expect(sceneSnapshotSeconds(4)).toBe(2.4);
    expect(sceneSnapshotSeconds(0)).toBe(2.4);
    expect(sceneSnapshotSeconds(120)).toBe(18);
    expect(keyFrameSnapshotArgs('/f', '/f/out', 3)).toEqual([
      'snapshot',
      '/f',
      '--at',
      '3',
      '--no-end',
      '--keep',
      '--output',
      '/f/out',
      '--json',
    ]);
  });
});

describe('rendered frame generator', () => {
  it('is available only when the HyperFrames CLI is found and starts', async () => {
    const runCli = vi.fn(async () => ({ stdout: '0.10.46', stderr: '' }));
    const found = createRenderedFrameGenerator({
      findCli: async () => ({ command: '/bin/hyperframes', args: [] }),
      runCli,
    });
    await expect(found.probe()).resolves.toEqual({ available: true });
    expect(runCli).toHaveBeenCalledWith(['--version'], expect.objectContaining({ signal: expect.any(AbortSignal) }));
    const missing = createRenderedFrameGenerator({ findCli: async () => null, runCli });
    await expect(missing.probe()).resolves.toMatchObject({ available: false });
    expect(runCli).toHaveBeenCalledTimes(1);
  });

  it('is unavailable when a CLI installed on PATH fails its version check', async () => {
    const runCli = vi.fn(async () => {
      throw new Error('hyperframes --version exited with code 1: requires Node.js >= 22');
    });
    const generator = createRenderedFrameGenerator({
      findCli: async () => ({ command: '/bin/hyperframes', args: [] }),
      runCli,
    });
    await expect(generator.probe()).resolves.toEqual({
      available: false,
      reason: expect.stringContaining('requires Node.js >= 22'),
    });
  });

  it('writes the branded scene and snapshots it at 60% under the scene key frame name', async () => {
    const logo = join(workDir, 'brand-logo.png');
    await writeFile(logo, 'logo');
    const runCli = writingRun;
    runCli.mockClear();
    const signal = new AbortController().signal;
    const generator = createRenderedFrameGenerator({
      runCli,
      brand: async () => ({ colors: ['#ff5500', '#0066ff'], fontFamily: 'Inter', logoPath: logo }),
    });
    const result = await generator.generate(request({ signal }));
    const frameDir = join(workDir, 'keyframe-shot-1');
    expect(runCli).toHaveBeenCalledWith(keyFrameSnapshotArgs(frameDir, join(frameDir, 'out'), 3), {
      cwd: frameDir,
      signal,
    });
    expect(result).toEqual({ path: join(frameDir, 'scene-keyframe-shot-1.png'), mimeType: 'image/png' });
    expect(hasSceneMark(await readFile(result.path), request())).toBe(true);
    const html = await readFile(join(frameDir, 'index.html'), 'utf8');
    expect(html).toContain('data-width="1080" data-height="1920" data-duration="5"');
    expect(html).toContain('data-layout="kinetic-headline"');
    expect(html).toContain('background: #ff5500; }');
    expect(html).toContain('"Inter"');
    expect(html).toContain('src="logo.png"');
    expect(await readFile(join(frameDir, 'logo.png'), 'utf8')).toBe('logo');
  });

  it('frames a product screen on a showcase shot, chosen by shot position', async () => {
    const screens = [join(workDir, 'brand-screen-1.png'), join(workDir, 'brand-screen-2.webp')];
    await writeFile(screens[0]!, 'one');
    await writeFile(screens[1]!, 'two');
    const generator = createRenderedFrameGenerator({
      runCli: writingRun,
      brand: async () => ({ colors: [], screenPaths: screens }),
    });
    await generator.generate(
      request({
        options: { title: 'Features', description: 'Plan it all', intent: 'feature', shotIndex: 1, shotCount: 4 },
      })
    );
    const frameDir = join(workDir, 'keyframe-shot-1');
    const html = await readFile(join(frameDir, 'index.html'), 'utf8');
    expect(html).toContain('data-layout="product-screen"');
    expect(html).toContain('<img src="screen.webp"');
    expect(await readFile(join(frameDir, 'screen.webp'), 'utf8')).toBe('two');
  });

  it('takes the background from the shot screen when the brand has no colours', async () => {
    const screen = join(workDir, 'brand-screen-1.png');
    await writeFile(screen, 'one');
    const imageColor = vi.fn(async () => '#102030');
    const generator = createRenderedFrameGenerator({
      runCli: writingRun,
      imageColor,
      brand: async () => ({ colors: [], screenPaths: [screen] }),
    });
    await generator.generate(request());
    const frameDir = join(workDir, 'keyframe-shot-1');
    expect(imageColor).toHaveBeenCalledWith(join(frameDir, 'screen.png'));
    expect(await readFile(join(frameDir, 'index.html'), 'utf8')).toContain('background: #102030; }');
  });

  it('uses a plain surface when the brand kit cannot be read', async () => {
    const generator = createRenderedFrameGenerator({
      runCli: writingRun,
      brand: async () => Promise.reject(new Error('signed out')),
    });
    const result = await generator.generate(request());
    expect(result.mimeType).toBe('image/png');
    const html = await readFile(join(workDir, 'keyframe-shot-1', 'index.html'), 'utf8');
    expect(html).toContain('background: #f5f5f5; }');
    expect(html).not.toMatch(/5b2bff|ff3d81|ffb703|gradient/i);
  });

  it('stops before rendering when the signal is already aborted', async () => {
    const runCli = vi.fn();
    const controller = new AbortController();
    controller.abort(new Error('stopped'));
    const generator = createRenderedFrameGenerator({ runCli });
    await expect(generator.generate(request({ signal: controller.signal }))).rejects.toThrow('stopped');
    expect(runCli).not.toHaveBeenCalled();
  });

  it('fails when HyperFrames writes no still, or the shot has no words', async () => {
    const generator = createRenderedFrameGenerator({ runCli: async () => ({ stdout: '', stderr: '' }) });
    await expect(generator.generate(request())).rejects.toThrow(/without writing/);
    await expect(
      generator.generate(request({ prompt: undefined, line: undefined, options: undefined }))
    ).rejects.toThrow(/no title or line/);
  });
});

describe('rendered frame probe and brand caching', () => {
  it('looks for the CLI once within the ttl and again after it', async () => {
    let time = 0;
    const findCli = vi.fn(async () => null);
    const generator = createRenderedFrameGenerator({ findCli, now: () => time });
    await generator.probe();
    await generator.probe();
    expect(findCli).toHaveBeenCalledTimes(1);
    time = 31_000;
    await generator.probe();
    expect(findCli).toHaveBeenCalledTimes(2);
  });

  it('fetches a production brand once, but not a failure or a default', async () => {
    const signal = new AbortController().signal;
    const source = vi.fn(async () => ({ colors: ['#123456'] }));
    const current = vi.fn<() => typeof source | null>(() => null);
    const brand = memoizeBrandSource(current);
    expect(await brand('memo-p1', workDir, signal)).toEqual({ colors: [] });
    current.mockReturnValue(source);
    await brand('memo-p1', workDir, signal);
    await brand('memo-p1', workDir, signal);
    expect(source).toHaveBeenCalledTimes(1);
    await brand('memo-p2', workDir, signal);
    expect(source).toHaveBeenCalledTimes(2);
    current.mockReturnValue(vi.fn().mockRejectedValueOnce(new Error('signed-out')).mockResolvedValue({ colors: [] }));
    await expect(brand('memo-p3', workDir, signal)).rejects.toThrow('signed-out');
    await expect(brand('memo-p3', workDir, signal)).resolves.toEqual({ colors: [] });
    current.mockReturnValue(source);
    setKeyFrameBrandSource(null);
    await brand('memo-p1', workDir, signal);
    expect(source).toHaveBeenCalledTimes(3);
  });

  it('fetches again when a cached screen file is gone', async () => {
    const signal = new AbortController().signal;
    const source = vi.fn(async () => ({ colors: [], screenPaths: [join(workDir, 'gone-screen.png')] }));
    const brand = memoizeBrandSource(() => source);
    await brand('memo-p5', workDir, signal);
    expect(source).toHaveBeenCalledTimes(2);
  });

  it('fetches again when the cached logo file is gone', async () => {
    const signal = new AbortController().signal;
    const logo = join(workDir, 'gone.png');
    const source = vi.fn(async () => ({ colors: [], logoPath: logo }));
    const brand = memoizeBrandSource(() => source);
    await brand('memo-p4', workDir, signal);
    await brand('memo-p4', workDir, signal);
    expect(source).toHaveBeenCalledTimes(3);
  });

  it('keeps separate private brand files for accounts sharing a production', async () => {
    const signal = new AbortController().signal;
    const scope: { current: string | null } = { current: 'first-account' };
    const directories: string[] = [];
    const source = vi.fn(async (_productionId: string, directory: string) => {
      directories.push(directory);
      const logoPath = join(directory, 'brand-logo.png');
      await writeFile(logoPath, tinyPng());
      return { colors: [], logoPath };
    });
    const brand = memoizeBrandSource(
      () => source,
      () => ({ scope: () => scope.current })
    );
    try {
      const first = await brand('shared-production', workDir, signal, 'first-kit');
      expect(await brand('shared-production', workDir, signal, 'first-kit')).toEqual(first);
      const updated = await brand('shared-production', workDir, signal, 'updated-kit');
      expect(updated.logoPath).not.toBe(first.logoPath);
      scope.current = null;
      expect(await brand('shared-production', workDir, signal, 'updated-kit')).toEqual({ colors: [] });
      scope.current = 'second-account';
      const second = await brand('shared-production', workDir, signal, 'updated-kit');
      expect(second.logoPath).not.toBe(updated.logoPath);
      expect(source).toHaveBeenCalledTimes(3);
      if (process.platform !== 'win32') {
        for (const directory of directories) expect((await stat(directory)).mode & 0o777).toBe(0o700);
      }
    } finally {
      await Promise.all(directories.map(directory => rm(directory, { recursive: true, force: true })));
    }
  });
});
