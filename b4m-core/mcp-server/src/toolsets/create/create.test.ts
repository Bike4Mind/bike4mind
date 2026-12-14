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

describe('create toolset', () => {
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
    expect(transport.call.mock.calls[0][1]).toMatchObject({
      body: { text: 'hi', languageCode: 'en', encoding: 'base64' },
    });
    expect(res.structuredContent).toMatchObject({
      result: { saved: true, file_id: FILE, url: 'https://app.example.com/f' },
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
    const res = await call(transport, 'generate_sound_effect', { text: 'rain' });
    expect(res.content).toContainEqual({ type: 'audio', data: 'AAAA', mimeType: 'audio/mpeg' });
    expect(res.structuredContent).toMatchObject({ result: { saved: false, save_skipped_reason: 'quota' } });
  });

  it('maps credit refusals', async () => {
    const transport = routed({ synthesizeSpeech: () => json(402, { errorCode: 'insufficient_credits' }) });
    expect(resultText(await call(transport, 'text_to_speech', { text: 'hi' }))).toMatch(/Not enough credits/);
  });
});
