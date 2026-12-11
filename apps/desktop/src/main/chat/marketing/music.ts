import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { z } from 'zod';
import {
  PRODUCT_BRAND_FILE_PATH,
  type ProductBrandFrontmatter,
  type ProductBrandMusic,
  type PublicMusicModel,
} from '@bike4mind/common';
import { runMusicJob, type MusicJobClient, type MusicPollOptions } from '../media/audioGeneration';
import type { MediaApiClient } from '../media/MediaApiClient';
import { pickMusicModel, planMusicRequest } from '../media/musicModels';
import { PRODUCT_MUSIC_FOLDER } from './runFolders';
import type { ExecFn, Toolchain } from './toolchain';
import type { MeasureAudioMs } from './voice';

/** Bed level under the narration (0..1), loud enough to feel and low enough never to fight the words. */
export const MUSIC_BED_GAIN = 0.12;
/** Length of the bed's fade-in and fade-out, in seconds. */
export const MUSIC_FADE_SECONDS = 1;
/** Where the bed sits in a run folder and in a composition; syncRunAssets copies `music/` across. */
export const RUN_MUSIC_BED_PATH = 'music/bed.mp3';

/** The run copy is looped or trimmed to this, a little over the longest cut render.ts accepts (25.5 s). */
const RUN_BED_SECONDS = 26;
/** Asked of a model that takes a length: more than any cut, so the run copy is a trim and not a loop. */
const GENERATED_BED_SECONDS = 30;
const MAX_TRACK_BYTES = 50 * 1024 * 1024;
const FFMPEG_TIMEOUT_MS = 120_000;
const RECORD_FILE = 'bed.json';

/** What the music bed needs from the API client: the model list and one music job. */
export type MusicBedClient = MusicJobClient & Pick<MediaApiClient, 'listMusicModels'>;

/** Kept beside a generated bed, so a later run reuses it unless the brand file's prompt changed. */
const BedRecordSchema = z.object({
  file: z.string().regex(/^bed\.[a-z0-9]{2,4}$/),
  prompt: z.string(),
  durationMs: z.number().nonnegative(),
  model: z.string(),
  createdAt: z.string(),
  fabFileId: z.string().optional(),
});
type BedRecord = z.infer<typeof BedRecordSchema>;

export interface PrepareMusicBedDeps {
  client: MusicBedClient;
  exec: ExecFn;
  toolchain: Pick<Toolchain, 'env'>;
  measureDurationMs: MeasureAudioMs;
  /** Runs right before a bed is generated (the only step that spends credits); a throw stops it. */
  beforeGenerate?: () => void;
  /** Poll timing seams for tests. */
  poll?: Pick<MusicPollOptions, 'sleep' | 'now'>;
}

export interface PrepareMusicBedInput {
  music: ProductBrandMusic;
  brand: Pick<ProductBrandFrontmatter, 'tone'>;
  /** The product's real root; a `file` track resolves against the brand file's folder inside it. */
  projectRoot: string;
  /** `<userData>/marketing/<productId>`: a generated bed is kept in its PRODUCT_MUSIC_FOLDER. */
  productFolder: string;
  runFolder: string;
  signal: AbortSignal;
  /** Stable per run, so a retried generation returns the same job instead of a second bill. */
  idempotencyKey: string;
}

export type MusicBedSource = 'file' | 'generated' | 'reused';

export interface MusicBed {
  /** The run copy, `<runFolder>/music/bed.mp3`. */
  path: string;
  source: MusicBedSource;
  /** The source track's own length, before the run copy was looped or trimmed. */
  sourceDurationMs: number;
  prompt?: string;
}

function isInside(root: string, candidate: string): boolean {
  return candidate.startsWith(root + sep);
}

/** The prompt a `generate` bed is made from: the brand file's own, else one built from its tone. */
export function musicBedPrompt(music: ProductBrandMusic, brand: Pick<ProductBrandFrontmatter, 'tone'>): string {
  if ('prompt' in music && music.prompt) return music.prompt;
  const tone = brand.tone.trim().replace(/\s+/g, ' ').slice(0, 200);
  return (
    'Instrumental background music bed for a short product video. Steady and unobtrusive, no vocals, no sudden ' +
    `changes, sits under a voiceover.${tone ? ` Mood: ${tone}.` : ''}`
  );
}

/**
 * The `<audio id="music">` element for a cut of `cutSeconds`: trimmed to the cut, at MUSIC_BED_GAIN, with a
 * MUSIC_FADE_SECONDS fade at each end on a Hyperframes volume lane (lane values are absolute, so no data-volume).
 */
export function musicBedElement(cutSeconds: number): string {
  const round = (value: number) => Math.round(value * 100) / 100;
  const cut = round(cutSeconds);
  const fade = round(Math.min(MUSIC_FADE_SECONDS, cut / 4));
  const points = [
    { t: 0, v: 0 },
    { t: fade, v: MUSIC_BED_GAIN },
    { t: round(cut - fade), v: MUSIC_BED_GAIN },
    { t: cut, v: 0 },
  ];
  const automation = JSON.stringify({ version: 1, lanes: [{ target: 'volume', points }] });
  return (
    `<audio id="music" data-start="0" data-duration="${cut}" data-track-index="3" src="${RUN_MUSIC_BED_PATH}" ` +
    `data-automation='${automation}'></audio>`
  );
}

/** A track the user owns, beside the brand file; refused if a link or `..` would take it out of that folder. */
async function ownedTrack(projectRoot: string, file: string): Promise<string> {
  const brandFolder = await realpath(join(projectRoot, dirname(PRODUCT_BRAND_FILE_PATH)));
  const path = await realpath(join(brandFolder, file)).catch(() => null);
  if (path === null) throw new Error(`The brand file's music track "${file}" was not found beside the brand file.`);
  if (!isInside(brandFolder, path)) {
    throw new Error(`Refused: the brand file's music track "${file}" is not inside the brand file's folder.`);
  }
  const stats = await stat(path);
  if (!stats.isFile()) throw new Error(`The brand file's music track "${file}" is not a file.`);
  if (stats.size > MAX_TRACK_BYTES) throw new Error(`The brand file's music track "${file}" is larger than 50 MB.`);
  return path;
}

async function readRecord(folder: string): Promise<BedRecord | undefined> {
  try {
    const parsed = BedRecordSchema.safeParse(JSON.parse(await readFile(join(folder, RECORD_FILE), 'utf8')));
    return parsed.success ? parsed.data : undefined;
  } catch {
    // No record (the first run) and an unreadable one mean the same: there is no bed to reuse.
    return undefined;
  }
}

function extensionFor(contentType: string): string {
  const type = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (type === 'audio/wav' || type === 'audio/x-wav' || type === 'audio/wave') return 'wav';
  if (type === 'audio/mp4' || type === 'audio/aac' || type === 'audio/x-m4a') return 'm4a';
  if (type === 'audio/ogg') return 'ogg';
  if (type === 'audio/flac') return 'flac';
  return 'mp3';
}

function requestedSeconds(model: PublicMusicModel): number | undefined {
  const { duration } = model;
  if (duration.control === 'fixed') return undefined;
  return Math.min(Math.max(GENERATED_BED_SECONDS, duration.min), duration.max);
}

async function generateBed(
  deps: PrepareMusicBedDeps,
  input: PrepareMusicBedInput,
  folder: string,
  prompt: string
): Promise<BedRecord> {
  deps.beforeGenerate?.();
  const model = pickMusicModel(await deps.client.listMusicModels());
  if (!model) throw new Error('No music models are available on this server, so no music bed can be generated.');
  const durationSeconds = requestedSeconds(model);
  planMusicRequest(model, { instrumental: true, ...(durationSeconds === undefined ? {} : { durationSeconds }) });
  const song = await runMusicJob(
    { model: model.id, prompt, instrumental: true, ...(durationSeconds === undefined ? {} : { durationSeconds }) },
    deps.client,
    { signal: input.signal, idempotencyKey: input.idempotencyKey, ...deps.poll }
  );
  if (song.bytes.byteLength > MAX_TRACK_BYTES) throw new Error('The generated music bed is larger than 50 MB.');

  const file = `bed.${extensionFor(song.contentType)}`;
  const path = join(folder, file);
  // Written under a temporary name first, so a crash never leaves a half-written bed that a later run reuses.
  const partial = `${path}.partial`;
  await writeFile(partial, song.bytes);
  await rename(partial, path);
  const record: BedRecord = {
    file,
    prompt,
    durationMs: await deps.measureDurationMs(path, input.signal),
    model: model.id,
    createdAt: new Date().toISOString(),
    ...(song.fabFileId ? { fabFileId: song.fabFileId } : {}),
  };
  await writeFile(join(folder, RECORD_FILE), JSON.stringify(record, null, 2));
  return record;
}

/** The product's generated bed: the kept one when its prompt still matches, else a new one (billed once). */
async function generatedTrack(
  deps: PrepareMusicBedDeps,
  input: PrepareMusicBedInput,
  prompt: string
): Promise<{ path: string; durationMs: number; source: MusicBedSource }> {
  const productFolder = await realpath(input.productFolder);
  const folder = join(productFolder, PRODUCT_MUSIC_FOLDER);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  if (!isInside(productFolder, await realpath(folder))) {
    throw new Error('Refused: the music folder escapes the product folder.');
  }
  const kept = await readRecord(folder);
  if (kept?.prompt === prompt) {
    const path = join(folder, kept.file);
    const exists = await stat(path).then(
      stats => stats.isFile(),
      () => false
    );
    if (exists) return { path, durationMs: kept.durationMs, source: 'reused' };
  }
  const record = await generateBed(deps, input, folder, prompt);
  if (kept && kept.file !== record.file) await rm(join(folder, kept.file), { force: true });
  return { path: join(folder, record.file), durationMs: record.durationMs, source: 'generated' };
}

/** Loops a short track and trims a long one to RUN_BED_SECONDS, as mp3, at `<runFolder>/music/bed.mp3`. */
async function writeRunCopy(deps: PrepareMusicBedDeps, source: string, runFolder: string, signal: AbortSignal) {
  const root = await realpath(runFolder);
  const folder = join(root, dirname(RUN_MUSIC_BED_PATH));
  await mkdir(folder, { recursive: true });
  if (!isInside(root, await realpath(folder))) throw new Error('Refused: the music folder escapes the run folder.');
  const target = join(root, RUN_MUSIC_BED_PATH);
  const args = ['-y', '-v', 'error', '-stream_loop', '-1', '-i', source, '-t', String(RUN_BED_SECONDS), '-vn'];
  const result = await deps.exec('ffmpeg', [...args, '-c:a', 'libmp3lame', '-b:a', '192k', target], {
    env: deps.toolchain.env(),
    timeoutMs: FFMPEG_TIMEOUT_MS,
    signal,
  });
  if (result.code !== 0) {
    await rm(target, { force: true });
    throw new Error(`Could not prepare the music bed with ffmpeg (exit ${result.code}): ${result.stderr.slice(-500)}`);
  }
  return target;
}

/**
 * Puts the brand's music bed at `<runFolder>/music/bed.mp3`, long enough for any cut. A `file` track is read from
 * beside the brand file; a `generate` bed is made through the music API on the first run that needs it, kept in
 * the product folder with its prompt and length, and reused by later runs, so it is paid for once.
 */
export async function prepareMusicBed(deps: PrepareMusicBedDeps, input: PrepareMusicBedInput): Promise<MusicBed> {
  if ('file' in input.music) {
    const track = await ownedTrack(input.projectRoot, input.music.file);
    const sourceDurationMs = await deps.measureDurationMs(track, input.signal);
    const path = await writeRunCopy(deps, track, input.runFolder, input.signal);
    return { path, source: 'file', sourceDurationMs };
  }
  const prompt = musicBedPrompt(input.music, input.brand);
  const track = await generatedTrack(deps, input, prompt);
  const path = await writeRunCopy(deps, track.path, input.runFolder, input.signal);
  return { path, source: track.source, sourceDurationMs: track.durationMs, prompt };
}
