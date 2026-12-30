import { describe, expect, it } from 'vitest';
import { attachSpaceReach, spaceReachOf, spaceShareReadCondition } from './spaceReach';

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
});
