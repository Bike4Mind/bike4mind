import { describe, expect, it } from 'vitest';
import { connectClient, json, makeCtx, mockTransport, resultText } from '../../testUtils';
import type { OperationName } from '../../transport/operations';
import type { TransportResponse } from '../../transport/types';

const FILE = '64b7f0c2a1b2c3d4e5f60718';
const JOB = '74b7f0c2a1b2c3d4e5f60719';
const routed = (routes: Partial<Record<OperationName, () => TransportResponse>>) =>
  mockTransport(async op => routes[op]?.() ?? json(500, {}));
const call = async (transport: ReturnType<typeof mockTransport>, name: string, args: Record<string, unknown>) =>
  (await connectClient(makeCtx({ transport }))).callTool({ name, arguments: args });

const TOOLS = ['edit_image', 'generate_sound_effect', 'text_to_speech'];
const STILL_GENERATING =
  'The clip is still being generated and will be saved to your Files when it finishes. It is billed only if it ' +
  'succeeds. Retrying makes and bills a second clip.';
const DO_NOT_RETRY = 'Do not call this again for the same text: that generates and bills a second clip.';

describe('create toolset', () => {
  it('lists its tools only with ai:generate', async () => {
    const names = async (scopes: string[]) =>
      (await (await connectClient(makeCtx({ scopes }))).listTools()).tools.map(t => t.name);
    expect(await names(['ai:generate'])).toEqual(expect.arrayContaining(TOOLS));
    const without = await names(['ai:chat', 'files:write']);
    expect(without.filter(n => TOOLS.includes(n))).toEqual([]);
  });

  it('edit_image sends upper-case file ids lower-cased, as the route accepts only those', async () => {
    const transport = routed({
      createImageJob: () => json(202, { data: [{ id: JOB }] }),
      getImageJob: () => json(200, { id: JOB, state: 'running' }),
    });
    await call(transport, 'edit_image', {
      file_id: FILE.toUpperCase(),
      mask_file_id: JOB.toUpperCase(),
      prompt: 'make it blue',
      model: 'gpt-image-1',
      size: '1024x1024',
      wait_seconds: 0,
    });
    expect(transport.call).toHaveBeenCalledWith('createImageJob', {
      body: {
        model: 'gpt-image-1',
        mode: 'edit',
        prompt: 'make it blue',
        inputs: [
          { role: 'edit_source', file_id: FILE },
          { role: 'mask', file_id: JOB },
        ],
        size: '1024x1024',
      },
    });
  });
  it('edit_image starts an edit image job on the file and returns the image job', async () => {
    const transport = routed({
      createImageJob: () => json(202, { data: [{ id: JOB }] }),
      getImageJob: () => json(200, { id: JOB, state: 'running' }),
    });
    const res = await call(transport, 'edit_image', {
      file_id: FILE,
      prompt: 'make it blue',
      model: 'gpt-image-1',
      wait_seconds: 0,
    });
    expect(transport.call).toHaveBeenCalledWith('createImageJob', {
      body: {
        model: 'gpt-image-1',
        mode: 'edit',
        prompt: 'make it blue',
        inputs: [{ role: 'edit_source', file_id: FILE }],
      },
    });
    expect(res.structuredContent).toMatchObject({ status: 'pending', job: `image_job:${JOB}` });
  });

  it('text_to_speech asks for base64 and returns the saved copy, not the bytes', async () => {
    const transport = routed({
      synthesizeSpeech: () =>
        json(200, {
          delivery: 'inline',
          audio: 'AAAA',
          contentType: 'audio/mpeg',
          saved: true,
          fabFileId: FILE,
          fileUrl: 'https://app.example.com/f',
        }),
    });
    const res = await call(transport, 'text_to_speech', { text: 'hi', language_code: 'en' });
    expect(transport.call).toHaveBeenCalledWith('synthesizeSpeech', {
      body: { text: 'hi', languageCode: 'en', encoding: 'base64' },
      signal: undefined,
    });
    expect(res.structuredContent).toEqual({
      status: 'done',
      result: {
        saved: true,
        file_id: FILE,
        url: 'https://app.example.com/f',
        content_type: 'audio/mpeg',
        provider: null,
        save_skipped_reason: null,
      },
    });
    expect(JSON.stringify(res.content)).not.toContain('AAAA');
  });

  it('returns unsaved audio as an audio block rather than dropping it', async () => {
    const transport = routed({
      generateSoundEffect: () =>
        json(200, {
          delivery: 'inline',
          audio: 'AAAA',
          contentType: 'audio/mpeg',
          saved: false,
          saveSkippedReason: 'quota',
        }),
    });
    const res = await call(transport, 'generate_sound_effect', {
      text: 'rain',
      duration_seconds: 3,
      prompt_influence: 0.5,
    });
    expect(transport.call).toHaveBeenCalledWith('generateSoundEffect', {
      body: { text: 'rain', durationSeconds: 3, promptInfluence: 0.5, encoding: 'base64' },
      signal: undefined,
    });
    expect(res.content).toContainEqual({ type: 'audio', data: 'AAAA', mimeType: 'audio/mpeg' });
    expect(res.structuredContent).toEqual({
      status: 'done',
      result: {
        saved: false,
        file_id: null,
        url: null,
        content_type: 'audio/mpeg',
        provider: null,
        save_skipped_reason: 'quota',
      },
    });
  });

  it('a request that ends before the clip comes back says it may still land in Files and must not be retried', async () => {
    const abort = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
    const transport = mockTransport(async () => {
      throw abort;
    });
    const res = await call(transport, 'text_to_speech', { text: 'a long passage' });
    expect(res.isError).toBe(true);
    const text = resultText(res);
    expect(text).toContain('This operation was aborted');
    expect(text).toContain("appears in the user's Files");
    expect(text).toContain(DO_NOT_RETRY);
    expect(text).not.toMatch(/try again|retry|Try a shorter text/i);
  });

  it('a TypeError with no cause (Invalid URL) never left the process, so it is a plain failure', async () => {
    const transport = mockTransport(async () => {
      throw new TypeError('Invalid URL');
    });
    const res = await call(transport, 'text_to_speech', { text: 'hi' });
    expect(res.isError).toBe(true);
    expect(resultText(res)).toBe('Generating the speech failed (Invalid URL).');
  });

  it('a stdio connection drop mid-request (ECONNRESET) may still be billing, so it says not to retry', async () => {
    const transport = mockTransport(async () => {
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      });
    });
    const res = await call(transport, 'text_to_speech', { text: 'hi' });
    expect(res.isError).toBe(true);
    expect(resultText(res)).toBe(
      "The request ended before the speech came back (fetch failed). The speech may still finish; when it is saved, it appears in the user's Files (list_files). " +
        DO_NOT_RETRY
    );
  });

  it('a fetch failure whose cause carries no code is treated as cut off, so it says not to retry', async () => {
    const transport = mockTransport(async () => {
      throw new TypeError('fetch failed', { cause: new Error('other side closed') });
    });
    const res = await call(transport, 'text_to_speech', { text: 'hi' });
    expect(res.isError).toBe(true);
    expect(resultText(res)).toBe(
      "The request ended before the speech came back (fetch failed). The speech may still finish; when it is saved, it appears in the user's Files (list_files). " +
        DO_NOT_RETRY
    );
  });

  it('a TypeError whose cause is not an object is a plain failure', async () => {
    const transport = mockTransport(async () => {
      throw new TypeError('fetch failed', { cause: 'x' });
    });
    const res = await call(transport, 'text_to_speech', { text: 'hi' });
    expect(res.isError).toBe(true);
    expect(resultText(res)).toBe('Generating the speech failed (fetch failed).');
  });

  // Hosted: the route's AbortSignal.timeout budget rethrows its reason, a DOMException named TimeoutError.
  it('a hosted wait-budget timeout (TimeoutError) may still be billing, so it says not to retry', async () => {
    const transport = mockTransport(async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    });
    const res = await call(transport, 'text_to_speech', { text: 'hi' });
    expect(res.isError).toBe(true);
    expect(resultText(res)).toBe(
      "The request ended before the speech came back (The operation was aborted due to timeout). The speech may still finish; when it is saved, it appears in the user's Files (list_files). " +
        DO_NOT_RETRY
    );
  });

  it('a non-TypeError with a socket cause is a plain failure, not a fetch that may have sent', async () => {
    const transport = mockTransport(async () => {
      throw new Error('x', { cause: { code: 'ECONNRESET' } });
    });
    const res = await call(transport, 'text_to_speech', { text: 'hi' });
    expect(res.isError).toBe(true);
    expect(resultText(res)).toBe('Generating the speech failed (x).');
  });

  it.each(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'])(
    'a connect-phase failure (%s) never reached the route, so it is a plain failure',
    async code => {
      const transport = mockTransport(async () => {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });
      });
      const res = await call(transport, 'text_to_speech', { text: 'hi' });
      expect(res.isError).toBe(true);
      expect(resultText(res)).toBe('Generating the speech failed (fetch failed).');
    }
  );

  it("a 504 passes on the route's still-generating message and says not to call again", async () => {
    const transport = routed({ generateSoundEffect: () => json(504, { error: STILL_GENERATING, jobId: JOB }) });
    const res = await call(transport, 'generate_sound_effect', { text: 'rain' });
    expect(res.isError).toBe(true);
    const text = resultText(res);
    expect(text.startsWith(STILL_GENERATING)).toBe(true);
    expect(text).toContain(DO_NOT_RETRY);
    expect(text).not.toContain('Try a shorter text');
  });

  it('a 504 with a message (a clip Files never gets) includes it and says not to call again', async () => {
    const UNDELIVERABLE =
      'The clip was already being generated and may still be billed, but it cannot be saved to your Files. ' +
      'Retrying generates and bills another clip.';
    const transport = routed({
      synthesizeSpeech: () =>
        json(504, { error: 'Speech generation took too long', message: UNDELIVERABLE, jobId: JOB }),
    });
    const text = resultText(await call(transport, 'text_to_speech', { text: 'hi' }));
    expect(text).toBe(`Speech generation took too long. ${UNDELIVERABLE} ${DO_NOT_RETRY}`);
  });

  it('a 504 with no job id (cancelled before it ran) says it was not billed', async () => {
    const transport = routed({
      synthesizeSpeech: () => json(504, { error: 'Speech generation took too long', errorCode: 'request_timeout' }),
    });
    const text = resultText(await call(transport, 'text_to_speech', { text: 'hi' }));
    expect(text).toBe(
      'Speech generation took too long. It was cancelled before it ran and is not billed; a shorter text finishes sooner.'
    );
  });

  it("a gateway's 504 with no JSON body is treated as still running", async () => {
    const transport = mockTransport(async () => ({ status: 504, headers: {} }));
    const text = resultText(await call(transport, 'generate_sound_effect', { text: 'rain' }));
    expect(text).toContain('Generating the sound effect outlasted the request.');
    expect(text).toContain(DO_NOT_RETRY);
  });

  it('maps credit refusals', async () => {
    const transport = routed({ synthesizeSpeech: () => json(402, { errorCode: 'insufficient_credits' }) });
    expect(resultText(await call(transport, 'text_to_speech', { text: 'hi' }))).toMatch(/Not enough credits/);
  });
});
