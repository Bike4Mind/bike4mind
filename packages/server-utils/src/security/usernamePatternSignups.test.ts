import { Logger } from '@bike4mind/observability';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const find = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/database/models/auth/signupUsernames', () => ({ findSignupUsernames: find }));
import { countUsernamePatternSignups } from './usernamePatternSignups';

const createdAt = new Date('2026-06-08T00:00:00Z');
const count = (username: string | null, at: Date | null = createdAt) =>
  countUsernamePatternSignups({ userId: 'user-1', username, createdAt: at });

describe('countUsernamePatternSignups', () => {
  beforeEach(() => {
    find.mockReset().mockResolvedValue([]);
    vi.spyOn(Logger, 'warn').mockImplementation(() => {});
  });

  it('counts only names with the same prefix and suffix length, over the week up to creation', async () => {
    find.mockResolvedValue(['drift775018', 'Drift_900200', 'drift12', 'drift1234567', 'driftwood']);
    expect(await count('drift719345')).toBe(2);
    expect(find).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        prefix: 'drift',
        excludeUserId: 'user-1',
        since: new Date('2026-06-01T00:00:00Z'),
        until: createdAt,
      })
    );
  });

  it.each(['marketa', 'drift1990', 'user-0a1b2c3d'])('is 0 without a query for %s', async username => {
    expect(await count(username)).toBe(0);
    expect(find).not.toHaveBeenCalled();
  });

  it('is unknown, never low, on a truncated or failed read or missing facts', async () => {
    find.mockResolvedValueOnce(null);
    expect(await count('drift719345')).toBeNull();
    find.mockRejectedValueOnce(new Error('timeout'));
    expect(await count('drift719345')).toBeNull();
    expect(await count(null)).toBeNull();
    expect(await count('drift719345', null)).toBeNull();
  });
});
