import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ users: vi.fn(), keys: vi.fn(), exists: vi.fn(), counts: vi.fn() }));
vi.mock('@bike4mind/database', () => ({
  User: { find: mocks.users, exists: mocks.exists, aggregate: mocks.counts },
  UserApiKey: { find: mocks.keys },
}));
import {
  clearCohortCache,
  getSignupTimeseries,
  getSignupVerdicts,
  TIMESERIES_KEY_SCAN_LIMIT,
  TIMESERIES_SCAN_LIMIT,
} from './signupTimeseries';

function query(rows: unknown[]) {
  const chain = {
    select: vi.fn(),
    hint: vi.fn(),
    sort: vi.fn(),
    limit: vi.fn(),
    maxTimeMS: vi.fn(),
    lean: vi.fn().mockResolvedValue(rows),
  };
  for (const method of [chain.select, chain.hint, chain.sort, chain.limit, chain.maxTimeMS])
    method.mockReturnValue(chain);
  return chain;
}

const now = new Date('2026-11-01T12:00:00Z');
const createdAt = new Date(now.getTime() - 60_000);

beforeEach(() => {
  vi.resetAllMocks();
  clearCohortCache();
  mocks.exists.mockReturnValue({ maxTimeMS: vi.fn().mockResolvedValue({ _id: 'user-1' }) });
  mocks.counts.mockReturnValue({
    hint: vi.fn().mockReturnValue({ option: vi.fn().mockResolvedValue([]) }),
  });
});

describe('getSignupVerdicts coverage flags', () => {
  it.each([
    { truncated: false, keysTruncated: false },
    { truncated: true, keysTruncated: false },
    { truncated: false, keysTruncated: true },
    { truncated: true, keysTruncated: true },
  ])('returns truncated=$truncated and keysTruncated=$keysTruncated', async ({ truncated, keysTruncated }) => {
    mocks.users.mockReturnValue(
      query(
        Array.from({ length: truncated ? TIMESERIES_SCAN_LIMIT + 1 : 1 }, () => ({
          _id: 'user-1',
          createdAt,
        }))
      )
    );
    mocks.keys.mockReturnValue(
      query(
        Array.from({ length: keysTruncated ? TIMESERIES_KEY_SCAN_LIMIT + 1 : 0 }, () => ({
          userId: 'other-user',
          createdAt,
        }))
      )
    );

    expect(await getSignupVerdicts({ range: '24h', userIds: ['user-1'] }, now)).toEqual({
      verdicts: { 'user-1': { suspected: false, tooNew: true, signals: [] } },
      truncated,
      keysTruncated,
    });
  });

  it('skips the cohort scan when no requested account is in range', async () => {
    mocks.exists.mockReturnValue({ maxTimeMS: vi.fn().mockResolvedValue(null) });

    expect(await getSignupVerdicts({ range: '24h', userIds: ['old-user'] }, now)).toEqual({
      verdicts: { 'old-user': null },
    });
    expect(mocks.users).not.toHaveBeenCalled();
    expect(mocks.keys).not.toHaveBeenCalled();
    expect(mocks.counts).not.toHaveBeenCalled();
  });
});

it('reports normalized username patterns in both the timeseries and account verdicts', async () => {
  const groupCreatedAt = new Date('2026-11-01T11:50:00Z');
  const group = ['M\u00e9lodie1', 'ME\u0301LODIE2', ' m\u00e9lodie3 ', 'm\u00e9lodie4', 'M\u00c9LODIE5'].map(
    (username, index) => ({ _id: `group-${index}`, username, createdAt: groupCreatedAt })
  );
  const historical = {
    _id: 'historical',
    createdAt: new Date('2026-10-31T10:30:00Z'),
    lastActiveAt: new Date('2026-10-31T14:00:00Z'),
  };
  const users = query([...group, historical]);
  mocks.users.mockReturnValue(users);
  mocks.keys.mockReturnValue(query([{ userId: 'group-0', createdAt }]));

  const chart = await getSignupTimeseries({ range: '7d' }, now);
  expect(users.select).toHaveBeenCalledWith(expect.stringMatching(/\busername\b/));
  expect(chart.buckets.find(bucket => bucket.start === '2026-11-01T11:00:00.000Z')).toMatchObject({
    bySignal: { patternedUsername: group.length },
    suspected: 1,
    likelyLegit: 0,
    tooNew: group.length - 1,
  });
  expect(chart.totals).toMatchObject({ bySignal: { patternedUsername: group.length }, suspected: 1 });

  const userIds = ['group-0', 'group-1', historical._id];
  const { verdicts } = await getSignupVerdicts({ range: '7d', userIds }, new Date(chart.until));
  expect(verdicts).toEqual({
    'group-0': { suspected: true, tooNew: false, signals: ['earlyApiKey', 'patternedUsername'] },
    'group-1': { suspected: false, tooNew: true, signals: ['patternedUsername'] },
    historical: { suspected: false, tooNew: false, signals: [] },
  });
});
