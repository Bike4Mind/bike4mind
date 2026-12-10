import { describe, expect, it, vi } from 'vitest';
import type { ProductCheckContext, ProductFetch } from '../productProbes';
import { fetchPinned } from '../../utils/ssrfProtection';
import { pinnedProductFetch, PRODUCT_BODY_MAX_BYTES } from './productContract';
import { checkProductStatic } from './productStatic';

vi.mock('../../utils/ssrfProtection', async importOriginal => ({
  ...(await importOriginal<typeof import('../../utils/ssrfProtection')>()),
  assertUrlAllowed: vi.fn(async () => undefined),
  fetchPinned: vi.fn(async () => new Response(null)),
}));

const egress = { checkUrl: 'https://www.acme.example/', allowedHosts: ['www.acme.example'] };

function ctx(fetch: ProductFetch, token: string | null = null): ProductCheckContext {
  let now = 1_000;
  return { fetch, signal: new AbortController().signal, nowMs: () => (now += 5), token };
}

describe('checkProductStatic', () => {
  it('reads a 2xx as up, without reading the body or sending a token', async () => {
    const cancel = vi.fn(async () => undefined);
    const fetch = vi.fn<ProductFetch>(async () => {
      const response = new Response('<html></html>', { status: 200 });
      vi.spyOn(response.body!, 'cancel').mockImplementation(cancel);
      return response;
    });
    const result = await checkProductStatic({ egress }, ctx(fetch, 'detail-token'));
    expect(result).toMatchObject({ outcome: 'ok', statusCode: 200 });
    expect(cancel).toHaveBeenCalled();
    const init = fetch.mock.calls[0][1];
    expect(init).toMatchObject({ method: 'GET', redirect: 'manual' });
    expect(JSON.stringify(init.headers)).not.toMatch(/authorization|detail-token/i);
  });

  it('reads a large 2xx page as up: it asks for an uncapped, discarded body', async () => {
    const fetch = vi.fn<ProductFetch>(
      async () =>
        new Response('x'.repeat(PRODUCT_BODY_MAX_BYTES + 1), {
          status: 200,
          headers: { 'content-length': String(PRODUCT_BODY_MAX_BYTES + 1) },
        })
    );
    expect(await checkProductStatic({ egress }, ctx(fetch))).toMatchObject({ outcome: 'ok', statusCode: 200 });
    expect(fetch.mock.calls[0][2]).toEqual({ discardBody: true });

    await pinnedProductFetch('https://www.acme.example/', {}, { discardBody: true });
    expect(fetchPinned).toHaveBeenLastCalledWith('https://www.acme.example/', {}, { discardBody: true });
    await pinnedProductFetch('https://status.acme.example/status', {});
    expect(fetchPinned).toHaveBeenLastCalledWith(
      'https://status.acme.example/status',
      {},
      { maxBodyBytes: PRODUCT_BODY_MAX_BYTES }
    );
  });

  it('fails a redirect without following it, and any other non-2xx with its code', async () => {
    const redirect = await checkProductStatic(
      { egress },
      ctx(async () => new Response(null, { status: 302, headers: { location: 'http://10.0.0.1/' } }))
    );
    expect(redirect).toMatchObject({ outcome: 'fail', errorClass: 'http_3xx', statusCode: 302 });
    const down = await checkProductStatic(
      { egress },
      ctx(async () => new Response('x', { status: 503 }))
    );
    expect(down).toMatchObject({ outcome: 'fail', errorClass: 'http_503' });
  });

  it('reads a host outside the allow-list or a non-https URL as unknown, without fetching', async () => {
    const fetch = vi.fn<ProductFetch>();
    expect(
      await checkProductStatic({ egress: { ...egress, checkUrl: 'https://evil.example/' } }, ctx(fetch))
    ).toMatchObject({ outcome: 'skipped', unknown: true, errorClass: 'host_not_allowed' });
    expect(
      await checkProductStatic({ egress: { ...egress, checkUrl: 'http://www.acme.example/' } }, ctx(fetch))
    ).toMatchObject({ unknown: true, errorClass: 'host_not_allowed' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reads a blocked address as unknown and a network error as a failure', async () => {
    const blocked = await checkProductStatic(
      { egress },
      ctx(async () => {
        throw Object.assign(new Error('private address'), { name: 'SsrfError' });
      })
    );
    expect(blocked).toMatchObject({ unknown: true, errorClass: 'blocked_address' });
    const reset = await checkProductStatic(
      { egress },
      ctx(async () => {
        throw new TypeError('fetch failed');
      })
    );
    expect(reset).toMatchObject({ outcome: 'fail' });
    expect(reset.unknown).toBeUndefined();
  });
});
