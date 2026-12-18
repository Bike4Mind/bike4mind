import { describe, expect, it, vi } from 'vitest';
import { appHealthProbe } from './appHealth';
import { clock, jsonResponse, makeContext, textResponse } from './__fixtures__/context';

describe('app.health', () => {
  it('is skipped without a URL', async () => {
    expect((await appHealthProbe.run(makeContext({ appHealthUrl: null }))).outcome).toBe('skipped');
  });

  it.each([
    ['fast ok', [0, 120], 'ok'],
    ['exactly 3 s is ok', [0, 3000], 'ok'],
    ['slower than 3 s is degraded', [0, 3001], 'degraded'],
  ])('%s', async (_name, times, outcome) => {
    const fetchMock = vi.fn(async () => jsonResponse({ status: 'ok' }));
    const result = await appHealthProbe.run(makeContext({ fetch: fetchMock as never, nowMs: clock(...times) }));
    expect(result.outcome).toBe(outcome);
    expect(result.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries once after 2 s and reports the second attempt', async () => {
    const sleep = vi.fn(async () => undefined);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(textResponse('x', 503))
      .mockResolvedValueOnce(jsonResponse({ status: 'ok' }));
    const result = await appHealthProbe.run(makeContext({ fetch: fetchMock as never, sleep }));
    expect(result.outcome).toBe('ok');
    expect(sleep).toHaveBeenCalledWith(2000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['non-200', () => textResponse('down', 502), 'http_502'],
    ['200 with the wrong body', () => jsonResponse({ status: 'booting' }), 'bad_body'],
    ['200 that is not JSON', () => textResponse('<html>'), 'bad_body'],
  ])('fails twice on %s', async (_name, make, errorClass) => {
    const fetchMock = vi.fn(async () => make());
    const result = await appHealthProbe.run(makeContext({ fetch: fetchMock as never }));
    expect(result).toMatchObject({ outcome: 'fail', errorClass });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('classifies thrown errors without leaking more than 500 characters', async () => {
    const timeout = Object.assign(new Error('x'.repeat(900)), { name: 'AbortError' });
    const fetchMock = vi.fn().mockRejectedValue(timeout);
    const result = await appHealthProbe.run(makeContext({ fetch: fetchMock as never }));
    expect(result.errorClass).toBe('timeout');
    expect(result.errorDetail).toHaveLength(500);
    const network = vi.fn().mockRejectedValue(new Error('connect refused'));
    expect((await appHealthProbe.run(makeContext({ fetch: network as never }))).errorClass).toBe('network');
  });

  it('has the specced shape', () => {
    expect(appHealthProbe).toMatchObject({
      componentKey: 'web-app',
      tier: 'public',
      intervalSec: 60,
      failImpact: 'major',
      hysteresis: { fail: 3, recover: 5 },
    });
  });

  it('passes the signal and does not retry once aborted', async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn(async () => {
      controller.abort();
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    });
    const result = await appHealthProbe.run(makeContext({ fetch: fetchMock as never, signal: controller.signal }));
    expect(result).toMatchObject({ outcome: 'fail', errorClass: 'timeout' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ signal: controller.signal }));
  });
});
