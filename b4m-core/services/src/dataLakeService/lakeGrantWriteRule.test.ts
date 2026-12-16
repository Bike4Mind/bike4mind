import { describe, it, expect } from 'vitest';
import type { IDataLakeDocument, ISpaceDocument } from '@bike4mind/common';
import { refuseGrantWrite, refuseOwnerGrantChange, refuseSpaceGrant } from './lakeGrantWriteRule';

const lake = (organizationId?: string): Pick<IDataLakeDocument, 'organizationId'> =>
  ({ organizationId }) as Pick<IDataLakeDocument, 'organizationId'>;

describe('refuseGrantWrite', () => {
  it('admits a reader and a curator on a user principal, cross-org included', () => {
    // The headline case: a user who belongs to no organization of the lake's. Deliberately NOT
    // org-checked - only the org arm is contained.
    expect(
      refuseGrantWrite(lake('org1'), { principalType: 'user', principalId: 'outsider', role: 'reader' })
    ).toBeNull();
    expect(refuseGrantWrite(lake('org1'), { principalType: 'user', principalId: 'u2', role: 'curator' })).toBeNull();
  });

  it('refuses an owner grant on both principal types, pointing at transfer', () => {
    // A curator passes canManageLake, so without this they could grant themselves ownership and
    // route around the transfer authority ladder and its consent guard.
    expect(refuseGrantWrite(lake('org1'), { principalType: 'user', principalId: 'u1', role: 'owner' })).toMatch(
      /transfer ownership/i
    );
    expect(
      refuseGrantWrite(lake('org1'), { principalType: 'organization', principalId: 'org1', role: 'owner' })
    ).toMatch(/transfer ownership/i);
  });

  it('admits an org grant only for the lake OWN org', () => {
    expect(
      refuseGrantWrite(lake('org1'), { principalType: 'organization', principalId: 'org1', role: 'reader' })
    ).toBeNull();
    // The cross-org containment (epic decision 12) that resolveReadGrant delegates entirely to this
    // rule: the read arm honors an org grant with no same-org check of its own.
    expect(
      refuseGrantWrite(lake('org1'), { principalType: 'organization', principalId: 'org2', role: 'reader' })
    ).toMatch(/organization that owns it/i);
  });

  it('refuses an org CURATOR grant: no principal exists that it could confer management on', () => {
    // The only grantable org is the lake's own, and canManageLake's org-grant rung fires only for an
    // org the actor administers - who already manage the lake by the rung above it. So the grant
    // would change nobody's capability while auditing as though org-wide management was handed out.
    expect(
      refuseGrantWrite(lake('org1'), { principalType: 'organization', principalId: 'org1', role: 'curator' })
    ).toMatch(/only be granted reader access/i);
  });

  it('admits a space reader grant and refuses a space curator grant', () => {
    expect(refuseGrantWrite(lake('org1'), { principalType: 'space', principalId: 's1', role: 'reader' })).toBeNull();
    expect(refuseGrantWrite(lake('org1'), { principalType: 'space', principalId: 's1', role: 'curator' })).toMatch(
      /only be granted reader access/i
    );
  });

  it('refuses every org grant on a personal lake', () => {
    expect(
      refuseGrantWrite(lake(undefined), { principalType: 'organization', principalId: 'org1', role: 'reader' })
    ).toMatch(/belongs to no organization/i);
  });

  it('matches an ObjectId-shaped organizationId through normalizeId', () => {
    const objectIdish = { toHexString: () => 'org1' } as unknown as string;
    expect(
      refuseGrantWrite({ organizationId: objectIdish } as Pick<IDataLakeDocument, 'organizationId'>, {
        principalType: 'organization',
        principalId: 'org1',
        role: 'reader',
      })
    ).toBeNull();
  });

  it('refuses a blank principal', () => {
    expect(refuseGrantWrite(lake('org1'), { principalType: 'user', principalId: '', role: 'reader' })).toMatch(
      /must name a principal/i
    );
  });

  it('refuses an expiry that has already passed', () => {
    const now = new Date('2026-01-10T00:00:00Z');
    const input = { principalType: 'user' as const, principalId: 'u1', role: 'reader' as const };
    // A lapsed row is filtered out of every active read the moment it lands, so writing one would
    // look like a silent no-op rather than a mistake.
    expect(refuseGrantWrite(lake('org1'), { ...input, expiresAt: new Date('2026-01-09T00:00:00Z') }, now)).toMatch(
      /expire in the past/i
    );
    expect(refuseGrantWrite(lake('org1'), { ...input, expiresAt: new Date('2026-01-11T00:00:00Z') }, now)).toBeNull();
    expect(refuseGrantWrite(lake('org1'), { ...input, expiresAt: null }, now)).toBeNull();
  });
});

describe('refuseSpaceGrant', () => {
  type SpaceShape = Pick<ISpaceDocument, 'ownerUserId' | 'members' | 'parentOrganizationId' | 'deletedAt'>;
  const space = (over: Partial<SpaceShape> = {}): SpaceShape =>
    ({
      ownerUserId: 'owner',
      members: [],
      parentOrganizationId: undefined,
      deletedAt: undefined,
      ...over,
    }) as SpaceShape;
  const memberOf = (userId: string) => [{ userId }] as unknown as SpaceShape['members'];

  it('refuses a missing or deleted Space', () => {
    expect(refuseSpaceGrant(lake(), null, 'owner')).toMatch(/no longer exists/i);
    expect(refuseSpaceGrant(lake(), space({ deletedAt: new Date() }), 'owner')).toMatch(/no longer exists/i);
  });

  it('refuses an actor who is neither owner nor member', () => {
    expect(refuseSpaceGrant(lake(), space({ members: memberOf('other') }), 'outsider')).toMatch(/Space you belong to/i);
  });

  it('refuses a Space outside the org that owns the lake', () => {
    const s = space({ parentOrganizationId: 'org2' });
    expect(refuseSpaceGrant(lake('org1'), s, 'owner')).toMatch(/inside that organization/i);
    expect(refuseSpaceGrant(lake('org1'), space(), 'owner')).toMatch(/inside that organization/i);
  });

  it('admits the owner and a plain member on a personal lake', () => {
    expect(refuseSpaceGrant(lake(), space(), 'owner')).toBeNull();
    expect(refuseSpaceGrant(lake(), space({ members: memberOf('m1') }), 'm1')).toBeNull();
  });

  it('admits a member on an org lake when the Space parent matches, ObjectId-shaped included', () => {
    const objectIdish = { toHexString: () => 'org1' } as unknown as string;
    const s = space({ parentOrganizationId: objectIdish, members: memberOf('m1') });
    expect(refuseSpaceGrant(lake('org1'), s, 'm1')).toBeNull();
    expect(refuseSpaceGrant(lake('org1'), space({ parentOrganizationId: 'org1' }), 'owner')).toBeNull();
  });
});

describe('refuseOwnerGrantChange', () => {
  it('refuses touching an ownership grant, which would silently un-transfer the lake', () => {
    // Covers BOTH doors: a revoke, and a re-role down to curator that refuseGrantWrite cannot see
    // because the role it is handed is a perfectly legal 'curator'.
    expect(refuseOwnerGrantChange({ role: 'owner' })).toMatch(/transfer ownership/i);
  });

  it('admits touching a curator or reader row, and a principal with no row at all', () => {
    expect(refuseOwnerGrantChange({ role: 'curator' })).toBeNull();
    expect(refuseOwnerGrantChange({ role: 'reader' })).toBeNull();
    expect(refuseOwnerGrantChange(null)).toBeNull();
  });
});
