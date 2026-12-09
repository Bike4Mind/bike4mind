import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { json, makeCtx, mockTransport } from '../../testUtils';
import { generateImage } from './generateImage';

const ID = '65a0000000000000000000aa';
const ready = {
  id: ID,
  state: 'succeeded',
  output: {
    availability: 'ready',
    url: 'https://cdn/x.png',
    expires_at: 'T',
    content_type: 'image/png',
    file_id: 'f1',
  },
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const run = (
  args: Record<string, unknown>,
  transport: ReturnType<typeof mockTransport>,
  kind: 'http' | 'stdio' = 'http'
) =>
  generateImage.handler(
    { prompt: 'a lighthouse', model: 'gpt-image-1', wait_seconds: 20, ...args },
    makeCtx({ transport, kind })
  );

describe('generate_image', () => {
  it('starts a generate job and returns the image with a resource link once it is ready', async () => {
    const transport = mockTransport(async op =>
      op === 'createImageJob' ? json(202, { group_id: 'g', data: [{ id: ID, state: 'pending' }] }) : json(200, ready)
    );
    const res = await run({ size: '1024x1024' }, transport);
    expect(transport.call).toHaveBeenCalledWith('createImageJob', {
      body: { model: 'gpt-image-1', mode: 'generate', prompt: 'a lighthouse', size: '1024x1024' },
    });
    expect(res.structuredContent).toMatchObject({
      status: 'done',
      result: { image_job_id: ID, url: 'https://cdn/x.png' },
    });
    expect(res.content).toContainEqual({
      type: 'resource_link',
      uri: 'https://cdn/x.png',
      name: 'generated image',
      mimeType: 'image/png',
    });
    // Never the image bytes inline: only the text summary and the link.
    expect(res.content.map(c => c.type)).toEqual(['text', 'resource_link']);
  });

  it('returns a job when the image is not ready within the wait', async () => {
    const transport = mockTransport(async op =>
      op === 'createImageJob' ? json(202, { data: [{ id: ID }] }) : json(200, { id: ID, state: 'running' })
    );
    const p = run({ wait_seconds: 5 }, transport);
    await vi.advanceTimersByTimeAsync(10_000);
    const res = await p;
    expect(res.structuredContent).toMatchObject({
      status: 'pending',
      job: `image_job:${ID}`,
      result: { image_job_id: ID },
    });
  });

  it('does not poll with wait_seconds 0', async () => {
    const transport = mockTransport(async () => json(202, { data: [{ id: ID }] }));
    const res = await run({ wait_seconds: 0 }, transport);
    expect(res.structuredContent).toMatchObject({ status: 'pending', job: `image_job:${ID}` });
    expect(transport.call).toHaveBeenCalledTimes(1);
  });

  it('reports a blocked image as an error', async () => {
    const transport = mockTransport(async op =>
      op === 'createImageJob'
        ? json(202, { data: [{ id: ID }] })
        : json(200, { id: ID, state: 'blocked', error: { code: 'content_blocked', message: 'Blocked.' } })
    );
    const res = await run({}, transport);
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toBe('Blocked. (content_blocked)');
  });

  it.each(['insufficient_credits', 'run_budget_exhausted'])('points a %s refusal at billing', async errorCode => {
    const transport = mockTransport(async () => json(422, { error: 'No credits.', errorCode }));
    const res = await run({}, transport);
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toMatch(/Not enough credits.*https:\/\/app\.example\.com/);
  });

  it('passes another 422 through with its code', async () => {
    const transport = mockTransport(async () =>
      json(422, { error: 'Size not supported.', errorCode: 'unsupported_size' })
    );
    const res = await run({}, transport);
    expect((res.content[0] as { text: string }).text).toBe(
      'Could not generate the image: Size not supported. (unsupported_size).'
    );
  });

  it('caps the inline wait on hosted at 25 s less the margin, whatever wait_seconds asks for', async () => {
    const polledAt: number[] = [];
    const start = Date.now();
    const transport = mockTransport(async op => {
      if (op === 'createImageJob') return json(202, { data: [{ id: ID }] });
      polledAt.push(Date.now() - start);
      return json(200, { id: ID, state: 'running' });
    });
    let res: Awaited<ReturnType<typeof run>> | undefined;
    void run({ wait_seconds: 600 }, transport).then(r => (res = r));
    await vi.advanceTimersByTimeAsync(22_500);
    expect(res).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(res).toBeDefined();
    expect(res?.structuredContent).toMatchObject({ status: 'pending', job: `image_job:${ID}` });
    expect(Math.max(...polledAt)).toBeLessThanOrEqual(23_000);
    const calls = transport.call.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(transport.call).toHaveBeenCalledTimes(calls);
  });
});
