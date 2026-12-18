import { describe, it, expect } from 'vitest';
import type { LakeAccessReason } from '@bike4mind/common';
import { groupLakesByAccess, lakeAccessReasonTooltip } from './lakeAccessGroups';

const lake = (id: string, accessReason?: LakeAccessReason) => ({ id, accessReason });

describe('groupLakesByAccess', () => {
  it('orders groups mine, shared, following, public and keeps list order inside each', () => {
    const groups = groupLakesByAccess([
      lake('p', 'public'),
      lake('f', 'followed'),
      lake('t', 'tag'),
      lake('o', 'owner'),
      lake('s', 'shared'),
      lake('m', 'manager'),
      lake('g', 'organization'),
    ]);
    expect(groups?.map(g => [g.key, g.label, g.lakes.map(l => l.id)])).toEqual([
      ['mine', 'My lakes', ['o', 'm']],
      ['shared', 'Shared with me', ['t', 's', 'g']],
      ['following', 'Following', ['f']],
      ['public', 'Public', ['p']],
    ]);
  });

  it('returns null when no row has a reason, or every row lands in one group', () => {
    expect(groupLakesByAccess([lake('a'), lake('b')])).toBeNull();
    expect(groupLakesByAccess([lake('a', 'owner'), lake('b', 'manager')])).toBeNull();
    expect(groupLakesByAccess([])).toBeNull();
  });

  it("counts a reasonless row in a reasoned list as the caller's own", () => {
    expect(groupLakesByAccess([lake('a'), lake('b', 'followed')])?.[0]).toMatchObject({
      key: 'mine',
      lakes: [{ id: 'a' }],
    });
  });
});

describe('lakeAccessReasonTooltip', () => {
  it('explains only the shared reasons', () => {
    expect(lakeAccessReasonTooltip('organization')).toBe('Shared through your organization');
    expect(lakeAccessReasonTooltip('shared')).toBe('Shared with you');
    expect(lakeAccessReasonTooltip('tag')).toBe('You hold its access tag');
    expect(lakeAccessReasonTooltip('owner')).toBeUndefined();
    expect(lakeAccessReasonTooltip('followed')).toBeUndefined();
    expect(lakeAccessReasonTooltip(undefined)).toBeUndefined();
  });

  it('names the Space for a shared lake, and only for the shared reason', () => {
    const space = { name: 'Research' };
    expect(lakeAccessReasonTooltip('shared', space)).toBe('Shared via Research');
    expect(lakeAccessReasonTooltip('organization', space)).toBe('Shared through your organization');
    expect(lakeAccessReasonTooltip('owner', space)).toBeUndefined();
    expect(lakeAccessReasonTooltip('shared', undefined)).toBe('Shared with you');
  });
});
