import { describe, it, expect, vi } from 'vitest';
import { resolveFollowedLakeIds } from './resolveFollowedLakeIds';

const adapters = (flag: unknown, ids: string[] | Error = ['lake-1']) => ({
  adminSettings: { getSettingsValue: vi.fn().mockResolvedValue(flag) },
  lakeFollows: {
    listLakeIdsForUser: ids instanceof Error ? vi.fn().mockRejectedValue(ids) : vi.fn().mockResolvedValue(ids),
  },
});

describe('resolveFollowedLakeIds', () => {
  it('returns the follow set when EnableLakeFollow is on', async () => {
    const db = adapters(true);
    expect(await resolveFollowedLakeIds(db, 'u1')).toEqual(['lake-1']);
    expect(db.adminSettings.getSettingsValue).toHaveBeenCalledWith('EnableLakeFollow');
    expect(db.lakeFollows.listLakeIdsForUser).toHaveBeenCalledWith('u1');
  });

  it('returns an empty set, not undefined, for a reader who follows nothing', async () => {
    expect(await resolveFollowedLakeIds(adapters(true, []), 'u1')).toEqual([]);
  });

  it.each([false, undefined, 'true'])('returns undefined without reading follows when the flag is %s', async flag => {
    const db = adapters(flag);
    expect(await resolveFollowedLakeIds(db, 'u1')).toBeUndefined();
    expect(db.lakeFollows.listLakeIdsForUser).not.toHaveBeenCalled();
  });

  it('returns undefined when no follow repo or settings repo is wired, or there is no user', async () => {
    const db = adapters(true);
    expect(await resolveFollowedLakeIds({ adminSettings: db.adminSettings }, 'u1')).toBeUndefined();
    expect(await resolveFollowedLakeIds({ lakeFollows: db.lakeFollows }, 'u1')).toBeUndefined();
    expect(await resolveFollowedLakeIds(db, undefined)).toBeUndefined();
    expect(db.adminSettings.getSettingsValue).not.toHaveBeenCalled();
  });

  it('degrades open with a warn when the follow read fails', async () => {
    const warn = vi.fn();
    expect(await resolveFollowedLakeIds(adapters(true, new Error('boom')), 'u1', { warn })).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
