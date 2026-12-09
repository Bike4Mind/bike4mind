import { describe, expect, it, vi } from 'vitest';
import {
  STATUS_DOMAIN_MARKER_HEADER,
  checkStatusDomainResponse,
  createStatusDomainHandler,
  probeStatusDomain,
  productBadgeUrl,
  productStatusPageUrl,
} from './statusDomain';

const SITE = 'https://status.example.com';
const TARGET = { product: 'example-app', statusPage: SITE };
const PAGE = `${SITE}/products/example-app`;

function redirect(location: string | null, marker: string | null, status = 302) {
  const headers = new Headers();
  if (location !== null) headers.set('location', location);
  if (marker !== null) headers.set(STATUS_DOMAIN_MARKER_HEADER, marker);
  return new Response(null, { status, headers });
}

describe('status domain URLs', () => {
  it('builds the product page and badge on the status site', () => {
    expect(productStatusPageUrl(TARGET)).toBe(PAGE);
    expect(productStatusPageUrl({ ...TARGET, statusPage: `${SITE}/` })).toBe(PAGE);
    expect(productBadgeUrl(TARGET)).toBe(`${SITE}/data/v1/ecosystem/badges/example-app.svg`);
  });

  it.each([
    ['http://status.example.com', 'example-app'],
    [`${SITE}/status`, 'example-app'],
    [`${SITE}/?x=1`, 'example-app'],
    ['https://user:pw@status.example.com', 'example-app'],
    ['not a url', 'example-app'],
    [SITE, 'Example'],
    [SITE, 'ab'],
    [SITE, '../x'],
  ])('rejects status page %j with product %j', (statusPage, product) => {
    expect(() => productStatusPageUrl({ product, statusPage })).toThrow(TypeError);
    expect(() => createStatusDomainHandler({ product, statusPage })).toThrow(TypeError);
  });
});

describe('createStatusDomainHandler', () => {
  const handler = createStatusDomainHandler(TARGET);

  it.each(['GET', 'HEAD'])('redirects a %s on any path to the product page with the marker', method => {
    for (const path of ['/', '/incidents/abc', '/?x=1']) {
      const response = handler(new Request(`https://status.product.test${path}`, { method }));
      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe(PAGE);
      expect(response.headers.get(STATUS_DOMAIN_MARKER_HEADER)).toBe('example-app');
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('answers other methods with 405', () => {
    const response = handler(new Request('https://status.product.test/', { method: 'POST' }));
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, HEAD');
  });

  it('produces a response its own check reads as verified', () => {
    expect(checkStatusDomainResponse(handler(new Request('https://status.product.test/')), TARGET)).toEqual({
      verified: true,
    });
  });
});

describe('checkStatusDomainResponse', () => {
  it.each([
    ['a 200', new Response('hi', { status: 200 }), 'not_redirect'],
    ['a 404', new Response(null, { status: 404 }), 'not_redirect'],
    ['no Location', redirect(null, 'example-app'), 'wrong_target'],
    ['another target', redirect(`${SITE}/products/other-app`, 'example-app'), 'wrong_target'],
    ['another status site', redirect('https://status.other.com/products/example-app', 'example-app'), 'wrong_target'],
    ['a relative Location', redirect('/products/example-app', 'example-app'), 'wrong_target'],
    ['no marker', redirect(PAGE, null), 'missing_marker'],
    ['another product marker', redirect(PAGE, 'other-app'), 'wrong_product'],
  ])('fails %s', (_label, response, reason) => {
    expect(checkStatusDomainResponse(response, TARGET)).toMatchObject({ verified: false, reason });
  });

  it.each([301, 302, 307, 308])('accepts a %i with the right target and marker', status => {
    expect(checkStatusDomainResponse(redirect(PAGE, 'example-app', status), TARGET)).toEqual({ verified: true });
  });

  it('compares the target as a URL', () => {
    expect(
      checkStatusDomainResponse(redirect('https://STATUS.example.com/products/example-app', 'example-app'), TARGET)
    ).toEqual({ verified: true });
  });
});

describe('probeStatusDomain', () => {
  it('requests the host root without following redirects', async () => {
    const fetchMock = vi.fn(async () => createStatusDomainHandler(TARGET)(new Request('https://status.product.test/')));
    await expect(probeStatusDomain('status.product.test', TARGET, { fetch: fetchMock })).resolves.toEqual({
      verified: true,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://status.product.test/',
      expect.objectContaining({ method: 'GET', redirect: 'manual' })
    );
  });

  it('reports a fetch failure as unreachable', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('getaddrinfo ENOTFOUND');
    });
    await expect(probeStatusDomain('status.product.test', TARGET, { fetch: fetchMock })).resolves.toEqual({
      verified: false,
      reason: 'unreachable',
      detail: 'getaddrinfo ENOTFOUND',
    });
  });

  it('probes an internationalised host by its punycode form', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 404 }));
    await probeStatusDomain('status.b\u00fccher.test', TARGET, { fetch: fetchMock });
    expect(fetchMock).toHaveBeenCalledWith('https://status.xn--bcher-kva.test/', expect.anything());
  });

  it.each([
    'status.product.test/path',
    'user@status.product.test',
    'status.product.test?x=1',
    'status.product.test#x',
    '',
  ])('rejects host %j', async host => {
    await expect(probeStatusDomain(host, TARGET, { fetch: vi.fn() })).rejects.toThrow(TypeError);
  });
});
