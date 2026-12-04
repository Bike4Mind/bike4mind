import { mkdtemp, readFile, readdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ProductBrandFrontmatter } from '@bike4mind/common';
import { MAX_TTS_CHARS, synthesizeVoice } from './voice';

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
    expect(result).toMatchObject({ fabFileId: 'fab_1', words: WORDS, durationMs: 900 });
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

  it('fails loudly without word timings', async () => {
    const folder = await runFolder();
    for (const word_timings of [undefined, []]) {
      const synthesizeSpeech = vi.fn().mockResolvedValue({ ...okResponse, word_timings });
      await expect(
        synthesizeVoice({ synthesizeSpeech }, { text: 'Hi', brand, runFolder: folder, name: 'main', signal })
      ).rejects.toThrow(/no word timings/);
    }
    expect(await readdir(folder)).toEqual([]);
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
