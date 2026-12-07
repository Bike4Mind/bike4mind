import { describe, expect, it, vi } from 'vitest';
import { FILES_DEGRADED_LATENCY_MS, filesStorageProbe } from './filesStorage';
import { clock, makeContext } from './__fixtures__/context';

describe('storage.files', () => {
  it('is a public-tier major probe on files, every minute at 3/5', () => {
    expect(filesStorageProbe).toMatchObject({
      key: 'storage.files',
      componentKey: 'files',
      tier: 'public',
      intervalSec: 60,
      hysteresis: { fail: 3, recover: 5 },
      failImpact: 'major',
    });
  });

  it('is skipped without a bucket', async () => {
    expect(await filesStorageProbe.run(makeContext())).toEqual({ outcome: 'skipped', errorClass: 'not_configured' });
  });

  it('is ok on a listing, and passes the signal through', async () => {
    const list = vi.fn(async () => undefined);
    const signal = new AbortController().signal;
    const result = await filesStorageProbe.run(makeContext({ files: { list }, signal, nowMs: clock(0, 40) }));
    expect(result).toEqual({ outcome: 'ok', latencyMs: 40 });
    expect(list).toHaveBeenCalledWith(signal);
  });

  it('is degraded on a slow listing', async () => {
    const result = await filesStorageProbe.run(
      makeContext({ files: { list: async () => undefined }, nowMs: clock(0, FILES_DEGRADED_LATENCY_MS + 1) })
    );
    expect(result.outcome).toBe('degraded');
  });

  it('fails on a storage error with a fixed detail that carries none of the SDK message', async () => {
    const result = await filesStorageProbe.run(
      makeContext({ files: { list: async () => Promise.reject(new Error('sdk-internal-detail-7f3a')) } })
    );
    expect(result).toMatchObject({ outcome: 'fail', errorClass: 'storage_error' });
    expect(JSON.stringify(result)).not.toContain('sdk-internal-detail-7f3a');
  });

  it('fails as a timeout when aborted', async () => {
    const abort = Object.assign(new Error('x'), { name: 'AbortError' });
    const result = await filesStorageProbe.run(makeContext({ files: { list: async () => Promise.reject(abort) } }));
    expect(result).toMatchObject({ outcome: 'fail', errorClass: 'timeout' });
  });

  it.each([
    ['AccessDenied', { name: 'AccessDenied' }],
    ['a 403', { name: 'Forbidden', $metadata: { httpStatusCode: 403 } }],
  ])('is skipped, not failed, on %s', async (_name, shape) => {
    const denied = Object.assign(new Error('denied'), shape);
    const result = await filesStorageProbe.run(makeContext({ files: { list: async () => Promise.reject(denied) } }));
    expect(result).toEqual({ outcome: 'skipped', errorClass: 'not_authorized' });
  });
});
