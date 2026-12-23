import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalGenerationRequest } from './LocalGenerator';
import {
  buildKeyFrameHtml,
  createRenderedFrameGenerator,
  keyFramePalette,
  keyFrameSize,
  keyFrameSnapshotArgs,
  keyFrameText,
  memoizeBrandSource,
  setKeyFrameBrandSource,
} from './renderedFrameGenerator';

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
  durationSeconds: 4,
  aspectRatio: '9:16',
  options: { title: 'Hook', description: 'Meet the shoe', intent: 'Launch' },
  workDir,
  signal: new AbortController().signal,
  ...overrides,
});

/** A fake CLI run that writes the still where HyperFrames would. */
const writingRun = vi.fn(async (args: string[]) => {
  const out = args[args.indexOf('--output') + 1];
  await mkdir(out, { recursive: true });
  await writeFile(join(out, 'at-0s.png'), 'png');
  return { stdout: '{}', stderr: '' };
});

describe('rendered frame layout', () => {
  it('takes the words from the shot title, description and intent', () => {
    expect(keyFrameText(request())).toEqual({ headline: 'Hook', body: 'Meet the shoe', kicker: 'Launch' });
    expect(keyFrameText(request({ options: undefined }))).toEqual({ headline: 'Run further.' });
    expect(keyFrameText(request({ options: undefined, line: undefined }))).toEqual({ headline: 'a runner at dawn' });
  });

  it('renders at the production aspect ratio', () => {
    expect(keyFrameSize('9:16')).toEqual({ width: 1080, height: 1920 });
    expect(keyFrameSize('4:5')).toEqual({ width: 1080, height: 1350 });
    expect(keyFrameSize('nope')).toEqual({ width: 1920, height: 1080 });
  });

  it('picks the brand colours, ignoring invalid ones, with a readable ink', () => {
    expect(keyFramePalette(['red', '#ffffff', '#ff0000'])).toEqual({
      background: '#ffffff',
      ink: '#111111',
      accent: '#ff0000',
    });
    expect(keyFramePalette([])).toMatchObject({ background: '#101418', ink: '#ffffff' });
  });

  it('lays out the brand font, colours and logo, escaping the text', () => {
    const html = buildKeyFrameHtml({
      text: { headline: '<b>Hook</b>' },
      brand: { colors: ['#123456', '#abcdef'], fontFamily: 'Inter"; x' },
      size: { width: 1080, height: 1920 },
      logoFile: 'logo.png',
    });
    expect(html).toContain('background: #123456');
    expect(html).toContain('background: #abcdef');
    expect(html).toContain('"Inter x"');
    expect(html).toContain('src="logo.png"');
    expect(html).toContain('&lt;b&gt;Hook&lt;/b&gt;');
    expect(html).toContain('data-width="1080" data-height="1920"');
    expect(html).not.toMatch(/<script src=/);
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

  it('writes the composition with the brand and snapshots it at 0 s', async () => {
    const logo = join(workDir, 'brand-logo.png');
    await writeFile(logo, 'logo');
    const runCli = writingRun;
    runCli.mockClear();
    const signal = new AbortController().signal;
    const generator = createRenderedFrameGenerator({
      runCli,
      brand: async () => ({ colors: ['#123456'], fontFamily: 'Inter', logoPath: logo }),
    });
    const result = await generator.generate(request({ signal }));
    const frameDir = join(workDir, 'keyframe-shot-1');
    expect(runCli).toHaveBeenCalledWith(keyFrameSnapshotArgs(frameDir, join(frameDir, 'out')), {
      cwd: frameDir,
      signal,
    });
    expect(result).toEqual({ path: join(frameDir, 'out', 'at-0s.png'), mimeType: 'image/png' });
    const html = await readFile(join(frameDir, 'index.html'), 'utf8');
    expect(html).toContain('data-width="1080" data-height="1920"');
    expect(html).toContain('background: #123456');
    expect(html).toContain('src="logo.png"');
    expect(await readFile(join(frameDir, 'logo.png'), 'utf8')).toBe('logo');
  });

  it('falls back to the default palette when the brand kit cannot be read', async () => {
    const generator = createRenderedFrameGenerator({
      runCli: writingRun,
      brand: async () => Promise.reject(new Error('signed out')),
    });
    const result = await generator.generate(request());
    expect(result.mimeType).toBe('image/png');
  });

  it('stops before rendering when the signal is already aborted', async () => {
    const runCli = vi.fn();
    const controller = new AbortController();
    controller.abort(new Error('stopped'));
    const generator = createRenderedFrameGenerator({ runCli });
    await expect(generator.generate(request({ signal: controller.signal }))).rejects.toThrow('stopped');
    expect(runCli).not.toHaveBeenCalled();
  });

  it('fails when HyperFrames writes no still', async () => {
    const generator = createRenderedFrameGenerator({ runCli: async () => ({ stdout: '', stderr: '' }) });
    await expect(generator.generate(request())).rejects.toThrow(/without writing/);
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

  it('fetches again when the cached logo file is gone', async () => {
    const signal = new AbortController().signal;
    const logo = join(workDir, 'gone.png');
    const source = vi.fn(async () => ({ colors: [], logoPath: logo }));
    const brand = memoizeBrandSource(() => source);
    await brand('memo-p4', workDir, signal);
    await brand('memo-p4', workDir, signal);
    expect(source).toHaveBeenCalledTimes(3);
  });
});
