import { describe, expect, it } from 'vitest';
import { lakeAudience } from './lakeAudience';

const OWNER = 'u1';
const privateLake = { isPublic: false, organizationId: undefined, ownerKind: 'user' } as never;

describe('lakeAudience', () => {
  it('is null for a private lake whose only grant is its owner', () => {
    expect(lakeAudience(privateLake, [], OWNER)).toBeNull();
    expect(lakeAudience(privateLake, [{ principalType: 'user', principalId: OWNER }], OWNER)).toBeNull();
  });

  it.each([
    [{ isPublic: true }, 'public'],
    [{ organizationId: 'org-1' }, 'organization'],
    [{ requiredUserTag: 'beta' }, 'shared'],
    [{ requiredEntitlement: 'pro' }, 'shared'],
    [{ ownerKind: 'platform' }, 'shared'],
  ])('reads %j as %s', (over, audience) => {
    expect(lakeAudience({ ...(privateLake as object), ...over } as never, [], OWNER)).toBe(audience);
  });

  it.each([[{ principalType: 'user', principalId: 'u2' }], [{ principalType: 'organization', principalId: OWNER }]])(
    'a grant to anyone else, %j, is shared',
    grant => {
      expect(lakeAudience(privateLake, [grant], OWNER)).toBe('shared');
    }
  );
});
