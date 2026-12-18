import { describe, expect, it } from 'vitest';
import { STATUS_HARD_STALE_AFTER_SECONDS } from './types';
import {
  BADGE_CSP,
  BADGE_HARD_STALE_SECONDS,
  UNKNOWN_BADGE_PATH,
  badgeEdgeResponse,
  type BadgeEdgeEvent,
} from './badgeEdge';

const NOW = Date.parse('2026-07-01T12:00:00.000Z');
const BADGE = '/data/v1/ecosystem/badges/example-app.svg';
const eventOf = (
  uri: string,
  generatedAt?: string,
  statusCode = 200,
  extra: Record<string, string> = {}
): BadgeEdgeEvent => ({
  request: { uri },
  response: {
    statusCode,
    headers: Object.fromEntries(
      Object.entries({
        ...(generatedAt === undefined ? {} : { 'x-amz-meta-generated-at': generatedAt }),
        ...extra,
      }).map(([name, value]) => [name, { value }])
    ),
  },
});
const ago = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();

describe('badgeEdgeResponse', () => {
  it('keeps its inlined constants equal to the exported ones', () => {
    expect(BADGE_HARD_STALE_SECONDS).toBe(STATUS_HARD_STALE_AFTER_SECONDS);
    const source = badgeEdgeResponse.toString();
    expect(source).toContain(BADGE_CSP);
    expect(source).toContain(UNKNOWN_BADGE_PATH);
    expect(source).toContain(`: ${BADGE_HARD_STALE_SECONDS};`);
  });

  it('passes a fresh badge through with the inert-image headers, through the threshold', () => {
    for (const seconds of [0, 900]) {
      const response = badgeEdgeResponse(eventOf(BADGE, ago(seconds)), NOW);
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-security-policy']).toEqual({ value: BADGE_CSP });
      expect(response.headers['x-content-type-options']).toEqual({ value: 'nosniff' });
    }
  });

  it.each([
    ['one second past the threshold', ago(901)],
    ['a missing stamp', undefined],
    ['an unparseable stamp', 'yesterday'],
  ])('redirects to the unknown badge, uncached, on %s', (_label, generatedAt) => {
    const response = badgeEdgeResponse(eventOf(BADGE, generatedAt), NOW);
    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toEqual({ value: UNKNOWN_BADGE_PATH });
    expect(response.headers['cache-control']).toEqual({ value: 'no-store' });
    expect(response.headers['content-security-policy']).toEqual({ value: BADGE_CSP });
  });

  it('checks a 304 revalidation the same way, so an unchanged stale badge still turns unknown', () => {
    expect(badgeEdgeResponse(eventOf(BADGE, ago(901), 304), NOW).statusCode).toBe(302);
    expect(badgeEdgeResponse(eventOf(BADGE, undefined, 304), NOW).statusCode).toBe(302);
    expect(badgeEdgeResponse(eventOf(BADGE, ago(60), 304), NOW).statusCode).toBe(304);
  });

  it('strips validators from a badge so a browser refetches instead of revalidating', () => {
    const validators = { etag: '"abc"', 'last-modified': 'Wed, 01 Jul 2026 11:59:00 GMT' };
    const fresh = badgeEdgeResponse(eventOf(BADGE, ago(0), 200, validators), NOW);
    expect(fresh.headers).not.toHaveProperty('etag');
    expect(fresh.headers).not.toHaveProperty('last-modified');
  });

  it('honors the hard-stale threshold the badge carries, and falls back to the default on a bad one', () => {
    const limit = (value: string) => ({ 'x-amz-meta-hard-stale-after-seconds': value });
    expect(badgeEdgeResponse(eventOf(BADGE, ago(600), 200, limit('600')), NOW).statusCode).toBe(200);
    expect(badgeEdgeResponse(eventOf(BADGE, ago(601), 200, limit('600')), NOW).statusCode).toBe(302);
    expect(badgeEdgeResponse(eventOf(BADGE, ago(1200), 200, limit('1800')), NOW).statusCode).toBe(200);
    for (const bad of ['', '0', '-5', 'soon']) {
      expect(badgeEdgeResponse(eventOf(BADGE, ago(900), 200, limit(bad)), NOW).statusCode).toBe(200);
      expect(badgeEdgeResponse(eventOf(BADGE, ago(901), 200, limit(bad)), NOW).statusCode).toBe(302);
    }
  });

  it('serves the unknown badge itself without a stamp, and leaves errors alone', () => {
    expect(badgeEdgeResponse(eventOf(UNKNOWN_BADGE_PATH), NOW).statusCode).toBe(200);
    const missing = badgeEdgeResponse(eventOf(BADGE, undefined, 404), NOW);
    expect(missing.statusCode).toBe(404);
    expect(missing.headers['content-security-policy']).toEqual({ value: BADGE_CSP });
  });

  it('locks an unfurl stub down without treating it as a stale badge', () => {
    const out = badgeEdgeResponse(eventOf('/data/v1/ecosystem/unfurl/example-app.html'), NOW);
    expect(out.statusCode).toBe(200);
    expect(out.headers['content-security-policy']).toEqual({ value: BADGE_CSP });
    expect(out.headers['x-content-type-options']).toEqual({ value: 'nosniff' });
  });

  it('runs as standalone source with no free names', () => {
    const run = new Function('event', 'now', `return (${badgeEdgeResponse.toString()})(event, now);`);
    expect(run(eventOf(BADGE, ago(1000)), NOW).statusCode).toBe(302);
  });
});
