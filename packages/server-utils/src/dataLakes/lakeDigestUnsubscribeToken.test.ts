import { describe, expect, it, vi } from 'vitest';

vi.mock('../utils/config', () => ({ Config: { JWT_SECRET: 'unit-test-secret-value-0123456789' } }));

import {
  LAKE_DIGEST_UNSUBSCRIBE_ALL,
  readLakeDigestUnsubscribeToken,
  signLakeDigestUnsubscribeToken,
} from './lakeDigestUnsubscribeToken';

describe('lake digest unsubscribe token', () => {
  it('reads back its user and lake, and is the same token every time', () => {
    const token = signLakeDigestUnsubscribeToken({ userId: 'u1', lakeId: 'l1' });
    expect(readLakeDigestUnsubscribeToken(token)).toEqual({ userId: 'u1', lakeId: 'l1' });
    expect(signLakeDigestUnsubscribeToken({ userId: 'u1', lakeId: 'l1' })).toBe(token);
  });

  it('keeps the lake and the all scopes apart', () => {
    const lake = signLakeDigestUnsubscribeToken({ userId: 'u1', lakeId: 'l1' });
    const all = signLakeDigestUnsubscribeToken({ userId: 'u1', lakeId: LAKE_DIGEST_UNSUBSCRIBE_ALL });
    expect(lake).not.toBe(all);
    expect(readLakeDigestUnsubscribeToken(all)?.lakeId).toBe('all');
  });

  it('refuses a tampered payload, a tampered MAC and malformed text', () => {
    const [, mac] = signLakeDigestUnsubscribeToken({ userId: 'u1', lakeId: 'l1' }).split('.');
    const forged = Buffer.from(JSON.stringify({ userId: 'u2', lakeId: 'l1', purpose: 'lake-digest-unsub' })).toString(
      'base64url'
    );
    expect(readLakeDigestUnsubscribeToken(`${forged}.${mac}`)).toBeNull();
    expect(readLakeDigestUnsubscribeToken(`${forged}.${mac.slice(1)}x`)).toBeNull();
    expect(readLakeDigestUnsubscribeToken('no-dot')).toBeNull();
    expect(readLakeDigestUnsubscribeToken('')).toBeNull();
  });

  it('refuses a token from another purpose signed with the same key family', async () => {
    const { createHmac, hkdfSync } = await import('crypto');
    const key = Buffer.from(
      hkdfSync('sha256', 'unit-test-secret-value-0123456789', '', 'b4m-lake-digest-unsub/v1', 32)
    );
    const body = Buffer.from(JSON.stringify({ userId: 'u1', lakeId: 'l1', purpose: 'other' })).toString('base64url');
    const mac = createHmac('sha256', key).update(body).digest('base64url');
    expect(readLakeDigestUnsubscribeToken(`${body}.${mac}`)).toBeNull();
  });
});
