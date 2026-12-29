// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

const { mockBaseApi, mockRateLimit, mockOptionalJwtAuth, mockRecord, mockIsConfigured } = vi.hoisted(() => ({
  mockBaseApi: vi.fn(),
  mockRateLimit: vi.fn((_opts: unknown) => () => undefined),
  mockOptionalJwtAuth: vi.fn(() => () => undefined),
  mockRecord: vi.fn(),
  mockIsConfigured: vi.fn(() => true),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: unknown) => {
    mockBaseApi(options);
    const api = {
      use: () => api,
      post: (fn: (req: unknown, res: unknown) => unknown) => fn,
    };
    return api;
  },
}));
vi.mock('@server/middlewares/optionalJwtAuth', () => ({ optionalJwtAuth: mockOptionalJwtAuth }));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({ rateLimit: mockRateLimit }));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: {}, isDevelopment: () => false }));
vi.mock('@bike4mind/server-utils/analytics/emitActiveEvent', () => ({ isAnalyticsConfigured: mockIsConfigured }));
vi.mock('@bike4mind/server-utils/analytics/featureUsed', () => ({ recordRequestFeatureUsed: mockRecord }));

import handler from '../desktop-download';
import { VISIT_COOKIE } from '@server/analytics/visitSession';

const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/124 Safari/537.36';
const VISIT_ID = '0123456789abcdef0123456789abcdef';
const OCCURRENCE_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const CONSENT = 'b4m_consent=granted';
const VALID = { platform: 'mac', occurrenceId: OCCURRENCE_ID };

type MockRes = { _getStatusCode: () => number; getHeader: (name: string) => unknown };

async function post({
  cookie = CONSENT,
  userAgent = BROWSER_UA,
  body = VALID,
  user,
}: { cookie?: string; userAgent?: string; body?: unknown; user?: { id: string } } = {}) {
  const { req, res } = createMocks({ method: 'POST' });
  req.headers = { cookie, 'user-agent': userAgent } as never;
  Object.assign(req, { body, user });
  await (handler as unknown as (r: unknown, s: unknown) => Promise<unknown>)(req, res);
  return { req, res: res as unknown as MockRes };
}

describe('POST /api/analytics/desktop-download', () => {
  beforeEach(() => {
    mockRecord.mockReset();
    mockIsConfigured.mockReturnValue(true);
  });

  it('is public, bounded, on its own bucket, and reads an optional session', () => {
    expect(mockBaseApi).toHaveBeenCalledWith({ auth: false, maxBodySize: 1024 });
    expect(mockRateLimit).toHaveBeenCalledWith({ limit: 30, windowMs: 60_000, bucket: 'analytics-desktop-download' });
    expect(mockOptionalJwtAuth).toHaveBeenCalled();
  });

  it.each(['mac', 'windows', 'linux'])('records a signed-out %s click with the visit id', async platform => {
    const { req, res } = await post({
      cookie: `${CONSENT}; ${VISIT_COOKIE}=${VISIT_ID}`,
      body: { platform, occurrenceId: OCCURRENCE_ID },
    });

    expect(res._getStatusCode()).toBe(204);
    expect(res.getHeader('Cache-Control')).toBe('no-store');
    expect(mockRecord).toHaveBeenCalledTimes(1);
    expect(mockRecord).toHaveBeenCalledWith(req, 'desktop_download', {
      platform,
      occurrenceId: OCCURRENCE_ID,
      sessionId: VISIT_ID,
    });
  });

  it('hands the signed-in user on to the recorder', async () => {
    await post({ user: { id: 'user-1' } });

    expect(mockRecord.mock.calls[0][0]).toMatchObject({ user: { id: 'user-1' } });
  });

  it.each([
    ['no decision', ''],
    ['a decline', 'b4m_consent=denied'],
  ])('records nothing with %s', async (_label, cookie) => {
    const { res } = await post({ cookie });

    expect(res._getStatusCode()).toBe(204);
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it.each([
    ['no body', null],
    ['a string', 'mac'],
    ['an unknown platform', { ...VALID, platform: 'ios' }],
    ['no platform', { occurrenceId: OCCURRENCE_ID }],
    ['no occurrence id', { platform: 'mac' }],
    ['an occurrence id that is not a UUID', { ...VALID, occurrenceId: 'abc' }],
    ['an extra field', { ...VALID, userId: 'someone' }],
  ])('records nothing for %s', async (_label, body) => {
    const { res } = await post({ body });

    expect(res._getStatusCode()).toBe(204);
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it('records nothing for a bot or when analytics is not configured', async () => {
    await post({ userAgent: 'Googlebot/2.1 (+http://www.google.com/bot.html)' });
    mockIsConfigured.mockReturnValue(false);
    const { res } = await post();

    expect(res._getStatusCode()).toBe(204);
    expect(mockRecord).not.toHaveBeenCalled();
  });
});
