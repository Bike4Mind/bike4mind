import { mkdtemp, readFile, readdir, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ProductBrandFrontmatter } from '@bike4mind/common';
import { estimateWordTimings, ffmpegPeakDb, ffprobeDurationMs, MAX_TTS_CHARS, synthesizeVoice } from './voice';

const brand: Pick<ProductBrandFrontmatter, 'voice'> = {
  voice: { voiceId: 'voice_test_1', model: 'eleven_test', stability: 0.4, similarityBoost: 0.8 },
};
const signal = new AbortController().signal;
const WORDS = [
  { text: 'Hello', start_ms: 0, end_ms: 400 },
  { text: 'Acme', start_ms: 450, end_ms: 900 },
];
const okResponse = {
  contentType: 'audio/mpeg',
  format: 'mp3' as const,
  audio: Buffer.from('mp3-bytes').toString('base64'),
  fabFileId: 'fab_1',
  word_timings: WORDS,
};

async function runFolder() {
  return mkdtemp(join(tmpdir(), 'voice-test-'));
}

describe('synthesizeVoice', () => {
  it('uses the brand voice and saves mp3 plus words', async () => {
    const synthesizeSpeech = vi.fn().mockResolvedValue(okResponse);
    const folder = await runFolder();
    const result = await synthesizeVoice(
      { synthesizeSpeech },
      { text: 'Hello Acme', brand, runFolder: folder, name: 'main', signal }
    );

    expect(synthesizeSpeech).toHaveBeenCalledWith({
      text: 'Hello Acme',
      provider: 'elevenlabs',
      voice: 'voice_test_1',
      model: 'eleven_test',
      stability: 0.4,
      similarityBoost: 0.8,
      format: 'mp3',
    });
    expect(result).toMatchObject({ fabFileId: 'fab_1', words: WORDS, durationMs: 900, timing: 'provider' });
    expect((await readFile(result.path)).toString()).toBe('mp3-bytes');
    expect(JSON.parse(await readFile(join(folder, 'voice', 'main.words.json'), 'utf8'))).toEqual(WORDS);
  });

  it('fails loudly when TTS fell back to another provider', async () => {
    const synthesizeSpeech = vi
      .fn()
      .mockResolvedValue({ ...okResponse, provider: 'openai', fallbackFrom: 'elevenlabs' });
    const folder = await runFolder();
    await expect(
      synthesizeVoice({ synthesizeSpeech }, { text: 'Hi', brand, runFolder: folder, name: 'main', signal })
    ).rejects.toThrow(/brand voice was not used/);
    expect(await readdir(folder)).toEqual([]);
  });

  it('estimates word timings from the measured clip when the server returns none', async () => {
    const folder = await runFolder();
    for (const word_timings of [undefined, []]) {
      const synthesizeSpeech = vi.fn().mockResolvedValue({ ...okResponse, word_timings });
      const measureDurationMs = vi.fn().mockResolvedValue(2000);

      const result = await synthesizeVoice(
        { synthesizeSpeech },
        { text: 'Hello Acme', brand, runFolder: folder, name: 'main', signal, measureDurationMs }
      );

      expect(measureDurationMs).toHaveBeenCalledWith(join(await realpath(folder), 'voice', 'main.mp3'), signal);
      expect(result).toMatchObject({ timing: 'estimated', durationMs: 2000 });
      expect(result.words.map(word => word.text)).toEqual(['Hello', 'Acme']);
      expect(JSON.parse(await readFile(join(folder, 'voice', 'main.words.json'), 'utf8'))).toEqual(result.words);
    }
  });

  it('fails loudly without word timings when it cannot measure the clip', async () => {
    const folder = await runFolder();
    for (const word_timings of [undefined, []]) {
      const synthesizeSpeech = vi.fn().mockResolvedValue({ ...okResponse, word_timings });
      await expect(
        synthesizeVoice({ synthesizeSpeech }, { text: 'Hi', brand, runFolder: folder, name: 'main', signal })
      ).rejects.toThrow(/no word timings/);
    }
    expect(await readdir(folder)).toEqual([]);
  });

  it('fails and removes the clip when measuring it fails', async () => {
    const synthesizeSpeech = vi.fn().mockResolvedValue({ ...okResponse, word_timings: undefined });
    const folder = await runFolder();
    const measureDurationMs = vi.fn().mockRejectedValue(new Error('Could not read the narration length with ffprobe.'));

    await expect(
      synthesizeVoice(
        { synthesizeSpeech },
        { text: 'Hi', brand, runFolder: folder, name: 'main', signal, measureDurationMs }
      )
    ).rejects.toThrow(/ffprobe/);
    expect(await readdir(join(folder, 'voice'))).toEqual([]);
  });

  describe('unusable speech', () => {
    // 40 words: a fast narrator needs ~8.9 s, so anything under ~4.4 s cannot be the narration.
    const LONG_TEXT = Array.from({ length: 40 }, (_, index) => `word${index}`).join(' ');

    it('refuses a placeholder clip far too short for its text and removes it', async () => {
      const synthesizeSpeech = vi.fn().mockResolvedValue({ ...okResponse, word_timings: undefined });
      const folder = await runFolder();
      const measureDurationMs = vi.fn().mockResolvedValue(1008);

      await expect(
        synthesizeVoice(
          { synthesizeSpeech },
          { text: LONG_TEXT, brand, runFolder: folder, name: 'main', signal, measureDurationMs }
        )
      ).rejects.toThrow(
        'Refused: the narration audio is 1.0 s for 40 words (expected at least ~4.4 s); the speech service returned no usable speech.'
      );
      expect(await readdir(join(folder, 'voice'))).toEqual([]);
    });

    it('checks the measured clip even when the server sent word timings', async () => {
      const synthesizeSpeech = vi.fn().mockResolvedValue(okResponse);
      const folder = await runFolder();
      const measureDurationMs = vi.fn().mockResolvedValue(1000);

      await expect(
        synthesizeVoice(
          { synthesizeSpeech },
          { text: LONG_TEXT, brand, runFolder: folder, name: 'main', signal, measureDurationMs }
        )
      ).rejects.toThrow(/1\.0 s for 40 words/);
      expect(await readdir(join(folder, 'voice'))).toEqual([]);
    });

    it('falls back to the word timings for the length check without a measurer', async () => {
      const synthesizeSpeech = vi.fn().mockResolvedValue(okResponse);
      await expect(
        synthesizeVoice(
          { synthesizeSpeech },
          { text: LONG_TEXT, brand, runFolder: await runFolder(), name: 'main', signal }
        )
      ).rejects.toThrow(/0\.9 s for 40 words/);
    });

    it('refuses a silent clip and removes it', async () => {
      const synthesizeSpeech = vi.fn().mockResolvedValue({ ...okResponse, word_timings: undefined });
      const folder = await runFolder();
      const measurePeakDb = vi.fn().mockResolvedValue(-91);

      await expect(
        synthesizeVoice(
          { synthesizeSpeech },
          {
            text: 'Hello Acme',
            brand,
            runFolder: folder,
            name: 'main',
            signal,
            measureDurationMs: vi.fn().mockResolvedValue(2000),
            measurePeakDb,
          }
        )
      ).rejects.toThrow(/silent \(peak -91\.0 dB.*no usable speech/);
      expect(measurePeakDb).toHaveBeenCalledWith(join(await realpath(folder), 'voice', 'main.mp3'), signal);
      expect(await readdir(join(folder, 'voice'))).toEqual([]);
    });

    it('keeps an audible clip of plausible length', async () => {
      const synthesizeSpeech = vi.fn().mockResolvedValue({ ...okResponse, word_timings: undefined });
      const folder = await runFolder();

      const result = await synthesizeVoice(
        { synthesizeSpeech },
        {
          text: LONG_TEXT,
          brand,
          runFolder: folder,
          name: 'main',
          signal,
          measureDurationMs: vi.fn().mockResolvedValue(12_000),
          measurePeakDb: vi.fn().mockResolvedValue(-2.5),
        }
      );

      expect(result).toMatchObject({ timing: 'estimated', durationMs: 12_000 });
      expect((await readdir(join(folder, 'voice'))).sort()).toEqual(['main.mp3', 'main.words.json']);
    });
  });

  it('fails loudly without a saved file id', async () => {
    const synthesizeSpeech = vi.fn().mockResolvedValue({ ...okResponse, fabFileId: undefined });
    const folder = await runFolder();
    await expect(
      synthesizeVoice({ synthesizeSpeech }, { text: 'Hi', brand, runFolder: folder, name: 'main', signal })
    ).rejects.toThrow(/not saved to Files/);
    expect(await readdir(folder)).toEqual([]);
  });

  it('refuses text over 1500 characters without calling TTS', async () => {
    const synthesizeSpeech = vi.fn();
    await expect(
      synthesizeVoice(
        { synthesizeSpeech },
        { text: 'a'.repeat(MAX_TTS_CHARS + 1), brand, runFolder: await runFolder(), name: 'main', signal }
      )
    ).rejects.toThrow(/limit is 1500/);
    expect(synthesizeSpeech).not.toHaveBeenCalled();
  });

  it('refuses a name that could leave the voice folder', async () => {
    const synthesizeSpeech = vi.fn();
    await expect(
      synthesizeVoice(
        { synthesizeSpeech },
        { text: 'Hi', brand, runFolder: await runFolder(), name: '../evil', signal }
      )
    ).rejects.toThrow(/Refused/);
    expect(synthesizeSpeech).not.toHaveBeenCalled();
  });

  it('takes the duration from the largest end_ms, not the last word', async () => {
    const words = [
      { text: 'b', start_ms: 500, end_ms: 1200 },
      { text: 'a', start_ms: 0, end_ms: 400 },
    ];
    const synthesizeSpeech = vi.fn().mockResolvedValue({ ...okResponse, word_timings: words });
    const result = await synthesizeVoice(
      { synthesizeSpeech },
      { text: 'Hi', brand, runFolder: await runFolder(), name: 'main', signal }
    );
    expect(result.durationMs).toBe(1200);
  });

  it('refuses a voice folder that is a symlink out of the run folder', async () => {
    const folder = await runFolder();
    const outside = await mkdtemp(join(tmpdir(), 'voice-outside-'));
    await symlink(outside, join(folder, 'voice'));
    const synthesizeSpeech = vi.fn().mockResolvedValue(okResponse);
    await expect(
      synthesizeVoice({ synthesizeSpeech }, { text: 'Hi', brand, runFolder: folder, name: 'main', signal })
    ).rejects.toThrow(/escapes the run folder/);
    expect(await readdir(outside)).toEqual([]);
  });

  describe('url delivery', () => {
    const urlResponse = (url: string) => {
      const { audio: _audio, ...rest } = okResponse;
      return { ...rest, delivery: 'url' as const, url, bytes: 3 };
    };
    const synth = async (response: unknown, fetchImpl: typeof fetch, abort = signal) =>
      synthesizeVoice(
        { synthesizeSpeech: vi.fn().mockResolvedValue(response) },
        { text: 'Hi', brand, runFolder: await runFolder(), name: 'main', signal: abort },
        fetchImpl
      );

    it('downloads an https url', async () => {
      const fetchImpl = vi.fn().mockResolvedValue(new Response('abc'));
      const result = await synth(urlResponse('https://cdn.test/a.mp3'), fetchImpl);
      expect((await readFile(result.path)).toString()).toBe('abc');
      expect(fetchImpl.mock.calls[0]![1].signal).toBeInstanceOf(AbortSignal);
    });

    it('refuses a non-https url without fetching', async () => {
      const fetchImpl = vi.fn();
      for (const url of ['http://cdn.test/a.mp3', '/api/app-files/serve/a.mp3', 'file:///etc/passwd']) {
        await expect(synth(urlResponse(url), fetchImpl)).rejects.toThrow(/not https/);
      }
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('refuses an oversize content-length', async () => {
      const fetchImpl = vi
        .fn()
        .mockResolvedValue(new Response('x', { headers: { 'content-length': String(26 * 1024 * 1024) } }));
      await expect(synth(urlResponse('https://cdn.test/a.mp3'), fetchImpl)).rejects.toThrow(/larger than 25 MB/);
    });

    it('stops reading a body that exceeds the cap without a content-length', async () => {
      const chunk = new Uint8Array(1024 * 1024);
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          sent += 1;
          controller.enqueue(chunk);
        },
      });
      const fetchImpl = vi.fn().mockResolvedValue(new Response(body));
      await expect(synth(urlResponse('https://cdn.test/a.mp3'), fetchImpl)).rejects.toThrow(/larger than 25 MB/);
      expect(sent).toBeLessThan(40);
    });

    it('throws on an HTTP error', async () => {
      const fetchImpl = vi.fn().mockResolvedValue(new Response('no', { status: 503 }));
      await expect(synth(urlResponse('https://cdn.test/a.mp3'), fetchImpl)).rejects.toThrow(/HTTP 503/);
    });

    it('aborts the download with the caller signal', async () => {
      const controller = new AbortController();
      const fetchImpl = vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            if (init.signal?.aborted) reject(new Error('aborted'));
            init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          })
      );
      const pending = synth(
        urlResponse('https://cdn.test/a.mp3'),
        fetchImpl as unknown as typeof fetch,
        controller.signal
      );
      controller.abort();
      await expect(pending).rejects.toThrow(/aborted/);
    });
  });
});

describe('estimateWordTimings', () => {
  it('spreads words over the clip by length, with pauses after punctuation, inside the clip', () => {
    const words = estimateWordTimings('Search a notebook. Every match lights up, fast.', 4000);

    expect(words.map(word => word.text)).toEqual([
      'Search',
      'a',
      'notebook.',
      'Every',
      'match',
      'lights',
      'up,',
      'fast.',
    ]);
    expect(words[0]?.start_ms).toBe(0);
    expect(words.at(-1)?.end_ms).toBe(4000);
    for (const [index, word] of words.entries()) {
      expect(Number.isInteger(word.start_ms) && Number.isInteger(word.end_ms)).toBe(true);
      expect(word.end_ms).toBeGreaterThan(word.start_ms);
      expect(word.start_ms).toBeGreaterThanOrEqual(words[index - 1]?.end_ms ?? 0);
    }
    // The sentence break leaves a longer gap than a plain word break.
    const gapAfter = (index: number) => (words[index + 1]?.start_ms ?? 0) - (words[index]?.end_ms ?? 0);
    expect(gapAfter(2)).toBeGreaterThan(gapAfter(0));
  });

  it('returns nothing for text without words or a clip without length', () => {
    expect(estimateWordTimings('   ', 1000)).toEqual([]);
    expect(estimateWordTimings('Hi there', 0)).toEqual([]);
  });
});

describe('ffprobeDurationMs', () => {
  const toolchain = { env: () => ({ PATH: '/usr/bin' }) };

  it('reads the clip length in ms', async () => {
    const exec = vi.fn().mockResolvedValue({ stdout: '3.2504\n', stderr: '', code: 0 });

    await expect(ffprobeDurationMs(toolchain, exec)('/run/voice/main.mp3', signal)).resolves.toBe(3250);
    expect(exec).toHaveBeenCalledWith(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', '/run/voice/main.mp3'],
      expect.objectContaining({ env: { PATH: '/usr/bin' }, signal })
    );
  });

  it.each([
    { stdout: 'N/A', code: 0 },
    { stdout: '', code: 1 },
    { stdout: '0', code: 0 },
  ])('fails on unreadable output %o', async result => {
    const exec = vi.fn().mockResolvedValue({ stderr: '', ...result });

    await expect(ffprobeDurationMs(toolchain, exec)('/a.mp3', signal)).rejects.toThrow(/ffprobe/);
  });
});

describe('ffmpegPeakDb', () => {
  const toolchain = { env: () => ({ PATH: '/usr/bin' }) };
  const volumedetect = (maxVolume: string) =>
    `[Parsed_volumedetect_0 @ 0x1] mean_volume: -91.0 dB\n[Parsed_volumedetect_0 @ 0x1] max_volume: ${maxVolume} dB\n`;

  it('reads the peak from volumedetect on stderr', async () => {
    const exec = vi.fn().mockResolvedValue({ stdout: '', stderr: volumedetect('-91.0'), code: 0 });

    await expect(ffmpegPeakDb(toolchain, exec)('/run/voice/main.mp3', signal)).resolves.toBe(-91);
    expect(exec).toHaveBeenCalledWith(
      'ffmpeg',
      expect.arrayContaining(['-i', '/run/voice/main.mp3', '-af', 'volumedetect', '-f', 'null', '-']),
      expect.objectContaining({ env: { PATH: '/usr/bin' }, signal })
    );
  });

  it('reads a full-scale and an infinitely quiet peak', async () => {
    const peak = (maxVolume: string) =>
      ffmpegPeakDb(toolchain, vi.fn().mockResolvedValue({ stdout: '', stderr: volumedetect(maxVolume), code: 0 }))(
        '/a.mp3',
        signal
      );
    await expect(peak('0.0')).resolves.toBe(0);
    await expect(peak('-inf')).resolves.toBe(Number.NEGATIVE_INFINITY);
  });

  it.each([
    { stderr: 'no audio stream', code: 0 },
    { stderr: '', code: 1 },
  ])('fails on unreadable output %o', async result => {
    const exec = vi.fn().mockResolvedValue({ stdout: '', ...result });

    await expect(ffmpegPeakDb(toolchain, exec)('/a.mp3', signal)).rejects.toThrow(/ffmpeg/);
  });
});
