import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ProductBrandFrontmatter } from '@bike4mind/common';
import { MAX_TTS_CHARS, synthesizeVoice } from './voice';

const brand: Pick<ProductBrandFrontmatter, 'voice'> = {
  voice: { voiceId: 'voice_test_1', model: 'eleven_test', stability: 0.4, similarityBoost: 0.8 },
};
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
      { text: 'Hello Acme', brand, runFolder: folder, name: 'main' }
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
      synthesizeVoice({ synthesizeSpeech }, { text: 'Hi', brand, runFolder: folder, name: 'main' })
    ).rejects.toThrow(/brand voice was not used/);
    expect(await readdir(folder)).toEqual([]);
  });

  it('fails loudly without word timings', async () => {
    const folder = await runFolder();
    for (const word_timings of [undefined, []]) {
      const synthesizeSpeech = vi.fn().mockResolvedValue({ ...okResponse, word_timings });
      await expect(
        synthesizeVoice({ synthesizeSpeech }, { text: 'Hi', brand, runFolder: folder, name: 'main' })
      ).rejects.toThrow(/no word timings/);
    }
    expect(await readdir(folder)).toEqual([]);
  });

  it('fails loudly without a saved file id', async () => {
    const synthesizeSpeech = vi.fn().mockResolvedValue({ ...okResponse, fabFileId: undefined });
    const folder = await runFolder();
    await expect(
      synthesizeVoice({ synthesizeSpeech }, { text: 'Hi', brand, runFolder: folder, name: 'main' })
    ).rejects.toThrow(/not saved to Files/);
    expect(await readdir(folder)).toEqual([]);
  });

  it('refuses text over 1500 characters without calling TTS', async () => {
    const synthesizeSpeech = vi.fn();
    await expect(
      synthesizeVoice(
        { synthesizeSpeech },
        { text: 'a'.repeat(MAX_TTS_CHARS + 1), brand, runFolder: await runFolder(), name: 'main' }
      )
    ).rejects.toThrow(/limit is 1500/);
    expect(synthesizeSpeech).not.toHaveBeenCalled();
  });

  it('refuses a name that could leave the voice folder', async () => {
    const synthesizeSpeech = vi.fn();
    await expect(
      synthesizeVoice({ synthesizeSpeech }, { text: 'Hi', brand, runFolder: await runFolder(), name: '../evil' })
    ).rejects.toThrow(/Refused/);
    expect(synthesizeSpeech).not.toHaveBeenCalled();
  });
});
