import { describe, expect, it, vi } from 'vitest';
import {
  DISCOVERY_DEGRADED_LATENCY_MS,
  createOauthDiscoveryProbe,
  hasDiscoveryDocument,
  oauthProbeKey,
} from './oauthDiscovery';
import { clock, jsonResponse, makeContext, textResponse } from './__fixtures__/context';

const probe = createOauthDiscoveryProbe('google');
const runWith = (impl: () => Promise<Response>, overrides = {}) =>
  probe.run(makeContext({ vendorFetch: vi.fn(impl) as never, ...overrides }));

describe('oauth discovery probe', () => {
  it('is a public-tier partial probe on the strategy row, every five minutes at 2/2', () => {
    expect(probe).toMatchObject({
      key: 'oauth.google',
      componentKey: 'sign-in-google',
      tier: 'public',
      intervalSec: 300,
      hysteresis: { fail: 2, recover: 2 },
      failImpact: 'partial',
    });
  });

  it('knows which strategies publish a discovery document', () => {
    expect(hasDiscoveryDocument('google')).toBe(true);
    expect(hasDiscoveryDocument('apple')).toBe(true);
    expect(hasDiscoveryDocument('github')).toBe(false);
    expect(hasDiscoveryDocument('toString')).toBe(false);
    expect(oauthProbeKey('apple')).toBe('oauth.apple');
  });

  it('ok: an answer below 500, whatever the status', async () => {
    for (const status of [200, 301, 404]) {
      const result = await runWith(async () => textResponse('', status), { nowMs: clock(0, 80) });
      expect(result).toMatchObject({ outcome: 'ok', statusCode: status, latencyMs: 80 });
    }
  });

  it('degraded: reachable but slow', async () => {
    const result = await runWith(async () => jsonResponse({}), { nowMs: clock(0, DISCOVERY_DEGRADED_LATENCY_MS + 1) });
    expect(result).toMatchObject({ outcome: 'degraded', statusCode: 200 });
  });

  it.each([
    ['a server error', async () => textResponse('', 503), 'http_503'],
    ['a network error', async () => Promise.reject(new Error('refused')), 'network'],
    ['an abort', async () => Promise.reject(Object.assign(new Error('x'), { name: 'AbortError' })), 'timeout'],
  ])('fail: %s', async (_name, impl, errorClass) => {
    expect(await runWith(impl)).toMatchObject({ outcome: 'fail', errorClass });
  });

  it('asks the address-checked fetch for the provider document, anonymously, with redirects off', async () => {
    const vendorFetch = vi.fn(async () => jsonResponse({}));
    const signal = new AbortController().signal;
    await probe.run(makeContext({ vendorFetch: vendorFetch as never, signal }));
    expect(vendorFetch).toHaveBeenCalledWith(
      'https://accounts.google.com/.well-known/openid-configuration',
      expect.objectContaining({ method: 'GET', redirect: 'manual', signal })
    );
    const init = (vendorFetch.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.headers).toEqual({ accept: 'application/json' });
  });

  it('never uses the plain fetch', async () => {
    const plain = vi.fn();
    await probe.run(makeContext({ fetch: plain as never, vendorFetch: vi.fn(async () => jsonResponse({})) as never }));
    expect(plain).not.toHaveBeenCalled();
  });

  it('is skipped for a strategy without a discovery document', async () => {
    expect(await createOauthDiscoveryProbe('github').run(makeContext())).toEqual({
      outcome: 'skipped',
      errorClass: 'no_discovery',
    });
  });
});
