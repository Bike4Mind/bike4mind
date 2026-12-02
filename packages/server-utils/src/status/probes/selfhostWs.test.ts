import { describe, expect, it, vi } from 'vitest';
import { selfhostWsProbe } from './selfhostWs';
import { clock, makeContext, textResponse } from './__fixtures__/context';

describe('realtime.ws', () => {
  it('is skipped without a gateway URL', async () => {
    expect((await selfhostWsProbe.run(makeContext({ wsGatewayHealthUrl: null }))).outcome).toBe('skipped');
  });

  it('is ok on a 2xx from the gateway health route', async () => {
    const fetchMock = vi.fn(async () => textResponse('ok'));
    const result = await selfhostWsProbe.run(makeContext({ fetch: fetchMock as never, nowMs: clock(0, 5) }));
    expect(fetchMock).toHaveBeenCalledWith('http://ws.example.test:3001/health', expect.anything());
    expect(result).toMatchObject({ outcome: 'ok', latencyMs: 5, statusCode: 200 });
  });

  it.each([
    ['503', async () => textResponse('', 503), 'http_503'],
    ['connection error', async () => Promise.reject(new Error('refused')), 'network'],
  ])('fails on %s', async (_name, impl, errorClass) => {
    expect(await selfhostWsProbe.run(makeContext({ fetch: vi.fn(impl) as never }))).toMatchObject({
      outcome: 'fail',
      errorClass,
    });
  });

  it('passes the signal and returns a fail on abort', async () => {
    const signal = new AbortController().signal;
    const fetchMock = vi.fn().mockRejectedValue(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    const result = await selfhostWsProbe.run(makeContext({ fetch: fetchMock as never, signal }));
    expect(result).toMatchObject({ outcome: 'fail', errorClass: 'timeout' });
    expect(fetchMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ signal }));
  });
});
