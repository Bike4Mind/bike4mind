import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clipSource,
  createHyperframesClipGenerator,
  frameSize,
  type ClipGeneratorDeps,
} from './hyperframesClipGenerator';
import type { LocalGenerationRequest } from './LocalGenerator';
import { localGenerators, pickLocalGenerator } from './registry';
import { markSceneKeyFrame } from './sceneMark';
import { tinyPng } from './tinyPng.testUtil';

let dir: string;
let keyFrame: string;
let sceneFrame: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'hf-clip-'));
  keyFrame = join(dir, 'input-abc.png');
  sceneFrame = join(dir, 'local_abc.png');
  await writeFile(keyFrame, 'png');
  await writeFile(sceneFrame, markSceneKeyFrame(tinyPng(), request()));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function request(overrides: Partial<LocalGenerationRequest> = {}): LocalGenerationRequest {
  return {
    productionId: 'p1',
    step: 'clips',
    shotId: 's1',
    line: 'Every mile starts here.',
    options: { title: 'Run further', description: 'Meet the shoe', intent: 'hook', shotIndex: 0, shotCount: 3 },
    durationSeconds: 4,
    aspectRatio: '16:9',
    inputPath: keyFrame,
    workDir: join(dir, 'work'),
    signal: new AbortController().signal,
    ...overrides,
  };
}

/** A fake renderer: writes a non-empty clip at the --output path it is given. */
function fakeDeps(render: (args: string[]) => Promise<void> = async () => undefined): ClipGeneratorDeps & {
  run: ReturnType<typeof vi.fn>;
} {
  const run = vi.fn(async (args: string[]) => {
    if (args[0] === 'render') {
      await render(args);
      await writeFile(args[args.indexOf('--output') + 1], 'mp4');
    }
    return { stdout: '{"ok":true}', stderr: '' };
  });
  return { find: async () => ({ command: 'hyperframes', args: [] }), forget: vi.fn(), run, platform: 'darwin' };
}

const projectDir = () => join(dir, 'work', 'clip-s1');
const readHtml = () => readFile(join(projectDir(), 'index.html'), 'utf8');

describe('frameSize', () => {
  it('keeps the short side at 1080 and both sides even', () => {
    expect(frameSize('16:9')).toEqual({ width: 1920, height: 1080 });
    expect(frameSize('9:16')).toEqual({ width: 1080, height: 1920 });
    expect(frameSize('1:1')).toEqual({ width: 1080, height: 1080 });
    expect(frameSize('4:5')).toEqual({ width: 1080, height: 1350 });
    expect(frameSize('2.39:1').width % 2).toBe(0);
  });

  it('rejects what is not a ratio', () => {
    expect(() => frameSize('wide')).toThrow(/not an aspect ratio/);
    expect(() => frameSize('0:9')).toThrow(/not an aspect ratio/);
  });
});

describe('clipSource', () => {
  it('renders the scene for its own key frame or none, and animates any other image', async () => {
    await expect(clipSource(request({ inputPath: undefined }))).resolves.toEqual({ kind: 'scene' });
    await expect(clipSource(request({ inputPath: sceneFrame }))).resolves.toEqual({ kind: 'scene' });
    await expect(clipSource(request({ inputPath: '/w/input-abc.JPG' }))).resolves.toEqual({
      kind: 'image',
      path: '/w/input-abc.JPG',
      extension: '.jpg',
    });
    await expect(clipSource(request({ inputPath: '/w/a.mp3' }))).rejects.toThrow(/not an image/);
  });
});

describe('hyperframesClipGenerator', () => {
  it('is registered for the clips step', async () => {
    const registered = localGenerators.find(generator => generator.id === 'hyperframes-clips');
    expect(registered?.step).toBe('clips');
    const ready = createHyperframesClipGenerator(fakeDeps());
    expect((await pickLocalGenerator('clips', [ready]))?.id).toBe('hyperframes-clips');
  });

  it('renders the full animated scene when the key frame was rendered from it', async () => {
    const deps = { ...fakeDeps(), brand: async () => ({ colors: ['#ff5500', '#0066ff'], fontFamily: 'Inter' }) };
    const result = await createHyperframesClipGenerator(deps).generate(
      request({ inputPath: sceneFrame, aspectRatio: '9:16' })
    );
    expect(result).toEqual({ path: join(projectDir(), 'clip.mp4'), mimeType: 'video/mp4', durationSeconds: 4 });
    const [args, opts] = deps.run.mock.calls[0];
    expect(args).toEqual(['render', projectDir(), '--output', result.path, '--fps', '30']);
    expect(opts.cwd).toBe(projectDir());
    const html = await readHtml();
    expect(html).toContain('data-width="1080" data-height="1920" data-duration="4"');
    expect(html).toContain('data-layout="kinetic-headline"');
    expect(html).toContain('background: #ff5500; }');
    expect(html).toMatch(/word-up/);
    expect(html).not.toContain('<img');
    expect(await stat(join(projectDir(), 'keyframe.png')).catch(() => null)).toBeNull();
  });

  it('animates a key frame from elsewhere whole, without its working title over it', async () => {
    await createHyperframesClipGenerator(fakeDeps()).generate(request());
    const html = await readHtml();
    expect(html).toContain('data-layout="image-overlay"');
    expect(html).not.toContain('class="headline"');
    expect(html).not.toContain('Run further');
  });

  it('keeps the pixels when a scene key frame is reused in another shot', async () => {
    await createHyperframesClipGenerator(fakeDeps()).generate(request({ inputPath: sceneFrame, productionId: 'p2' }));
    expect(await readHtml()).toContain('data-layout="image-overlay"');
    expect(await readFile(join(projectDir(), 'keyframe.png'))).toEqual(await readFile(sceneFrame));
  });

  it('puts the voice line over a key frame from elsewhere when captions are off', async () => {
    const deps = fakeDeps();
    await createHyperframesClipGenerator(deps).generate(
      request({ options: { title: 'Run further', intent: 'hook', captions: false } })
    );
    const html = await readHtml();
    expect(html).not.toContain('Run further');
    expect(html).toContain('data-layout="image-overlay"');
    expect(html).toContain('src="keyframe.png"');
    expect(html).toContain('object-fit: contain');
    expect(html).toContain('<div class="photo"><img src="keyframe.png" alt="" style="animation: slow-push 4s');
    expect(html).toContain('@keyframes slow-push { from { transform: scale(1); } to { transform: scale(1.04); } }');
    expect(html).toContain('Every');
    expect(html).toMatch(/class="w[^"]*" style="animation: word-up/);
    expect(await readFile(join(projectDir(), 'keyframe.png'), 'utf8')).toBe('png');
  });

  it('renders the scene from the words and brand when the shot has no key frame', async () => {
    const logo = join(dir, 'brand.png');
    await writeFile(logo, 'logo');
    const deps = {
      ...fakeDeps(),
      brand: async () => ({ colors: ['#123456'], logoPath: logo }),
    };
    const result = await createHyperframesClipGenerator(deps).generate(
      request({ inputPath: undefined, options: { title: 'Shop now', intent: 'call to action' } })
    );
    expect(result.mimeType).toBe('video/mp4');
    const html = await readHtml();
    expect(html).toContain('data-layout="end-card"');
    expect(html).toContain('<img class="mark" src="logo.png"');
    expect(await readFile(join(projectDir(), 'logo.png'), 'utf8')).toBe('logo');
  });

  it('moves in on a page capture by its real layout width', async () => {
    const screen = join(dir, 'project-page-1.png');
    await writeFile(screen, tinyPng());
    const options = { title: 'Demo', description: 'Plan routes together', intent: 'demo', shotIndex: 1, shotCount: 3 };
    const html = async (screensArePage: boolean) => {
      const deps = { ...fakeDeps(), brand: async () => ({ colors: [], screenPaths: [screen], screensArePage }) };
      await createHyperframesClipGenerator(deps).generate(request({ inputPath: undefined, options }));
      return readHtml();
    };
    expect(await html(true)).not.toBe(await html(false));
  });

  it('shows a product screen in a scene clip, but not over a key frame from elsewhere', async () => {
    const screen = join(dir, 'brand-screen-1.png');
    await writeFile(screen, tinyPng());
    const deps = { ...fakeDeps(), brand: async () => ({ colors: [], screenPaths: [screen] }) };
    const options = { title: 'Demo', description: 'Plan routes together', intent: 'demo', shotIndex: 1, shotCount: 3 };
    await createHyperframesClipGenerator(deps).generate(request({ inputPath: undefined, options }));
    const html = await readHtml();
    expect(html).toContain('data-layout="product-screen"');
    expect(html).toContain('<img src="screen.png"');
    expect(html).toContain('Plan');
    expect(html).not.toContain('>Demo<');
    expect(await readFile(join(projectDir(), 'screen.png'))).toEqual(tinyPng());
    await rm(projectDir(), { recursive: true });
    await createHyperframesClipGenerator(deps).generate(request({ options }));
    expect(await readHtml()).toContain('data-layout="image-overlay"');
    expect(await stat(join(projectDir(), 'screen.png')).catch(() => null)).toBeNull();
  });

  it('uses a plain surface when the brand cannot be read', async () => {
    const deps = { ...fakeDeps(), brand: async () => Promise.reject(new Error('signed out')) };
    await createHyperframesClipGenerator(deps).generate(request({ inputPath: undefined }));
    const html = await readHtml();
    expect(html).toContain('background: #f5f5f5; }');
    expect(html).not.toMatch(/5b2bff|ff3d81|ffb703/i);
  });

  it('reports a failed render for that shot only', async () => {
    const deps = fakeDeps(async args => {
      if (args[1].endsWith('clip-bad')) throw new Error('hyperframes render exited with code 1: boom');
    });
    const generator = createHyperframesClipGenerator(deps);
    const results = await Promise.allSettled(
      ['good', 'bad', 'other'].map(shotId => generator.generate(request({ shotId })))
    );
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    expect((results[1] as PromiseRejectedResult).reason.message).toBe(
      'Shot bad: the local clip render failed: hyperframes render exited with code 1: boom'
    );
  });

  it('fails a non-image, a wordless scene or a bad length without rendering', async () => {
    const deps = fakeDeps();
    const generator = createHyperframesClipGenerator(deps);
    await expect(generator.generate(request({ inputPath: join(dir, 'a.mp3') }))).rejects.toThrow(/not an image/);
    await expect(
      generator.generate(request({ inputPath: undefined, line: undefined, options: undefined }))
    ).rejects.toThrow(/Shot s1: .*no title or line/);
    await expect(generator.generate(request({ durationSeconds: 0 }))).rejects.toThrow(/length/);
    await expect(generator.generate(request({ durationSeconds: 31 }))).rejects.toThrow(/length/);
    expect(deps.run).not.toHaveBeenCalled();
  });

  it('fails when the render writes no video', async () => {
    const deps = fakeDeps();
    deps.run.mockResolvedValueOnce({ stdout: '', stderr: '' });
    await expect(createHyperframesClipGenerator(deps).generate(request())).rejects.toThrow(/without writing a video/);
  });

  it('does not pass off a clip left by an earlier render as a new one', async () => {
    await mkdir(projectDir(), { recursive: true });
    await writeFile(join(projectDir(), 'clip.mp4'), 'old');
    const deps = fakeDeps();
    deps.run.mockResolvedValueOnce({ stdout: '', stderr: '' });
    await expect(createHyperframesClipGenerator(deps).generate(request())).rejects.toThrow(/without writing a video/);
  });

  it('passes the signal to the renderer and rethrows an abort unwrapped', async () => {
    const controller = new AbortController();
    const deps = fakeDeps(async () => {
      controller.abort();
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    });
    const generator = createHyperframesClipGenerator(deps);
    const error = await generator.generate(request({ signal: controller.signal })).catch((e: Error) => e);
    expect(error).toMatchObject({ name: 'AbortError', message: 'aborted' });
    expect(deps.run.mock.calls[0][1].signal).toBe(controller.signal);
    await expect(generator.generate(request({ signal: controller.signal }))).rejects.toThrow();
    expect(deps.run).toHaveBeenCalledTimes(1);
  });

  it('probes for the CLI and for a ready renderer', async () => {
    const missing = createHyperframesClipGenerator({ ...fakeDeps(), find: async () => null });
    expect(await missing.probe()).toMatchObject({ available: false, reason: expect.stringMatching(/not installed/) });

    expect(await createHyperframesClipGenerator(fakeDeps()).probe()).toEqual({ available: true });

    const notReady = fakeDeps();
    notReady.run.mockResolvedValueOnce({ stdout: '{"ok":false}', stderr: '' });
    expect(await createHyperframesClipGenerator(notReady).probe()).toMatchObject({
      available: false,
      reason: expect.stringMatching(/not ready/),
    });
    expect(notReady.run.mock.calls[0][0]).toEqual(['doctor', '--json']);
    expect(notReady.run.mock.calls[0][1].cwd).toBe(tmpdir());

    const broken = fakeDeps();
    broken.run.mockRejectedValueOnce(new Error('spawn failed'));
    expect(await createHyperframesClipGenerator(broken).probe()).toMatchObject({
      available: false,
      reason: expect.stringMatching(/spawn failed/),
    });
    expect(broken.forget).toHaveBeenCalledTimes(1);
  });

  it('says the CLI is not installed when doctor fails because it was uninstalled', async () => {
    const deps = fakeDeps();
    deps.find = vi
      .fn()
      .mockResolvedValueOnce({ command: 'npx', args: ['--no-install', 'hyperframes'] })
      .mockResolvedValue(null);
    deps.run.mockRejectedValueOnce(new Error('hyperframes doctor exited with code 1: npx canceled'));
    expect(await createHyperframesClipGenerator(deps).probe()).toEqual({
      available: false,
      reason: expect.stringMatching(/^The HyperFrames CLI is not installed/),
    });
    expect(deps.forget).toHaveBeenCalledTimes(1);
  });

  it('runs doctor once for repeated and concurrent probes while the answer is fresh', async () => {
    let clock = 0;
    const deps = { ...fakeDeps(), now: () => clock };
    const generator = createHyperframesClipGenerator(deps);
    await Promise.all([generator.probe(), generator.probe()]);
    expect(await generator.probe()).toEqual({ available: true });
    expect(deps.run).toHaveBeenCalledTimes(1);
    clock += 31 * 60_000;
    await generator.probe();
    expect(deps.run).toHaveBeenCalledTimes(2);
  });

  it('keeps an unavailable answer only briefly', async () => {
    let clock = 0;
    const deps = { ...fakeDeps(), now: () => clock };
    deps.run.mockResolvedValueOnce({ stdout: '{"ok":false}', stderr: '' });
    const generator = createHyperframesClipGenerator(deps);
    expect((await generator.probe()).available).toBe(false);
    expect((await generator.probe()).available).toBe(false);
    expect(deps.run).toHaveBeenCalledTimes(1);
    clock += 5 * 60_000 + 1;
    expect(await generator.probe()).toEqual({ available: true });
    expect(deps.run).toHaveBeenCalledTimes(2);
  });

  it('probes again after a render fails', async () => {
    const deps = fakeDeps(async () => {
      throw new Error('hyperframes render exited with code 1: browser gone');
    });
    const generator = createHyperframesClipGenerator(deps);
    await generator.probe();
    await expect(generator.generate(request())).rejects.toThrow(/browser gone/);
    await generator.probe();
    expect(deps.run.mock.calls.filter(([args]) => args[0] === 'doctor')).toHaveLength(2);
  });

  it('is unavailable on Windows without running the CLI', async () => {
    const deps = { ...fakeDeps(), platform: 'win32' as const };
    expect(await createHyperframesClipGenerator(deps).probe()).toMatchObject({
      available: false,
      reason: expect.stringMatching(/not supported on Windows/),
    });
    expect(deps.run).not.toHaveBeenCalled();
  });
});
