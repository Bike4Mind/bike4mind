import { describe, expect, it } from 'vitest';
import type { IUserShare } from '@bike4mind/common';
import { grantWrite } from './grantWrite';

describe('grantWrite', () => {
  it('writes users and the version only, so an invite accept or revoke cannot touch groups or Space shares', () => {
    const users: IUserShare[] = [];
    const doc = {
      id: 's1',
      users,
      __v: 3,
      groups: [{ groupId: 'g1', permissions: ['read'] }],
      spaces: [{ spaceId: 'space-1', permissions: ['read'] }],
    };
    expect(grantWrite(doc)).toEqual({ id: 's1', users, __v: 3 });
  });
});
