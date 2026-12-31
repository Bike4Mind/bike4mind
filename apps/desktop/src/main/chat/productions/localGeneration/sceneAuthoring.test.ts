import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { StudioShot } from '@bike4mind/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openProjectDiscovery } from '../projectDiscovery';
import type { AuthoredShot, SceneReview } from './authoredSceneRunner';
import {
  MAX_SHOT_ATTEMPTS,
  MAX_TURN_ATTEMPTS,
  WORDS_ONLY,
  createSceneAuthoring,
  scenesInOtherLooks,
  type SceneAuthoringDeps,
  type SceneSubmission,
} from './sceneAuthoring';

let root: string;
let work: string;
let saved: string | null;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'scene-authoring-')));
  work = await realpath(await mkdtemp(join(tmpdir(), 'scene-authoring-work-')));
  saved = null;
  const files = { 'art/hiker.png': PNG, 'art/fake.png': 'text', '.env': 'KEY=1', 'notes.md': 'notes' };
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content);
  }
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(work, { recursive: true, force: true });
});

// A signature and header are all the asset check reads.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(25)]);
const CLEAN: SceneReview = { errors: [], warnings: [], frames: [{ atSeconds: 1, png: PNG }] };

const shot = (overrides: Partial<StudioShot> = {}): StudioShot => ({
  id: 'shot-1',
  title: 'Hook',
  prompt: 'the planner opens',
  durationMs: 4000,
  fileIds: [],
  ...overrides,
});

const submission = (overrides: Partial<SceneSubmission> = {}): SceneSubmission => ({
  shot: shot(),
  aspectRatios: ['16:9'],
  captions: true,
  scene: { html: '<img src="assets/hiker.png" alt="">', css: '', script: '' },
  assets: [{ path: 'art/hiker.png', name: 'hiker.png' }],
  ...overrides,
});

function setup(folder: string | null = root, extra: Partial<SceneAuthoringDeps> = {}) {
  const review = vi.fn(async (_shot: AuthoredShot, _dir: string, _signal: AbortSignal) => CLEAN);
  const runner = {
    probe: async () => ({ available: true }),
    review,
    frame: vi.fn(async (_shot: AuthoredShot) => Buffer.from('sheet')),
    render: vi.fn(async (_shot: AuthoredShot, dir: string) => join(dir, 'clip.mp4')),
  };
  const authoring = createSceneAuthoring({
    runner,
    openProject: async () => (folder ? openProjectDiscovery(folder) : null),
    store: {
      read: async () => saved,
      write: async text => {
        saved = text;
      },
    },
    ...extra,
  });
  return { authoring, runner, review };
}

const signal = () => new AbortController().signal;

describe('submitting a scene', () => {
  it('saves a scene that passes and returns its frames as one image', async () => {
    const { authoring, review } = setup();
    const result = await authoring.submit(submission({ sharedCss: ':root{--a:1}' }), signal());
    expect(result).toMatchObject({ status: 'saved', errors: [], attemptsLeft: MAX_SHOT_ATTEMPTS - 1 });
    expect(result.sheets.map(sheet => [sheet.aspectRatio, sheet.png.toString()])).toEqual([['16:9', 'sheet']]);
    expect(review.mock.calls[0]![0]).toMatchObject({
      size: { width: 1920, height: 1080 },
      durationSeconds: 4,
      sharedCss: ':root{--a:1}',
    });
    const prepared = await authoring.prepare(shot(), '16:9', work);
    expect(prepared).not.toHaveProperty('reason');
  });

  it('carries the shared styles to the next shot', async () => {
    const { authoring, review } = setup();
    await authoring.submit(submission({ sharedCss: ':root{--a:1}' }), signal());
    await authoring.submit(submission({ shot: shot({ id: 'shot-2', prompt: 'the route is shared' }) }), signal());
    expect(review.mock.calls[1]![0].sharedCss).toBe(':root{--a:1}');
  });

  it('stops at the attempt cap without another review', async () => {
    const { authoring, review } = setup();
    review.mockResolvedValue({ errors: ['Text overlaps.'], warnings: [], frames: [] });
    for (let i = 0; i < MAX_SHOT_ATTEMPTS; i++) {
      expect(await authoring.submit(submission(), signal())).toMatchObject({
        status: 'rejected',
        attemptsLeft: MAX_SHOT_ATTEMPTS - 1 - i,
      });
    }
    expect(await authoring.submit(submission(), signal())).toMatchObject({ status: 'capped', attemptsLeft: 0 });
    expect(review).toHaveBeenCalledTimes(MAX_SHOT_ATTEMPTS);
    expect(await authoring.prepare(shot(), '16:9', work)).toEqual({ reason: expect.stringMatching(/no scene/) });
  });

  it('counts a submission whose assets are refused, and one sent alongside it', async () => {
    const { authoring, review } = setup();
    const bad = submission({ assets: [{ path: '.env', name: 'env.png' }] });
    const results = await Promise.all(
      Array.from({ length: MAX_SHOT_ATTEMPTS + 2 }, () => authoring.submit(bad, signal()))
    );
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(MAX_SHOT_ATTEMPTS);
    expect(results.filter(result => result.status === 'capped')).toHaveLength(2);
    expect(review).not.toHaveBeenCalled();
  });

  it('caps the whole turn whatever the shots are called', async () => {
    const { authoring, review } = setup();
    for (let i = 0; i < MAX_TURN_ATTEMPTS + 3; i++) {
      await authoring.submit(submission({ shot: shot({ id: `shot-${i}`, prompt: `p ${i}` }) }), signal());
    }
    expect(review).toHaveBeenCalledTimes(MAX_TURN_ATTEMPTS);
  });

  it('keeps the last good scene when a revision fails', async () => {
    const { authoring, review, runner } = setup();
    await authoring.submit(submission(), signal());
    review.mockResolvedValueOnce({ errors: ['Broken.'], warnings: [], frames: [] });
    const revised = submission({ scene: { html: '<p>new</p>', css: '', script: '' } });
    expect(await authoring.submit(revised, signal())).toMatchObject({ status: 'rejected', earlierKept: true });
    const prepared = await authoring.prepare(shot(), '16:9', work);
    if ('reason' in prepared) throw new Error(prepared.reason);
    await prepared.render(signal());
    expect(runner.render.mock.calls[0]![0].scene.html).toContain('hiker.png');
  });

  it('reports a renderer failure as a rejection, but passes an abort on', async () => {
    const { authoring, review } = setup();
    review.mockRejectedValueOnce(new Error('browser crashed'));
    expect(await authoring.submit(submission(), signal())).toMatchObject({
      status: 'rejected',
      errors: ['browser crashed'],
    });
    const stop = new AbortController();
    review.mockImplementationOnce(async () => {
      stop.abort();
      throw new Error('stopped');
    });
    await expect(authoring.submit(submission(), stop.signal)).rejects.toThrow();
    expect(saved).toBeNull();
  });

  it.each([
    ['a secret', '.env', 'env.png', /not one of the listed/],
    ['a path outside', '../x.png', 'x.png', /not one of the listed/],
    ['a text file', 'notes.md', 'notes.png', /cannot be used/],
    ['a renamed text file', 'art/fake.png', 'fake.png', /not an image/],
    ['a changed type', 'art/hiker.png', 'hiker.svg', /keep/],
  ])('refuses %s as an asset', async (_what, path, name, message) => {
    const { authoring, review } = setup();
    const result = await authoring.submit(submission({ assets: [{ path, name }] }), signal());
    expect(result.errors.join()).toMatch(message);
    expect(review).not.toHaveBeenCalled();
  });
});

describe('a production in several shapes', () => {
  const wideTallSquare = (overrides: Partial<SceneSubmission> = {}) =>
    submission({ aspectRatios: ['16:9', '9:16', '1:1'], ...overrides });

  it('checks one scene in every shape as one attempt and shows the frames of each', async () => {
    const { authoring, review } = setup();
    const heard: string[] = [];
    const result = await authoring.submit(wideTallSquare(), signal(), ratio => heard.push(ratio));
    expect(result).toMatchObject({ status: 'saved', attemptsLeft: MAX_SHOT_ATTEMPTS - 1 });
    expect(
      review.mock.calls.map(([checked]) => [checked.aspectRatio, checked.size.width, checked.size.height])
    ).toEqual([
      ['16:9', 1920, 1080],
      ['9:16', 1080, 1920],
      ['1:1', 1080, 1080],
    ]);
    expect(heard).toEqual(['16:9', '9:16', '1:1']);
    expect(result.sheets.map(sheet => sheet.aspectRatio)).toEqual(['16:9', '9:16', '1:1']);
    for (const ratio of ['16:9', '9:16', '1:1']) {
      expect(await authoring.prepare(shot(), ratio, work)).not.toHaveProperty('reason');
    }
  });

  it('names the shapes that failed, saves nothing, and still shows every shape', async () => {
    const { authoring, review } = setup();
    review.mockImplementation(async ({ aspectRatio }) =>
      aspectRatio === '16:9' ? CLEAN : { ...CLEAN, errors: ['Logo is cut off.'] }
    );
    const result = await authoring.submit(wideTallSquare(), signal());
    expect(result).toMatchObject({ status: 'rejected', errors: ['9:16, 1:1: Logo is cut off.'] });
    expect(result.sheets).toHaveLength(3);
    expect(saved).toBeNull();
  });

  it('goes on to the other shapes when the check of one crashes', async () => {
    const { authoring, review } = setup();
    review.mockRejectedValueOnce(new Error('browser crashed'));
    const result = await authoring.submit(wideTallSquare(), signal());
    expect(result.errors).toEqual(['16:9: browser crashed']);
    expect(review).toHaveBeenCalledTimes(3);
  });

  it('stops between shapes when the turn is stopped', async () => {
    const { authoring, review } = setup();
    const stop = new AbortController();
    review.mockImplementationOnce(async () => {
      stop.abort();
      return CLEAN;
    });
    await expect(authoring.submit(wideTallSquare(), stop.signal)).rejects.toThrow();
    expect(review).toHaveBeenCalledTimes(1);
  });

  it('gives each shape the caption room its line needs, and none with captions off', async () => {
    const { authoring, review } = setup();
    const spoken = shot({ voiceLine: 'Plan the whole trip with your friends in one place today.' });
    await authoring.submit(wideTallSquare({ shot: spoken }), signal());
    const [wide, tall] = review.mock.calls.map(([checked]) => checked.captionFraction!);
    expect(tall).toBeGreaterThan(wide!);
    await authoring.submit(wideTallSquare({ shot: spoken, captions: false }), signal());
    expect(review.mock.calls.at(-1)![0].captionFraction).toBe(0);
  });

  it('still renders a scene saved when scenes had one shape, in that shape only', async () => {
    const { authoring } = setup();
    await authoring.submit(submission(), signal());
    const file = JSON.parse(saved!) as { scenes: Record<string, Record<string, unknown>> };
    for (const scene of Object.values(file.scenes)) {
      delete scene.aspectRatios;
      delete scene.captions;
      scene.aspectRatio = '16:9';
    }
    saved = JSON.stringify(file);
    expect(await authoring.has(shot(), ['9:16', '16:9'])).toBe(true);
    expect(await authoring.has(shot(), ['9:16'])).toBe(false);
    expect(await authoring.prepare(shot(), '16:9', work)).not.toHaveProperty('reason');
  });
});

describe('a production with a look', () => {
  const look = { id: 'paper-collage', colors: ['#2f6b4a'] } as const;
  const words = { html: '<div class="words"><span>Made by hand</span></div>', css: '', script: '' };

  it('loads the look into the check and the render, whatever is chosen later', async () => {
    const { authoring, review } = setup(root, { look });
    await authoring.submit(submission(), signal());
    expect(review.mock.calls[0]![0].look?.css).toContain('.paper');
    const later = setup(root, { look: { id: 'cinematic', colors: [] } });
    const prepared = await later.authoring.prepare(shot(), '16:9', work);
    if ('reason' in prepared) throw new Error(prepared.reason);
    await prepared.render(signal());
    expect(later.runner.render.mock.calls[0]![0].look?.css).toContain('.paper');
  });

  it('sends no look without one', async () => {
    const { authoring, review } = setup();
    await authoring.submit(submission({ scene: words, assets: [], middle: true }), signal());
    expect(review.mock.calls[0]![0]).not.toHaveProperty('look');
    expect(await authoring.style(['16:9'], true, signal())).toBeNull();
  });

  it('refuses a middle shot of words alone before rendering it, but not an end shot', async () => {
    const { authoring, review } = setup(root, { look });
    const wordy = submission({ scene: words, assets: [] });
    expect(await authoring.submit({ ...wordy, middle: true }, signal())).toMatchObject({
      status: 'rejected',
      errors: [WORDS_ONLY],
    });
    expect(review).not.toHaveBeenCalled();
    const end = await authoring.submit(wordy, signal());
    expect(end.status).toBe('saved');
    expect(end.warnings.join()).toMatch(/no logo or product picture/);
  });

  it('keeps the shared styles out of a self-contained scene, and as they were after it', async () => {
    const { authoring, review } = setup(root, { look });
    await authoring.submit(submission({ sharedCss: '.x{}' }), signal());
    await authoring.submit(
      submission({ shot: shot({ id: 'shot-2', prompt: 'filled' }), selfContained: true }),
      signal()
    );
    await authoring.submit(submission({ shot: shot({ id: 'shot-3', prompt: 'by hand' }) }), signal());
    expect(review.mock.calls.map(([checked]) => checked.sharedCss)).toEqual(['.x{}', '', '.x{}']);
  });

  it('does not carry shared styles over from another look', async () => {
    await setup(root, { look }).authoring.submit(submission({ sharedCss: '.x{}' }), signal());
    const { authoring, review } = setup(root, { look: { id: 'cinematic', colors: [] } });
    await authoring.submit(submission({ shot: shot({ id: 'shot-2', prompt: 'next' }) }), signal());
    expect(review.mock.calls[0]![0].sharedCss).toBe('');
  });

  it('finds the shots still in another look after it is changed or cleared', async () => {
    await setup(root, { look }).authoring.submit(submission(), signal());
    const shots = [shot({ id: 'shot-3' }), shot({ id: 'shot-4', prompt: 'not written yet' })];
    const old = [{ shotId: 'shot-3', look: 'paper-collage' }];
    expect(scenesInOtherLooks(saved, shots, 'cinematic')).toEqual(old);
    expect(scenesInOtherLooks(saved, shots, undefined)).toEqual(old);
    expect(scenesInOtherLooks(saved, shots, 'paper-collage')).toEqual([]);
    expect(scenesInOtherLooks(null, shots, 'cinematic')).toEqual([]);
  });

  it('draws the frames of the look with caption room only when captions are on', async () => {
    const { authoring, runner } = setup(root, { look });
    await authoring.style(['9:16'], true, signal());
    expect(runner.frame.mock.calls[0]![0].captionFraction).toBeGreaterThan(0.2);
    runner.frame.mockClear();
    await authoring.style(['9:16'], false, signal());
    expect(runner.frame.mock.calls[0]![0].captionFraction).toBe(0);
  });

  it('explains the look, and still does when its frames cannot be drawn', async () => {
    const { authoring, runner } = setup(root, { look });
    expect((await authoring.style(['16:9', '9:16'], true, signal()))?.sheets).toHaveLength(2);
    runner.frame.mockRejectedValue(new Error('no browser'));
    const style = await authoring.style(['16:9'], true, signal());
    expect(style?.sheets).toEqual([]);
    expect(style?.text).toContain('look.place');
  });

  it('uses an attached image with no folder linked, and refuses a project path there', async () => {
    const path = 'product-images/hiker.png';
    const images = {
      list: async () => ({ items: [], missing: [] }),
      locate: async (wanted: string) => (wanted === path ? join(root, 'art/hiker.png') : null),
    };
    const { authoring } = setup(null, { look, images });
    const own = submission({ assets: [{ path, name: 'hiker.png' }], middle: true });
    expect(await authoring.submit(own, signal())).toMatchObject({ status: 'saved' });
    expect(await authoring.prepare(shot(), '16:9', work)).not.toHaveProperty('reason');
    expect((await authoring.submit(submission(), signal())).errors.join()).toMatch(/no project folder is linked/);
  });
});

describe('preparing a saved scene', () => {
  it('follows its shot when the storyboard renumbers it', async () => {
    const { authoring } = setup();
    await authoring.submit(submission(), signal());
    expect(await authoring.prepare(shot({ id: 'shot-3' }), '16:9', work)).not.toHaveProperty('reason');
  });

  it('says why a scene no longer fits its shot', async () => {
    const { authoring } = setup();
    await authoring.submit(submission(), signal());
    expect(await authoring.prepare(shot({ durationMs: 6000 }), '16:9', work)).toEqual({
      reason: expect.stringMatching(/length/),
    });
    expect(await authoring.prepare(shot(), '9:16', work)).toEqual({ reason: expect.stringMatching(/aspect ratio/) });
    expect(await authoring.prepare(shot({ prompt: 'another' }), '16:9', work)).toEqual({
      reason: expect.stringMatching(/no scene/),
    });
  });

  it('says when there is no linked folder, or an asset is gone', async () => {
    await setup().authoring.submit(submission(), signal());
    expect(await setup(null).authoring.prepare(shot(), '16:9', work)).toEqual({
      reason: expect.stringMatching(/no project folder/),
    });
    await rm(join(root, 'art/hiker.png'));
    expect(await setup().authoring.prepare(shot(), '16:9', work)).toEqual({
      reason: expect.stringMatching(/hiker\.png/),
    });
  });

  it('treats an unreadable scenes file as no scenes', async () => {
    saved = '{broken';
    expect(await setup().authoring.prepare(shot(), '16:9', work)).toEqual({
      reason: expect.stringMatching(/no scene/),
    });
  });

  it('copies the assets rather than pointing at the project', async () => {
    const { authoring, runner } = setup();
    await authoring.submit(submission(), signal());
    const prepared = await authoring.prepare(shot(), '16:9', work);
    if ('reason' in prepared) throw new Error(prepared.reason);
    await prepared.render(signal());
    const [asset] = runner.render.mock.calls[0]![0].assets;
    expect(asset!.path.startsWith(work)).toBe(true);
    expect(await readFile(asset!.path)).toEqual(PNG);
  });
});
