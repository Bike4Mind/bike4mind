import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import type { ProductBrandFrontmatter, TtsWordTiming } from '@bike4mind/common';
import type { MediaApiClient } from '../media/MediaApiClient';

/** Longest narration sent to TTS; a 25 s cut needs far less. Local because @bike4mind/common exports no such cap. */
export const MAX_TTS_CHARS = 1500;
const VOICE_NAME = /^[a-z0-9-]{1,40}$/;

export interface SynthesizeVoiceInput {
  text: string;
  brand: Pick<ProductBrandFrontmatter, 'voice'>;
  runFolder: string;
  name: string;
  signal: AbortSignal;
}

export interface SynthesizedVoice {
  path: string;
  fabFileId: string;
  words: TtsWordTiming[];
  durationMs: number;
}

const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 60_000;

/** Reads a response body, aborting as soon as more than `limit` bytes have arrived. */
async function readCapped(response: Response, limit: number): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) throw new Error('The narration audio is larger than 25 MB.');
  if (response.body === null) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new Error('The narration audio is larger than 25 MB.');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

async function audioBytes(
  response: Awaited<ReturnType<MediaApiClient['synthesizeSpeech']>>,
  fetchImpl: typeof fetch,
  signal: AbortSignal
) {
  if ('audio' in response) return Buffer.from(response.audio, 'base64');
  // A relative url would be the backend's own proxy, which this client cannot authenticate; only a CDN https url is accepted.
  if (!/^https:\/\//i.test(response.url)) throw new Error('Refused: the narration download url is not https.');
  const download = await fetchImpl(response.url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]),
  });
  if (!download.ok) throw new Error(`Could not download the narration audio (HTTP ${download.status}).`);
  return readCapped(download, MAX_AUDIO_BYTES);
}

/**
 * Narrates `text` in the brand voice and saves `<runFolder>/voice/<name>.mp3` plus `<name>.words.json`.
 * Throws before writing anything when the brand voice was not used, timings are missing or the file was not saved:
 * captions and the saved Production both depend on them.
 */
export async function synthesizeVoice(
  client: Pick<MediaApiClient, 'synthesizeSpeech'>,
  input: SynthesizeVoiceInput,
  fetchImpl: typeof fetch = fetch
): Promise<SynthesizedVoice> {
  if (!VOICE_NAME.test(input.name)) {
    throw new Error('Refused: a voice name is 1-40 lowercase letters, digits or dashes.');
  }
  if (input.text.length > MAX_TTS_CHARS) {
    throw new Error(`Refused: the narration is ${input.text.length} characters; the limit is ${MAX_TTS_CHARS}.`);
  }
  const { voice } = input.brand;
  const response = await client.synthesizeSpeech({
    text: input.text,
    provider: 'elevenlabs',
    voice: voice.voiceId,
    format: 'mp3',
    ...(voice.model === undefined ? {} : { model: voice.model }),
    ...(voice.stability === undefined ? {} : { stability: voice.stability }),
    ...(voice.similarityBoost === undefined ? {} : { similarityBoost: voice.similarityBoost }),
  });

  if (response.fallbackFrom !== undefined) {
    throw new Error(`The brand voice was not used: the speech provider fell back from ${response.fallbackFrom}.`);
  }
  const words = response.word_timings;
  if (words === undefined || words.length === 0) {
    throw new Error('The speech provider returned no word timings, so captions cannot be built.');
  }
  if (response.fabFileId === undefined) {
    throw new Error('The narration was not saved to Files, so it cannot be attached to the Production.');
  }

  const audio = await audioBytes(response, fetchImpl, input.signal);
  const root = await realpath(input.runFolder);
  const folder = join(root, 'voice');
  await mkdir(folder, { recursive: true });
  if (!(await realpath(folder)).startsWith(root + sep))
    throw new Error('Refused: voice folder escapes the run folder.');
  const path = join(folder, `${input.name}.mp3`);
  await writeFile(path, audio);
  await writeFile(join(folder, `${input.name}.words.json`), JSON.stringify(words));

  return { path, fabFileId: response.fabFileId, words, durationMs: Math.max(...words.map(word => word.end_ms)) };
}
