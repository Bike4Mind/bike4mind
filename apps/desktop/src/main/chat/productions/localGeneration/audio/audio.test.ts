import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAudioLibrary } from './library';
import { parseAudioManifest, type AudioManifest } from './manifest';
import { createMusicGenerator } from './MusicGenerator';
import { parsePromptTags, selectAsset } from './selection';
import { createSoundEffectsGenerator } from './SoundEffectsGenerator';
import { pickLocalGenerator, probeLocalSteps } from '../registry';
import { decodeWav, durationOf, encodeWav, levelTo, trimWithFadeOut, type PcmAudio } from './wav';

const RATE = 1000;

function tone(seconds: number, value = 10000): PcmAudio {
  return { sampleRate: RATE, channels: 1, samples: new Int16Array(Math.round(seconds * RATE)).fill(value) };
}

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function asset(id: string, bytes: Uint8Array, extra: Record<string, unknown>) {
  return {
    id,
    file: `${id}.wav`,
    url: `https://example.invalid/${id}.wav`,
    sha256: sha(bytes),
    license: 'CC0-1.0',
    sourceUrl: `https://example.invalid/source/${id}`,
    author: 'Test',
    durationSeconds: 1,
    ...extra,
  };
}

const bedBytes = encodeWav(tone(3));
const calmBytes = encodeWav(tone(4, 5000));
const whooshBytes = encodeWav(tone(0.5));
const hitBytes = encodeWav(tone(0.25));
const files: Record<string, Uint8Array> = {
  'bed-upbeat': bedBytes,
  'bed-calm': calmBytes,
  'fx-whoosh': whooshBytes,
  'fx-hit': hitBytes,
};

function makeManifest(): AudioManifest {
  return parseAudioManifest({
    version: 1,
    assets: [
      asset('bed-upbeat', bedBytes, {
        kind: 'music',
        moods: ['upbeat', 'energetic'],
        tempoBpm: 128,
        cuePointsSeconds: [1, 2],
      }),
      asset('bed-calm', calmBytes, { kind: 'music', moods: ['calm'], tempoBpm: 70 }),
      asset('fx-whoosh', whooshBytes, { kind: 'sfx', sfxKind: 'whoosh' }),
      asset('fx-hit', hitBytes, { kind: 'sfx', sfxKind: 'hit' }),
    ],
  });
}

let dir: string;
let workDir: string;
let downloads: string[];

const fakeFetch = (async (url: string) => {
  downloads.push(url);
  const id = /\/([^/]+)\.wav$/.exec(url)![1];
  return new Response(files[id] as unknown as ConstructorParameters<typeof Response>[0], { status: 200 });
}) as unknown as typeof fetch;

const makeLibrary = (manifest = makeManifest()) =>
  createAudioLibrary({ manifest, resolveDir: async () => dir, fetchImpl: fakeFetch });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'audio-lib-'));
  workDir = await mkdtemp(join(tmpdir(), 'audio-work-'));
  downloads = [];
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(workDir, { recursive: true, force: true });
});

const request = (over: Record<string, unknown> = {}) => ({
  productionId: 'p1',
  step: 'music' as const,
  durationSeconds: 2,
  aspectRatio: '16:9',
  workDir,
  signal: new AbortController().signal,
  ...over,
});

describe('tag selection', () => {
  it('parses mood, tempo and kind tokens', () => {
    expect(parsePromptTags('mood:calm mood:warm tempo:fast kind:riser')).toEqual({
      moods: ['calm', 'warm'],
      tempoBand: 'fast',
      sfxKind: 'riser',
    });
    expect(parsePromptTags('tempo:96').tempoBpm).toBe(96);
    expect(parsePromptTags(undefined)).toEqual({ moods: [] });
  });

  it('picks the music bed that matches mood and tempo', () => {
    const { assets } = makeManifest();
    expect(selectAsset(assets, 'music', parsePromptTags('mood:calm'))?.id).toBe('bed-calm');
    expect(selectAsset(assets, 'music', parsePromptTags('mood:energetic tempo:fast'))?.id).toBe('bed-upbeat');
  });

  it('breaks ties by cue alignment, then by seed', () => {
    const { assets } = makeManifest();
    expect(selectAsset(assets, 'music', parsePromptTags(''), { cuts: [1.1, 2] })?.id).toBe('bed-upbeat');
    const pick = (seed: string) => selectAsset(assets, 'music', parsePromptTags(''), { seed })?.id;
    expect(pick('p1')).toBe(pick('p1'));
    expect(new Set(Array.from({ length: 20 }, (_, i) => pick(`p${i}`))).size).toBe(2);
  });

  it('gives a requested effect kind, or its neighbour when the library has none', () => {
    const { assets } = makeManifest();
    expect(selectAsset(assets, 'sfx', parsePromptTags('kind:hit'))?.id).toBe('fx-hit');
    expect(selectAsset(assets, 'sfx', parsePromptTags('kind:riser'))?.id).toBe('fx-whoosh');
  });

  it('matches plain keywords against effect kinds and tags', () => {
    const { assets } = makeManifest();
    expect(selectAsset(assets, 'sfx', parsePromptTags('metal impact'))?.id).toBe('fx-hit');
    expect(selectAsset(assets, 'sfx', parsePromptTags('fast whoosh'))?.id).toBe('fx-whoosh');
    expect(selectAsset(assets, 'sfx', parsePromptTags('a swoosh transition'))?.id).toBe('fx-whoosh');
    expect(selectAsset(assets, 'sfx', parsePromptTags('kind:whoosh impact'))?.id).toBe('fx-whoosh');
  });

  it('lets a mood or tempo word in free text steer the music bed', () => {
    const { assets } = makeManifest();
    expect(selectAsset(assets, 'music', parsePromptTags('energetic montage'))?.id).toBe('bed-upbeat');
    expect(selectAsset(assets, 'music', parsePromptTags('a fast cut'))?.id).toBe('bed-upbeat');
    expect(selectAsset(assets, 'music', parsePromptTags('slow and calm'))?.id).toBe('bed-calm');
  });

  it('rejects duplicate ids and non-CC0 licences', () => {
    const m = makeManifest();
    expect(() => parseAudioManifest({ ...m, assets: [m.assets[0], m.assets[0]] })).toThrow(/Duplicate/);
    expect(() => parseAudioManifest({ version: 1, assets: [{ ...m.assets[0], license: 'CC-BY-4.0' }] })).toThrow();
  });
});

describe('trimming', () => {
  it('cuts to length and fades to silence', () => {
    const out = trimWithFadeOut(tone(3), 2, { fadeOutSeconds: 0.5, loop: false });
    expect(durationOf(out)).toBe(2);
    expect(out.samples[0]).toBe(10000);
    expect(out.samples[out.samples.length - 1]).toBe(0);
    expect(out.samples[1000]).toBe(10000);
  });

  it('loops a short bed to fill the requested length', () => {
    expect(durationOf(trimWithFadeOut(tone(1), 2.5, { fadeOutSeconds: 0.2, loop: true }))).toBe(2.5);
    expect(durationOf(trimWithFadeOut(tone(1), 2.5, { fadeOutSeconds: 0.2, loop: false }))).toBe(1);
  });

  it('crossfades the loop seam so a looped bed does not click', () => {
    const ramp: PcmAudio = {
      sampleRate: RATE,
      channels: 1,
      samples: Int16Array.from({ length: 1000 }, (_, i) => i * 10),
    };
    const maxStep = (audio: PcmAudio) =>
      Math.max(...Array.from(audio.samples.slice(1), (v, i) => Math.abs(v - audio.samples[i])));
    const hard = trimWithFadeOut(ramp, 2.5, { fadeOutSeconds: 0, loop: true });
    const soft = trimWithFadeOut(ramp, 2.5, { fadeOutSeconds: 0, loop: true, loopCrossfadeSeconds: 0.05 });
    expect(maxStep(hard)).toBeGreaterThan(5000);
    expect(maxStep(soft)).toBeLessThan(500);
    expect(durationOf(soft)).toBe(2.5);
  });

  it('does not bake a fade into a looped music bed', async () => {
    const result = await createMusicGenerator(makeLibrary()).generate(
      request({ prompt: 'mood:calm', durationSeconds: 2 })
    );
    const out = decodeWav(await readFile(result.path));
    expect(out.samples[out.samples.length - 1]).toBe(out.samples[0]);
  });

  it('levels a loud and a quiet bed alike, without pushing a peak over the ceiling', () => {
    const rms = 32768 * 10 ** (-18 / 20);
    for (const value of [300, 30000]) {
      expect(Math.abs(levelTo(tone(1, value), -18, -1).samples[0] - rms)).toBeLessThan(2);
    }
    const spiky = tone(1, 100);
    spiky.samples[10] = 20000;
    expect(Math.max(...levelTo(spiky, -18, -1).samples)).toBeLessThanOrEqual(Math.ceil(32768 * 10 ** (-1 / 20)));
    expect(levelTo(tone(1, 0), -18, -1).samples[0]).toBe(0);
  });

  it('loops a bed that fades out before its ending, so a long cut has no silent gap', async () => {
    const fading = tone(3);
    fading.samples.fill(0, 2 * RATE);
    const bytes = encodeWav(fading);
    files['bed-fading'] = bytes;
    const manifest = parseAudioManifest({
      version: 1,
      assets: [asset('bed-fading', bytes, { kind: 'music', moods: ['calm'], durationSeconds: 3, loopEndSeconds: 2 })],
    });
    const result = await createMusicGenerator(makeLibrary(manifest)).generate(request({ durationSeconds: 7 }));
    const out = decodeWav(await readFile(result.path));
    expect(durationOf(out)).toBe(7);
    expect(Math.min(...out.samples)).toBeGreaterThan(0);
  });

  it('rejects extensible and 24-bit WAV with a clear error', () => {
    const extensible = encodeWav(tone(0.1));
    new DataView(extensible.buffer).setUint16(20, 0xfffe, true);
    expect(() => decodeWav(extensible)).toThrow(/extensible/);
    const deep = encodeWav(tone(0.1));
    new DataView(deep.buffer).setUint16(34, 24, true);
    expect(() => decodeWav(deep)).toThrow(/24-bit/);
  });

  it('round-trips through WAV encoding', () => {
    const decoded = decodeWav(encodeWav(tone(0.1, -123)));
    expect(decoded.sampleRate).toBe(RATE);
    expect(decoded.samples[5]).toBe(-123);
  });
});

describe('probe and generation', () => {
  it('reports unavailable for an empty library', async () => {
    const empty = createAudioLibrary({
      manifest: parseAudioManifest({ version: 1, assets: [] }),
      resolveDir: async () => dir,
    });
    expect((await createMusicGenerator(empty).probe()).available).toBe(false);
    expect((await createSoundEffectsGenerator(empty).probe()).available).toBe(false);
  });

  it('is available from an empty cache and downloads on the first generation', async () => {
    const library = makeLibrary();
    const generators = [createMusicGenerator(library), createSoundEffectsGenerator(library)];
    expect(await readdir(dir)).toEqual([]);
    const probed = await probeLocalSteps(generators);
    expect(probed.music).toEqual({ available: true });
    expect(probed.soundEffects).toEqual({ available: true });
    const music = await pickLocalGenerator('music', generators);
    expect(music).not.toBeNull();
    const result = await music!.generate(request({ prompt: 'mood:calm', durationSeconds: 2 }));
    expect(downloads).toEqual(['https://example.invalid/bed-calm.wav']);
    expect(result.durationSeconds).toBe(2);
    expect(await readdir(dir)).toContain('bed-calm.wav');
  });

  it('downloads on first use, verifies the checksum, and trims with the measured length', async () => {
    const generator = createMusicGenerator(makeLibrary());
    const result = await generator.generate(request({ prompt: 'mood:calm', durationSeconds: 2 }));
    expect(downloads).toEqual(['https://example.invalid/bed-calm.wav']);
    expect(result.mimeType).toBe('audio/wav');
    expect(result.durationSeconds).toBe(2);
    expect(durationOf(decodeWav(await readFile(result.path)))).toBe(2);
  });

  it('rejects a download that fails its checksum', async () => {
    const bad = createAudioLibrary({
      manifest: makeManifest(),
      resolveDir: async () => dir,
      fetchImpl: (async () => new Response(new Uint8Array([1, 2, 3]))) as unknown as typeof fetch,
    });
    await expect(createMusicGenerator(bad).generate(request({ prompt: 'mood:calm' }))).rejects.toThrow(/checksum/);
  });

  it('keeps the full matching sound effect when no shorter length is asked for', async () => {
    const result = await createSoundEffectsGenerator(makeLibrary()).generate(
      request({ step: 'soundEffects', prompt: 'kind:hit', shotId: 's1' })
    );
    expect(result.durationSeconds).toBe(0.25);
    expect(result.path).toContain('fx-hit');
    expect(sha(await readFile(result.path))).toBe(sha(hitBytes));
  });

  it('trims a sound effect to the requested duration with a short fade-out', async () => {
    const result = await createSoundEffectsGenerator(makeLibrary()).generate(
      request({ step: 'soundEffects', prompt: 'kind:whoosh', shotId: 's1', durationSeconds: 0.2 })
    );
    expect(result.durationSeconds).toBe(0.2);
    const out = decodeWav(await readFile(result.path));
    expect(durationOf(out)).toBe(0.2);
    expect(out.samples[0]).toBe(10000);
    expect(out.samples[out.samples.length - 1]).toBe(0);
  });

  it('keeps a shot id with path characters inside the work dir', async () => {
    const result = await createSoundEffectsGenerator(makeLibrary()).generate(
      request({ step: 'soundEffects', prompt: 'kind:hit', shotId: '../../escape' })
    );
    expect(dirname(result.path)).toBe(workDir);
  });

  it('stops when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      createMusicGenerator(makeLibrary()).generate(request({ signal: controller.signal }))
    ).rejects.toThrow();
    expect(downloads).toEqual([]);
  });
});

describe('library downloads', () => {
  const calmAsset = () => makeManifest().assets.find(a => a.id === 'bed-calm')!;
  const waitForAbort = (async (_url: string, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
    })) as unknown as typeof fetch;

  it('rejects and leaves no file when aborted mid-download', async () => {
    const controller = new AbortController();
    const library = createAudioLibrary({
      manifest: makeManifest(),
      resolveDir: async () => dir,
      fetchImpl: waitForAbort,
    });
    const pending = library.ensureAsset(calmAsset(), controller.signal);
    setTimeout(() => controller.abort(), 10);
    await expect(pending).rejects.toThrow();
    expect(await readdir(dir)).toEqual([]);
  });

  it('times out a stalled download with a clear message', async () => {
    const library = createAudioLibrary({
      manifest: makeManifest(),
      resolveDir: async () => dir,
      fetchImpl: waitForAbort,
      downloadTimeoutMs: 20,
    });
    await expect(library.ensureAsset(calmAsset(), new AbortController().signal)).rejects.toThrow(/timed out/);
    expect(await readdir(dir)).toEqual([]);
  });

  it('rejects a declared content-length above the cap', async () => {
    const library = createAudioLibrary({
      manifest: makeManifest(),
      resolveDir: async () => dir,
      fetchImpl: (async () =>
        new Response(calmBytes as unknown as ConstructorParameters<typeof Response>[0], {
          headers: { 'content-length': String(50 * 1024 * 1024) },
        })) as unknown as typeof fetch,
    });
    await expect(library.ensureAsset(calmAsset())).rejects.toThrow(/larger than expected/);
    expect(await readdir(dir)).toEqual([]);
  });

  it('rejects a body that exceeds the cap without a content-length', async () => {
    const library = createAudioLibrary({
      manifest: makeManifest(),
      resolveDir: async () => dir,
      fetchImpl: (async () => new Response(new Uint8Array(3 * 1024 * 1024))) as unknown as typeof fetch,
    });
    await expect(library.ensureAsset(calmAsset())).rejects.toThrow(/larger than expected/);
    expect(await readdir(dir)).toEqual([]);
  });

  it('reads an effect without a url from the app itself, and refuses a changed one', async () => {
    const manifest = parseAudioManifest({
      version: 1,
      assets: [asset('fx-hit', hitBytes, { kind: 'sfx', sfxKind: 'hit', url: undefined })],
    });
    const open = () =>
      createAudioLibrary({ manifest, bundledDir: () => dir, resolveDir: async () => workDir, fetchImpl: fakeFetch });
    await expect(open().ensureAsset(manifest.assets[0])).rejects.toThrow(/missing/);
    await writeFile(join(dir, 'fx-hit.wav'), hitBytes);
    expect(await open().ensureAsset(manifest.assets[0])).toBe(join(dir, 'fx-hit.wav'));
    expect(await open().isPresent('sfx')).toBe(true);
    await writeFile(join(dir, 'fx-hit.wav'), new Uint8Array([1]));
    await expect(open().ensureAsset(manifest.assets[0])).rejects.toThrow(/checksum/);
    expect(downloads).toEqual([]);
  });

  it('re-downloads a corrupt cached file', async () => {
    await writeFile(join(dir, 'bed-calm.wav'), new Uint8Array([9, 9, 9]));
    const path = await makeLibrary().ensureAsset(calmAsset());
    expect(downloads).toHaveLength(1);
    expect(sha(await readFile(path))).toBe(calmAsset().sha256);
  });

  it('lets concurrent fetches of the same asset both succeed', async () => {
    const library = makeLibrary();
    const [a, b] = await Promise.all([library.ensureAsset(calmAsset()), library.ensureAsset(calmAsset())]);
    expect(a).toBe(b);
    expect(sha(await readFile(a))).toBe(calmAsset().sha256);
    expect(await readdir(dir)).toEqual(['bed-calm.wav']);
  });

  it('does not re-read a file it has already verified', async () => {
    const library = makeLibrary();
    const path = await library.ensureAsset(calmAsset());
    await writeFile(path, new Uint8Array([1]));
    expect(await library.ensureAsset(calmAsset())).toBe(path);
    expect(downloads).toHaveLength(1);
  });
});
