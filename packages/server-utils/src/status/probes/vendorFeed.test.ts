import { describe, expect, it, vi } from 'vitest';
import { findVendor, type VendorCatalogEntry } from '../vendorCatalog';
import { slack, statuspage } from './parsers/__fixtures__/feeds';
import { VENDOR_FEED_MAX_BYTES, createVendorFeedProbe } from './vendorFeed';
import { jsonResponse, makeContext, textResponse } from './__fixtures__/context';

const entry = (key: string, kind: 'provider' | 'integration' = 'provider'): VendorCatalogEntry => {
  const found = findVendor(kind, key);
  if (!found) throw new Error(`missing catalog entry ${key}`);
  return found;
};

const probe = createVendorFeedProbe(entry('anthropic'), 'provider-anthropic');
const runWith = (impl: () => Promise<Response>, overrides = {}) =>
  probe.run(makeContext({ vendorFetch: vi.fn(impl) as never, ...overrides }));

describe('vendor feed probe', () => {
  it('is a public-tier 1/1 probe on the vendor row', () => {
    expect(probe).toMatchObject({
      key: 'vendor.anthropic',
      componentKey: 'provider-anthropic',
      tier: 'public',
      intervalSec: 300,
      hysteresis: { fail: 1, recover: 1 },
    });
  });

  it.each([
    ['none', statuspage.none, 'ok'],
    ['minor', statuspage.minor, 'degraded'],
    ['major', statuspage.major, 'fail'],
    ['critical', statuspage.critical, 'fail'],
  ])('indicator %s', async (indicator, body, outcome) => {
    const result = await runWith(async () => jsonResponse(body));
    expect(result).toMatchObject({ outcome, indicator, statusCode: 200 });
  });

  it('fetches the catalog feed with redirects off', async () => {
    const vendorFetch = vi.fn(async () => jsonResponse(statuspage.none));
    await probe.run(makeContext({ vendorFetch: vendorFetch as never }));
    expect(vendorFetch).toHaveBeenCalledWith(
      'https://status.claude.com/api/v2/summary.json',
      expect.objectContaining({ redirect: 'manual' })
    );
  });

  it('uses the slack parser for slack', async () => {
    const slackProbe = createVendorFeedProbe(entry('slack', 'integration'), 'integration-slack');
    const result = await slackProbe.run(
      makeContext({ vendorFetch: vi.fn(async () => jsonResponse(slack.outage)) as never })
    );
    expect(result.indicator).toBe('major');
  });

  it('a body that parses but has no usable indicator reads unknown at once', async () => {
    const result = await runWith(async () => jsonResponse(statuspage.missingIndicator));
    expect(result).toMatchObject({ outcome: 'fail', indicator: 'unknown', errorClass: 'missing_indicator' });
  });

  it.each([
    ['invalid JSON', async () => textResponse('<html>'), 'parse_error'],
    ['a redirect', async () => textResponse('', 302), 'http_302'],
    ['a server error', async () => textResponse('', 503), 'http_503'],
    ['a network error', async () => Promise.reject(new Error('refused')), 'network'],
    ['an abort', async () => Promise.reject(Object.assign(new Error('x'), { name: 'AbortError' })), 'timeout'],
    ['an oversized body', async () => textResponse(' '.repeat(VENDOR_FEED_MAX_BYTES + 1)), 'too_large'],
  ])('%s fails with no indicator', async (_name, impl, errorClass) => {
    const result = await runWith(impl);
    expect(result).toMatchObject({ outcome: 'fail', errorClass });
    expect(result.indicator).toBeUndefined();
  });

  it('rejects on content-length above the cap without reading the body', async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(1024));
      },
    });
    const response = new Response(body, { headers: { 'content-length': String(VENDOR_FEED_MAX_BYTES + 1) } });
    const result = await runWith(async () => response);
    expect(result.errorClass).toBe('too_large');
    expect(pulled).toBeLessThanOrEqual(1);
  });

  it('stops reading a streamed body at the cap', async () => {
    const chunk = new Uint8Array(512 * 1024);
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(chunk);
      },
    });
    const result = await runWith(async () => new Response(body));
    expect(result.errorClass).toBe('too_large');
    expect(pulled).toBeLessThan(10);
  });

  it('counts bytes, not characters', async () => {
    const wide = '\u00e9'.repeat(VENDOR_FEED_MAX_BYTES / 2 + 1);
    const result = await runWith(async () => textResponse(wide));
    expect(result.errorClass).toBe('too_large');
  });

  it('passes the abort signal to the fetch', async () => {
    const vendorFetch = vi.fn(async () => jsonResponse(statuspage.none));
    const signal = new AbortController().signal;
    await probe.run(makeContext({ vendorFetch: vendorFetch as never, signal }));
    expect(vendorFetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ signal }));
  });

  it('never stores a response body in the error detail', async () => {
    const result = await runWith(async () => textResponse('secret-body-text', 500));
    expect(JSON.stringify(result)).not.toContain('secret-body-text');
  });

  it('bounds a thrown error message', async () => {
    const result = await runWith(async () => Promise.reject(new Error('m'.repeat(900))));
    expect(result.errorDetail).toHaveLength(500);
  });

  it('is skipped when feeds are disabled and fetches nothing', async () => {
    const vendorFetch = vi.fn();
    const result = await probe.run(makeContext({ vendorFetch: vendorFetch as never, vendorFeedsEnabled: false }));
    expect(result.outcome).toBe('skipped');
    expect(vendorFetch).not.toHaveBeenCalled();
  });

  it('is skipped for an entry without a feed', async () => {
    const none = createVendorFeedProbe(entry('xai'), 'provider-xai');
    expect((await none.run(makeContext())).outcome).toBe('skipped');
  });
});
