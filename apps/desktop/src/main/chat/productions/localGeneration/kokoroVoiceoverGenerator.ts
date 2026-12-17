import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_KOKORO_VOICE } from '@shared/kokoroVoices';
import { findHyperframes, runHyperframes } from './hyperframesCli';
import type {
  LocalGenerationRequest,
  LocalGenerationResult,
  LocalGenerator,
  LocalGeneratorAvailability,
} from './LocalGenerator';

const TTS_TIMEOUT_MS = 5 * 60_000;
const PROBE_TIMEOUT_MS = 30_000;
const PROBE_CACHE_MS = 30_000;
const VOICE_PATTERN = /^[a-z]{2}_[a-z0-9]+$/;
const MIN_SPEED = 0.5;
const MAX_SPEED = 2;

type Run = typeof runHyperframes;

export interface KokoroDeps {
  find: typeof findHyperframes;
  run: Run;
  readFile: (path: string) => Promise<Buffer>;
  writeFile: (path: string, data: string) => Promise<void>;
  mkdir: (path: string) => Promise<void>;
}

const defaultDeps: KokoroDeps = {
  find: findHyperframes,
  run: runHyperframes,
  readFile: path => readFile(path),
  writeFile: (path, data) => writeFile(path, data, 'utf8'),
  mkdir: async path => {
    await mkdir(path, { recursive: true });
  },
};

/** Seconds of audio in a PCM WAV file, read from its `fmt ` and `data` chunks; null when it is not a WAV. */
export function wavDurationSeconds(buffer: Buffer): number | null {
  if (buffer.length < 12 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    return null;
  }
  let byteRate = 0;
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    if (id === 'fmt ' && offset + 20 <= buffer.length) byteRate = buffer.readUInt32LE(offset + 16);
    if (id === 'data') {
      if (byteRate <= 0) return null;
      const available = Math.max(0, buffer.length - (offset + 8));
      return Math.min(size, available) / byteRate;
    }
    offset += 8 + size + (size % 2);
  }
  return null;
}

export function buildTtsArgs(input: { textFile: string; output: string; voice: string; speed?: number }): string[] {
  const args = ['tts', '--text-file', input.textFile, '--output', input.output, '--voice', input.voice];
  if (input.speed !== undefined) args.push('--speed', String(input.speed));
  return args;
}

function pickVoice(options: Record<string, unknown> | undefined): string {
  const voice = options?.voice;
  return typeof voice === 'string' && VOICE_PATTERN.test(voice) ? voice : DEFAULT_KOKORO_VOICE;
}

function pickSpeed(options: Record<string, unknown> | undefined): number | undefined {
  const speed = options?.speed;
  if (typeof speed !== 'number' || !Number.isFinite(speed)) return undefined;
  return Math.min(MAX_SPEED, Math.max(MIN_SPEED, speed));
}

function safeName(value: string | undefined): string {
  return (value ?? 'line').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'line';
}

export function createKokoroVoiceoverGenerator(overrides: Partial<KokoroDeps> = {}): LocalGenerator {
  const deps: KokoroDeps = { ...defaultDeps, ...overrides };

  let cached: { at: number; result: Promise<LocalGeneratorAvailability> } | undefined;

  // The model check spawns the CLI; the registry probes on every dialog open, so keep the answer briefly.
  function probe(): Promise<LocalGeneratorAvailability> {
    if (!cached || Date.now() - cached.at > PROBE_CACHE_MS) cached = { at: Date.now(), result: checkAvailability() };
    return cached.result;
  }

  async function checkAvailability(): Promise<LocalGeneratorAvailability> {
    const cli = await deps.find();
    if (!cli) {
      return {
        available: false,
        reason: 'The HyperFrames CLI is not installed. Install it with `npm install -g hyperframes`.',
      };
    }
    try {
      const { stdout } = await deps.run(['models', 'list', '--json'], {
        cwd: process.cwd(),
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        timeoutMs: PROBE_TIMEOUT_MS,
      });
      const parsed: unknown = JSON.parse(stdout);
      const models = (parsed as { models?: { engine?: string; installed?: boolean }[] }).models;
      const kokoro = Array.isArray(models) ? models.find(model => model.engine === 'kokoro') : undefined;
      if (kokoro && kokoro.installed === false) {
        return {
          available: false,
          reason: 'The Kokoro voice model is not downloaded. Run `hyperframes tts "hello"` once to download it.',
        };
      }
    } catch {
      // An older CLI without `models list` still speaks, but one that cannot start (e.g. an unsupported Node) fails `--version` too.
      try {
        await deps.run(['--version'], {
          cwd: process.cwd(),
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
          timeoutMs: PROBE_TIMEOUT_MS,
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return { available: false, reason: `The HyperFrames CLI could not start: ${detail}` };
      }
    }
    return { available: true };
  }

  async function generate(request: LocalGenerationRequest): Promise<LocalGenerationResult> {
    request.signal.throwIfAborted();
    const line = request.line?.trim();
    if (!line) throw new Error('A voiceover needs a line to speak.');
    await deps.mkdir(request.workDir);
    const name = safeName(request.shotId ?? request.productionId);
    const textFile = join(request.workDir, `voiceover-${name}.txt`);
    const output = join(request.workDir, `voiceover-${name}.wav`);
    await deps.writeFile(textFile, line);
    const args = buildTtsArgs({
      textFile,
      output,
      voice: pickVoice(request.options),
      speed: pickSpeed(request.options),
    });
    await deps.run(args, { cwd: request.workDir, signal: request.signal, timeoutMs: TTS_TIMEOUT_MS });
    request.signal.throwIfAborted();
    const duration = wavDurationSeconds(await deps.readFile(output));
    if (duration === null || duration <= 0) throw new Error('Kokoro wrote no readable audio for this line.');
    return { path: output, mimeType: 'audio/wav', durationSeconds: duration };
  }

  return { id: 'kokoro-voiceover', step: 'voiceover', probe, generate };
}

export const kokoroVoiceoverGenerator = createKokoroVoiceoverGenerator();
