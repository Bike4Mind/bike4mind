import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ rateLimit: vi.fn(() => 'middleware'), getClientIp: vi.fn(() => '1.2.3.4') }));

vi.mock('../middlewares/rateLimit', () => ({ rateLimit: h.rateLimit }));
vi.mock('../utils/ip', () => ({ getClientIp: h.getClientIp }));
vi.mock('../utils/config', () => ({ Config: { JWT_SECRET: 'unit-test-secret-unit-test-secret' } }));

import type { Request } from 'express';
import { signLakeDigestUnsubscribeToken } from './lakeDigestUnsubscribeToken';
import { lakeDigestLinkRateLimit, lakeDigestLinkRateLimitSubject } from './lakeDigestLinkRateLimit';

const req = (token: unknown) => ({ body: { token } }) as unknown as Request;

describe('lakeDigestLinkRateLimit', () => {
  it('is one named bucket of 30 per 15 minutes, identical on every call', () => {
    lakeDigestLinkRateLimit();
    lakeDigestLinkRateLimit();
    const [a, b] = h.rateLimit.mock.calls.map(c => (c as unknown[])[0] as Record<string, unknown>);
    expect(a).toMatchObject({
      limit: 30,
      windowMs: 15 * 60 * 1000,
      bucket: 'lake-digest-link',
      subject: lakeDigestLinkRateLimitSubject,
    });
    expect(b.bucket).toBe(a.bucket);
  });

  it('keys on IP plus the verified user', () => {
    const token = signLakeDigestUnsubscribeToken({ userId: 'u1', lakeId: 'A' });
    expect(lakeDigestLinkRateLimitSubject(req(token))).toBe('1.2.3.4:u1');
  });

  it('reads the token from the query when the body has none', () => {
    const token = signLakeDigestUnsubscribeToken({ userId: 'u1', lakeId: 'all' });
    expect(lakeDigestLinkRateLimitSubject({ body: '', query: { token } } as unknown as Request)).toBe('1.2.3.4:u1');
  });

  it('keys on IP alone when the token does not verify or is absent', () => {
    expect(lakeDigestLinkRateLimitSubject(req('bad.token'))).toBe('1.2.3.4');
    expect(lakeDigestLinkRateLimitSubject({ body: undefined } as unknown as Request)).toBe('1.2.3.4');
  });
});
