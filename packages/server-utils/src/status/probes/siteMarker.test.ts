import { describe, expect, it, vi } from 'vitest';
import { SITE_BODY_MAX_BYTES, SITE_DEGRADED_LATENCY_MS, createSiteMarkerProbe, siteProbeKey } from './siteMarker';
import { clock, makeContext, textResponse } from './__fixtures__/context';

const MARKER = 'b4m-site-ok';
const SITES = { website: { url: 'https://www.example.test/', marker: MARKER }, docs: null };
const probe = createSiteMarkerProbe('website');
const runWith = (impl: () => Promise<Response>, overrides = {}) =>
  probe.run(makeContext({ vendorFetch: vi.fn(impl) as never, sites: SITES, ...overrides }));

function streamed(chunks: string[], status = 200): { response: Response; reads: () => number } {
  let index = 0;
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) controller.close();
      else controller.enqueue(encoder.encode(chunks[index++]));
    },
  });
  return { response: new Response(body, { status }), reads: () => index };
}

describe('site marker probe', () => {
  it('is a public-tier major probe on the site row, every five minutes at 2/2', () => {
    expect(probe).toMatchObject({
      key: 'site.website',
      componentKey: 'website',
      tier: 'public',
      intervalSec: 300,
      hysteresis: { fail: 2, recover: 2 },
      failImpact: 'major',
    });
    expect(siteProbeKey('docs')).toBe('site.docs');
    expect(createSiteMarkerProbe('docs').componentKey).toBe('docs');
  });

  it('ok: a 2xx page carrying the marker', async () => {
    const result = await runWith(async () => textResponse(`<html><head><meta name="x" content="${MARKER}"></head>`), {
      nowMs: clock(0, 120),
    });
    expect(result).toEqual({ outcome: 'ok', latencyMs: 120, statusCode: 200 });
  });

  it('degraded: the marker is there but the page is slow', async () => {
    const result = await runWith(async () => textResponse(MARKER), { nowMs: clock(0, SITE_DEGRADED_LATENCY_MS + 1) });
    expect(result).toMatchObject({ outcome: 'degraded', statusCode: 200 });
  });

  it('fail: the page answers without the marker, and the body never reaches the result', async () => {
    const result = await runWith(async () => textResponse('<html>parked domain</html>'));
    expect(result).toMatchObject({ outcome: 'fail', statusCode: 200, errorClass: 'marker_missing' });
    expect(JSON.stringify(result)).not.toContain('parked');
  });

  it('finds a marker split across chunks', async () => {
    const { response } = streamed(['<html>b4m-si', 'te-ok</html>']);
    expect(await runWith(async () => response)).toMatchObject({ outcome: 'ok' });
  });

  it('stops reading once the marker is found', async () => {
    const { response, reads } = streamed([MARKER, 'a', 'b', 'c']);
    expect(await runWith(async () => response)).toMatchObject({ outcome: 'ok' });
    expect(reads()).toBeLessThan(4);
  });

  it('stops reading past the byte cap and fails', async () => {
    const filler = 'x'.repeat(64 * 1024);
    const chunks = Array.from({ length: SITE_BODY_MAX_BYTES / filler.length + 4 }, () => filler);
    chunks.push(MARKER);
    const { response, reads } = streamed(chunks);
    expect(await runWith(async () => response)).toMatchObject({ outcome: 'fail', errorClass: 'marker_missing' });
    expect(reads()).toBeLessThan(chunks.length);
  });

  it.each([
    ['a redirect', async () => textResponse('', 301), 'http_301'],
    ['a not found', async () => textResponse(MARKER, 404), 'http_404'],
    ['a server error', async () => textResponse(MARKER, 503), 'http_503'],
    ['a network error', async () => Promise.reject(new Error('refused')), 'network'],
    ['an abort', async () => Promise.reject(Object.assign(new Error('x'), { name: 'AbortError' })), 'timeout'],
  ])('fail: %s', async (_name, impl, errorClass) => {
    expect(await runWith(impl)).toMatchObject({ outcome: 'fail', errorClass });
  });

  it('asks the address-checked fetch for the configured page, with redirects off and the tick signal', async () => {
    const vendorFetch = vi.fn(async () => textResponse(MARKER));
    const plain = vi.fn();
    const signal = new AbortController().signal;
    await probe.run(makeContext({ fetch: plain as never, vendorFetch: vendorFetch as never, sites: SITES, signal }));
    expect(vendorFetch).toHaveBeenCalledWith(
      'https://www.example.test/',
      expect.objectContaining({ method: 'GET', redirect: 'manual', signal })
    );
    expect(plain).not.toHaveBeenCalled();
  });

  it('is skipped when the site is not configured', async () => {
    const vendorFetch = vi.fn();
    expect(
      await createSiteMarkerProbe('docs').run(makeContext({ vendorFetch: vendorFetch as never, sites: SITES }))
    ).toEqual({
      outcome: 'skipped',
      errorClass: 'not_configured',
    });
    expect(vendorFetch).not.toHaveBeenCalled();
  });
});
