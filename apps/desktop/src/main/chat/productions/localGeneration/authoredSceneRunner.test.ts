import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAuthoredSceneRunner, readCheckReport, type AuthoredShot } from './authoredSceneRunner';
import { HyperframesExitError, type runHyperframes } from './hyperframesCli';

let root: string;
let cli: string;
let asset: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'authored-runner-')));
  cli = join(root, 'cli/bin/hyperframes.mjs');
  const gsap = join(root, 'cli/dist/vendor/npm/gsap@3.14.2/dist');
  await mkdir(join(root, 'cli/bin'), { recursive: true });
  await mkdir(gsap, { recursive: true });
  await writeFile(cli, '');
  await writeFile(join(gsap, 'gsap.min.js'), 'gsap');
  asset = join(root, 'hiker-source.png');
  await writeFile(asset, 'art');
});
afterEach(() => rm(root, { recursive: true, force: true }));

const CLEAN = JSON.stringify({ ok: true, lint: { findings: [] }, runtime: { findings: [] } });

function setup(check: () => string = () => CLEAN) {
  const run = vi.fn(async (args: string[], _options: Parameters<typeof runHyperframes>[1]) => {
    if (args[0] === 'browser') return { stdout: `${asset}\n`, stderr: '' };
    if (args[0] === 'check') return { stdout: check(), stderr: '' };
    if (args[0] === 'snapshot') {
      const out = args[args.indexOf('--output') + 1]!;
      for (const at of args[args.indexOf('--at') + 1]!.split(',')) await writeFile(join(out, `at-${at}s.png`), at);
    }
    if (args[0] === 'render') await writeFile(args[args.indexOf('--output') + 1]!, 'video');
    return { stdout: '', stderr: '' };
  });
  const find = vi.fn(async () => ({ command: cli, args: [] as string[] }));
  return { run, find, runner: createAuthoredSceneRunner({ find, run, platform: 'darwin' }) };
}

const shot = (overrides: Partial<AuthoredShot> = {}): AuthoredShot => ({
  scene: { html: '<img src="assets/hiker.png" alt="">', css: '', script: '' },
  sharedCss: '',
  assets: [{ name: 'hiker.png', path: asset }],
  size: { width: 1920, height: 1080 },
  durationSeconds: 4,
  ...overrides,
});

const signal = () => new AbortController().signal;
const commands = (run: ReturnType<typeof setup>['run']) => run.mock.calls.map(([args]) => args[0]);

describe('the authored scene runner', () => {
  it('builds a folder that holds only the page, GSAP and the copied assets', async () => {
    const { runner, run } = setup();
    await runner.review(shot(), join(root, 'work'), signal());
    const dir = run.mock.calls.find(([args]) => args[0] === 'check')![0][1]!;
    expect((await readdir(dir)).sort()).toEqual(['assets', 'index.html']);
    expect((await readdir(join(dir, 'assets'))).sort()).toEqual(['gsap.min.js', 'hiker.png']);
    expect(await readFile(join(dir, 'assets/hiker.png'), 'utf8')).toBe('art');
  });

  it('runs every command that opens the page offline', async () => {
    const { runner, run } = setup();
    await runner.review(shot(), join(root, 'work'), signal());
    await runner.render(shot(), join(root, 'work'), signal());
    const opened = run.mock.calls.filter(([args]) => args[0] !== 'browser');
    expect(opened.map(([args]) => args[0])).toEqual(['check', 'snapshot', 'render']);
    for (const [args, options] of opened) {
      expect(options.env).toMatchObject({ PRODUCER_RESTRICT_PAGE_NETWORK: 'true' });
      expect(options.env!.NODE_OPTIONS).toContain('offline-node.cjs');
      // The launch files must not be served to the page.
      expect(options.env!.HYPERFRAMES_BROWSER_PATH!.startsWith(`${args[1]}/`)).toBe(false);
    }
    expect(opened.at(-1)![0]).toContain('--refuse-outside-files');
  });

  it('starts nothing for a scene that breaks the rules, even when asked to render it', async () => {
    const { runner, run } = setup();
    const bad = shot({ scene: { html: '<iframe src="https://example.com"></iframe>', css: '', script: '' } });
    const review = await runner.review(bad, join(root, 'work'), signal());
    expect(review.errors.join()).toMatch(/iframe/);
    expect(review.frames).toEqual([]);
    await expect(runner.render(bad, join(root, 'work'), signal())).rejects.toThrow(/iframe/);
    expect(run).not.toHaveBeenCalled();
  });

  it.each(['../escape.png', 'gsap.min.js', 'page.html', '.hidden.png', 'a/b.png'])(
    'refuses the asset name %s',
    async name => {
      const { runner, run } = setup();
      const plain = { html: '<p>x</p>', css: '', script: '' };
      const review = await runner.review(
        shot({ scene: plain, assets: [{ name, path: asset }] }),
        join(root, 'work'),
        signal()
      );
      expect(review.errors.join()).toMatch(/asset name/);
      expect(run).not.toHaveBeenCalled();
    }
  );

  it('returns the frames in order for a clean scene', async () => {
    const { runner } = setup();
    const { errors, frames } = await runner.review(shot(), join(root, 'work'), signal());
    expect(errors).toEqual([]);
    expect(frames.length).toBeGreaterThan(1);
    for (const frame of frames) expect(frame.png.toString()).toBe(String(frame.atSeconds));
  });

  it('reviews the opening frame of a shot in a look, which is its still picture', async () => {
    const { runner } = setup();
    const look = { css: '', script: 'return {};', handoverSeconds: 0.5 };
    const styled = await runner.review(shot({ look }), join(root, 'work'), signal());
    expect(styled.frames.map(frame => frame.atSeconds)).toContain(0);
    const plain = await runner.review(shot(), join(root, 'work'), signal());
    expect(plain.frames.map(frame => frame.atSeconds)).not.toContain(0);
    expect(styled.frames).toHaveLength(plain.frames.length);
  });

  it('reads the report of a failed check and takes no frames of a page that does not run', async () => {
    const report = {
      ok: false,
      runtime: { findings: [{ severity: 'error', message: 'hero is not defined', fixHint: 'Declare it.' }] },
    };
    const { runner, run } = setup(() => {
      throw new HyperframesExitError('exited with code 1', JSON.stringify(report));
    });
    const review = await runner.review(shot(), join(root, 'work'), signal());
    expect(review.errors).toEqual(['hero is not defined Declare it.']);
    expect(commands(run)).not.toContain('snapshot');
  });

  it('still shows the frames of a scene whose only errors are in its layout', async () => {
    const report = {
      layout: { findings: [{ severity: 'error', message: 'Text overlaps.', selector: '#a', time: 1 }] },
    };
    const { runner } = setup(() => JSON.stringify(report));
    const review = await runner.review(shot(), join(root, 'work'), signal());
    expect(review.errors).toEqual(['#a at 1s: Text overlaps.']);
    expect(review.frames.length).toBeGreaterThan(0);
  });

  it('fails, rather than passing the scene, when the check gives no report', async () => {
    const { runner } = setup(() => 'no json');
    await expect(runner.review(shot(), join(root, 'work'), signal())).rejects.toThrow(/no report/);
  });

  it('finds the browser and GSAP again after HyperFrames is updated', async () => {
    const { runner } = setup();
    await runner.review(shot(), join(root, 'work'), signal());
    const vendor = join(root, 'cli/dist/vendor/npm');
    await rename(join(vendor, 'gsap@3.14.2'), join(vendor, 'gsap@3.15.0'));
    expect((await runner.review(shot(), join(root, 'work'), signal())).errors).toEqual([]);
  });

  it('says why it is unavailable without a CLI, or without its bundled GSAP', async () => {
    const missing = setup();
    missing.find.mockResolvedValue(null as never);
    expect(await missing.runner.probe()).toMatchObject({
      available: false,
      reason: expect.stringMatching(/not installed/),
    });
    await rm(join(root, 'cli/dist'), { recursive: true });
    expect(await setup().runner.probe()).toMatchObject({ available: false, reason: expect.stringMatching(/GSAP/) });
  });
});

describe('readCheckReport', () => {
  it('only warns about contrast while the transition of a look crosses the words', () => {
    const failure = (time: number) => ({
      code: 'contrast_aa_failure',
      severity: 'error',
      message: `Contrast at ${time}`,
      time,
    });
    const report = JSON.stringify({ contrast: { findings: [failure(0.25), failure(2), failure(3.8)] } });
    const { errors, warnings } = readCheckReport(report, { handoverSeconds: 0.5, durationSeconds: 4 });
    expect(errors).toEqual(['Contrast at 2']);
    expect(warnings).toEqual(['Contrast at 0.25', 'Contrast at 3.8']);
    expect(readCheckReport(report).errors).toHaveLength(3);
  });

  it('leaves out findings about a whole film and caps what goes back to the director', () => {
    const findings = [
      { severity: 'warning', message: 'The film has no sound: no clip in it plays audio.' },
      ...Array.from({ length: 40 }, (_, i) => ({ severity: 'warning', message: `Low contrast ${i}` })),
      { severity: 'info', message: 'note' },
    ];
    const { errors, warnings } = readCheckReport(JSON.stringify({ craft: { findings } }));
    expect(errors).toEqual([]);
    expect(warnings.length).toBeLessThanOrEqual(8);
    expect(warnings.join()).not.toMatch(/no sound|note/);
  });
});
