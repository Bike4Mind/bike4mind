import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_KOKORO_VOICE } from '@shared/kokoroVoices';
import { buildTtsArgs, createKokoroVoiceoverGenerator, wavDurationSeconds } from './kokoroVoiceoverGenerator';

function wav(seconds: number, sampleRate = 24000): Buffer {
  const dataSize = seconds * sampleRate * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataSize, 40);
  return buffer;
}

const request = (overrides: Record<string, unknown> = {}) => ({
  productionId: 'p1',
  step: 'voiceover' as const,
  shotId: 'shot 1',
  line: 'Hello there.',
  durationSeconds: 4,
  aspectRatio: '16:9',
  workDir: '/tmp/work',
  signal: new AbortController().signal,
  ...overrides,
});

function fakes(audio: Buffer = wav(3)) {
  const run = vi.fn(async () => ({ stdout: '', stderr: '' }));
  const writeFile = vi.fn(async () => undefined);
  const mkdir = vi.fn(async () => undefined);
  const readFile = vi.fn(async () => audio);
  const find = vi.fn(async () => ({ command: 'hyperframes', args: [] }) as { command: string; args: string[] } | null);
  return { run, writeFile, mkdir, readFile, find };
}

describe('wavDurationSeconds', () => {
  it('measures a PCM wav', () => {
    expect(wavDurationSeconds(wav(2.5))).toBeCloseTo(2.5, 3);
  });

  it('returns null for something that is not a wav', () => {
    expect(wavDurationSeconds(Buffer.from('not audio at all'))).toBeNull();
  });
});

describe('buildTtsArgs', () => {
  it('builds the tts command with a text file and voice', () => {
    expect(buildTtsArgs({ textFile: 'a.txt', output: 'a.wav', voice: 'bf_emma' })).toEqual([
      'tts',
      '--text-file',
      'a.txt',
      '--output',
      'a.wav',
      '--voice',
      'bf_emma',
    ]);
  });

  it('adds speed only when given', () => {
    expect(buildTtsArgs({ textFile: 'a', output: 'b', voice: 'v', speed: 0.8 }).slice(-2)).toEqual(['--speed', '0.8']);
  });
});

describe('generate', () => {
  it('runs tts for the line and returns the measured length', async () => {
    const deps = fakes(wav(3));
    const result = await createKokoroVoiceoverGenerator(deps as never).generate(
      request({ options: { voice: 'am_adam' } })
    );
    expect(deps.writeFile).toHaveBeenCalledWith('/tmp/work/voiceover-shot_1.txt', 'Hello there.');
    expect(deps.run).toHaveBeenCalledTimes(1);
    const [args, opts] = deps.run.mock.calls[0] as unknown as [string[], { cwd: string }];
    expect(args).toContain('am_adam');
    expect(opts.cwd).toBe('/tmp/work');
    expect(result.path).toBe('/tmp/work/voiceover-shot_1.wav');
    expect(result.mimeType).toBe('audio/wav');
    expect(result.durationSeconds).toBeCloseTo(3, 3);
  });

  it('falls back to the default voice for an unsafe voice option', async () => {
    const deps = fakes();
    await createKokoroVoiceoverGenerator(deps as never).generate(request({ options: { voice: '--evil' } }));
    const [args] = deps.run.mock.calls[0] as unknown as [string[]];
    expect(args[args.indexOf('--voice') + 1]).toBe(DEFAULT_KOKORO_VOICE);
  });

  it('rejects an empty line without running the CLI', async () => {
    const deps = fakes();
    await expect(createKokoroVoiceoverGenerator(deps as never).generate(request({ line: '  ' }))).rejects.toThrow(
      /line/
    );
    expect(deps.run).not.toHaveBeenCalled();
  });

  it('rejects when the signal is already aborted', async () => {
    const deps = fakes();
    const controller = new AbortController();
    controller.abort();
    await expect(
      createKokoroVoiceoverGenerator(deps as never).generate(request({ signal: controller.signal }))
    ).rejects.toBeDefined();
    expect(deps.run).not.toHaveBeenCalled();
  });

  it('fails when the output is not readable audio', async () => {
    const deps = fakes(Buffer.from('junk'));
    await expect(createKokoroVoiceoverGenerator(deps as never).generate(request())).rejects.toThrow(/readable audio/);
  });
});

describe('probe', () => {
  it('is unavailable when the CLI is missing', async () => {
    const deps = fakes();
    deps.find.mockResolvedValue(null);
    const result = await createKokoroVoiceoverGenerator(deps as never).probe();
    expect(result.available).toBe(false);
    expect(result.reason).toMatch(/not installed/);
  });

  it('is unavailable when the Kokoro model is not downloaded', async () => {
    const deps = fakes();
    deps.run.mockResolvedValue({
      stdout: JSON.stringify({ models: [{ engine: 'kokoro', installed: false }] }),
      stderr: '',
    });
    const result = await createKokoroVoiceoverGenerator(deps as never).probe();
    expect(result.available).toBe(false);
    expect(result.reason).toMatch(/Kokoro/);
  });

  it('is available when the model is installed', async () => {
    const deps = fakes();
    deps.run.mockResolvedValue({
      stdout: JSON.stringify({ models: [{ engine: 'kokoro', installed: true }] }),
      stderr: '',
    });
    expect(await createKokoroVoiceoverGenerator(deps as never).probe()).toEqual({ available: true });
  });

  it('runs the model check once for repeated and concurrent probes', async () => {
    const deps = fakes();
    deps.run.mockResolvedValue({
      stdout: JSON.stringify({ models: [{ engine: 'kokoro', installed: true }] }),
      stderr: '',
    });
    const generator = createKokoroVoiceoverGenerator(deps as never);
    await Promise.all([generator.probe(), generator.probe()]);
    await generator.probe();
    expect(deps.run).toHaveBeenCalledTimes(1);
  });

  it('stays available when an older CLI cannot list models but starts', async () => {
    const deps = fakes();
    deps.run.mockImplementation((async (args: string[]) => {
      if (args[0] === 'models') throw new Error('unknown command');
      return { stdout: '1.0.0', stderr: '' };
    }) as never);
    expect((await createKokoroVoiceoverGenerator(deps as never).probe()).available).toBe(true);
  });

  it('is unavailable when the CLI cannot start', async () => {
    const deps = fakes();
    deps.run.mockRejectedValue(new Error('unsupported Node version'));
    const result = await createKokoroVoiceoverGenerator(deps as never).probe();
    expect(result.available).toBe(false);
    expect(result.reason).toMatch(/could not start.*unsupported Node/);
  });
});
