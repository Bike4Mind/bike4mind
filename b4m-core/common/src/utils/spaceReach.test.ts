import { describe, expect, it } from 'vitest';
import { attachSpaceReach, spaceReachOf, spaceShareGrantsRead, spaceShareReadCondition } from './spaceReach';

describe('spaceReach', () => {
  it('rides on the user without being copied, serialized or spread', () => {
    const user = attachSpaceReach({ id: 'u1' }, { spaceIds: ['s1'], organizationIds: ['o1'] });
    expect(spaceReachOf(user)).toEqual({ spaceIds: ['s1'], organizationIds: ['o1'] });
    expect(spaceReachOf({ ...user })).toBeUndefined();
    expect(JSON.parse(JSON.stringify(user))).toEqual({ id: 'u1' });
  });

  it('builds a read condition contained to personal notebooks and the caller orgs', () => {
    const user = attachSpaceReach({ id: 'u1' }, { spaceIds: ['s1'], organizationIds: ['o1'] });
    expect(spaceShareReadCondition(user)).toEqual({
      spaces: { $elemMatch: { spaceId: { $in: ['s1'] }, permissions: 'read' } },
      organizationId: { $in: [null, 'o1'] },
    });
  });

  it('builds no condition without reach or with no Spaces', () => {
    expect(spaceShareReadCondition({ id: 'u1' })).toBeUndefined();
    expect(
      spaceShareReadCondition(attachSpaceReach({ id: 'u1' }, { spaceIds: [], organizationIds: [] }))
    ).toBeUndefined();
  });

  it('matches a loaded document the way the read condition does', () => {
    const user = attachSpaceReach({ id: 'u1' }, { spaceIds: ['s1'], organizationIds: ['o1'] });
    const row = { spaceId: 's1', permissions: ['read'] };
    expect(spaceShareGrantsRead({ spaces: [row] }, user)).toBe(true);
    expect(spaceShareGrantsRead({ spaces: [row], organizationId: 'o1' }, user)).toBe(true);
    expect(spaceShareGrantsRead({ spaces: [row], organizationId: 'o2' }, user)).toBe(false);
    expect(spaceShareGrantsRead({ spaces: [{ spaceId: 's2', permissions: ['read'] }] }, user)).toBe(false);
    expect(spaceShareGrantsRead({ spaces: [{ spaceId: 's1', permissions: ['update'] }] }, user)).toBe(false);
    expect(spaceShareGrantsRead({ spaces: [row] }, { id: 'u1' })).toBe(false);
    expect(spaceShareGrantsRead({}, user)).toBe(false);
  });
});
