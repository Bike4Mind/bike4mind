import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildComposition,
  CLIP_MOVES,
  createHyperframesClipGenerator,
  frameSize,
  pickMove,
  type ClipGeneratorDeps,
} from './hyperframesClipGenerator';
import type { LocalGenerationRequest } from './LocalGenerator';
import { localGenerators, pickLocalGenerator } from './registry';

let dir: string;
let keyFrame: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'hf-clip-'));
  keyFrame = join(dir, 'frame.png');
  await writeFile(keyFrame, 'png');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function request(overrides: Partial<LocalGenerationRequest> = {}): LocalGenerationRequest {
  return {
    productionId: 'p1',
    step: 'clips',
    shotId: 's1',
    prompt: 'punch-in',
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

describe('pickMove', () => {
  it('reads the move named in the prompt, in any spelling', () => {
    expect(pickMove('Punch in on the face')).toBe('punch-in');
    expect(pickMove('slow Ken Burns')).toBe('ken-burns');
    expect(pickMove('parallax drift')).toBe('parallax');
    expect(pickMove('caption_reveal')).toBe('caption-reveal');
  });

  it('takes the first move named, and Ken Burns when none is', () => {
    expect(pickMove('parallax then punch-in')).toBe('parallax');
    expect(pickMove('something calm')).toBe('ken-burns');
    expect(pickMove(undefined)).toBe('ken-burns');
  });
});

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

describe('buildComposition', () => {
  const base = { width: 1920, height: 1080, durationSeconds: 4, imageFile: 'keyframe.png', caption: 'Hello <world>' };

  it.each(CLIP_MOVES)('builds a sized, timed, finite composition for %s', move => {
    const html = buildComposition({ ...base, move });
    expect(html).toContain('data-composition-id="shot" data-no-timeline');
    expect(html).toContain('data-width="1920" data-height="1080" data-duration="4"');
    expect(html).toContain('class="clip" data-start="0" data-duration="4"');
    expect(html).not.toMatch(/infinite|<script|https?:/);
    expect(html).toMatch(/animation: [\w-]+ 4s /);
  });

  it('animates a wrapper inside the clip, never the clip itself', () => {
    for (const move of CLIP_MOVES) {
      expect(buildComposition({ ...base, move })).not.toMatch(/\.clip \{[^}]*animation/);
    }
  });

  it('uses two layers for parallax and one for the other moves', () => {
    expect(buildComposition({ ...base, move: 'parallax' })).toMatch(/layer back[\s\S]*layer front/);
    expect(buildComposition({ ...base, move: 'punch-in' })).toContain('@keyframes punch-in');
    expect(buildComposition({ ...base, move: 'ken-burns' })).not.toContain('layer back');
  });

  it('shows the escaped caption only for caption-reveal', () => {
    const reveal = buildComposition({ ...base, move: 'caption-reveal' });
    expect(reveal).toContain('Hello &lt;world&gt;');
    expect(reveal).toContain('@keyframes caption-reveal');
    expect(buildComposition({ ...base, move: 'ken-burns' })).not.toContain('Hello');
    expect(buildComposition({ ...base, move: 'caption-reveal', caption: undefined })).not.toContain('class="caption"');
  });
});

describe('hyperframesClipGenerator', () => {
  it('is registered for the clips step', async () => {
    const registered = localGenerators.find(generator => generator.id === 'hyperframes-clips');
    expect(registered?.step).toBe('clips');
    const ready = createHyperframesClipGenerator(fakeDeps());
    expect((await pickLocalGenerator('clips', [ready]))?.id).toBe('hyperframes-clips');
  });

  it('renders the shot to an MP4 of its length at the production aspect ratio', async () => {
    const deps = fakeDeps();
    const result = await createHyperframesClipGenerator(deps).generate(
      request({ aspectRatio: '9:16', line: 'A line', prompt: 'caption reveal' })
    );
    expect(result).toEqual({
      path: join(dir, 'work', 'clip-s1', 'clip.mp4'),
      mimeType: 'video/mp4',
      durationSeconds: 4,
    });
    const [args, opts] = deps.run.mock.calls[0];
    expect(args).toEqual(['render', join(dir, 'work', 'clip-s1'), '--output', result.path, '--fps', '30']);
    expect(opts.cwd).toBe(join(dir, 'work', 'clip-s1'));
    const html = await readFile(join(dir, 'work', 'clip-s1', 'index.html'), 'utf8');
    expect(html).toContain('data-width="1080" data-height="1920"');
    expect(html).toContain('A line');
    expect(await readFile(join(dir, 'work', 'clip-s1', 'keyframe.png'), 'utf8')).toBe('png');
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

  it('fails a shot with no key frame, a non-image or a bad length without rendering', async () => {
    const deps = fakeDeps();
    const generator = createHyperframesClipGenerator(deps);
    await expect(generator.generate(request({ inputPath: undefined }))).rejects.toThrow(/Shot s1: .*no key frame/);
    await expect(generator.generate(request({ inputPath: join(dir, 'a.mp3') }))).rejects.toThrow(/not an image/);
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
    const projectDir = join(dir, 'work', 'clip-s1');
    await mkdir(projectDir, { recursive: true });
    await writeFile(join(projectDir, 'clip.mp4'), 'old');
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
