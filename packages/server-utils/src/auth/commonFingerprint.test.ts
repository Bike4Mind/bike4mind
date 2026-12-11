import { beforeEach, describe, expect, it, vi } from 'vitest';

const countSignupsWithFingerprint = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/database/models/auth/deviceLinkAccounts', () => ({ countSignupsWithFingerprint }));

import { COMMON_FINGERPRINT_MIN_SIGNUPS, isCommonSignupFingerprint } from './commonFingerprint';

describe('isCommonSignupFingerprint', () => {
  const now = new Date('2026-10-31T00:00:00Z');

  beforeEach(() => countSignupsWithFingerprint.mockReset());

  it('is common from COMMON_FINGERPRINT_MIN_SIGNUPS signups over the 30-day baseline', async () => {
    countSignupsWithFingerprint.mockResolvedValue(COMMON_FINGERPRINT_MIN_SIGNUPS - 1);
    expect(await isCommonSignupFingerprint('t13d1516h2_a', now)).toBe(false);
    countSignupsWithFingerprint.mockResolvedValue(COMMON_FINGERPRINT_MIN_SIGNUPS);
    expect(await isCommonSignupFingerprint('t13d1516h2_a', now)).toBe(true);
    expect(countSignupsWithFingerprint).toHaveBeenCalledWith({
      ja4: 't13d1516h2_a',
      since: new Date('2026-10-01T00:00:00Z'),
    });
  });
});
