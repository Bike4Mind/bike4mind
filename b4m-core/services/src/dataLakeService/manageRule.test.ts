import { describe, it, expect } from 'vitest';
import { PLATFORM_LAKES_SYSTEM_USER_ID, type IDataLakeDocument } from '@bike4mind/common';
import {
  canColdAddFileToLake,
  canManageLake,
  canShredLakeMemory,
  isEffectiveOwner,
  isLakeCreator,
  resolveEffectiveOwnerIds,
  resolveLakeManageRung,
  type LakeGrant,
  type ManageActor,
} from './manageRule';

// The manage decision only reads createdByUserId + organizationId off the lake.
const lake = (createdByUserId = 'creator', organizationId?: string) =>
  ({ createdByUserId, organizationId, ownerKind: undefined }) as Pick<
    IDataLakeDocument,
    'createdByUserId' | 'organizationId' | 'ownerKind'
  >;
const platformLake = () =>
  ({ createdByUserId: 'someone', organizationId: undefined, ownerKind: 'platform' }) as Pick<
    IDataLakeDocument,
    'createdByUserId' | 'organizationId' | 'ownerKind'
  >;

const actor = (over: Partial<ManageActor> = {}): ManageActor => ({ userId: 'u', isAdmin: false, ...over });

const grant = (principalType: LakeGrant['principalType'], principalId: string, role: LakeGrant['role']): LakeGrant => ({
  principalType,
  principalId,
  role,
});

describe('resolveEffectiveOwnerIds', () => {
  it('falls back to the creator when there are no grants', () => {
    expect(resolveEffectiveOwnerIds(lake('creator'), [])).toEqual(['creator']);
    expect(resolveEffectiveOwnerIds(lake('creator'))).toEqual(['creator']);
  });

  it('an owner-role user grant SUPERSEDES the creator (transfer semantics)', () => {
    const grants = [grant('user', 'newOwner', 'owner')];
    expect(resolveEffectiveOwnerIds(lake('creator'), grants)).toEqual(['newOwner']);
  });

  it('returns every owner-grant holder, deduped, and ignores curator/reader/org grants', () => {
    const grants = [
      grant('user', 'a', 'owner'),
      grant('user', 'a', 'owner'),
      grant('user', 'b', 'owner'),
      grant('user', 'c', 'curator'),
      grant('user', 'd', 'reader'),
      grant('organization', 'org1', 'owner'),
    ];
    expect(resolveEffectiveOwnerIds(lake('creator'), grants).sort()).toEqual(['a', 'b']);
  });

  it('fails closed to an empty set for a blank creator with no owner grant (fallback lake)', () => {
    expect(resolveEffectiveOwnerIds(lake(''), [])).toEqual([]);
  });
});

describe('isLakeCreator', () => {
  it('matches only the immutable creator, guarding blank identities', () => {
    expect(isLakeCreator(lake('creator'), { userId: 'creator' })).toBe(true);
    expect(isLakeCreator(lake('creator'), { userId: 'other' })).toBe(false);
    expect(isLakeCreator(lake(''), { userId: '' })).toBe(false);
  });

  it('does NOT follow an owner grant (creator is provenance, not effective ownership)', () => {
    // isLakeCreator is grant-blind on purpose - it is the provenance identity.
    expect(isLakeCreator(lake('creator'), { userId: 'newOwner' })).toBe(false);
  });
});

describe('isEffectiveOwner', () => {
  it('is the creator when no owner grant exists', () => {
    expect(isEffectiveOwner(lake('creator'), actor({ userId: 'creator' }), [])).toBe(true);
    expect(isEffectiveOwner(lake('creator'), actor({ userId: 'stranger' }), [])).toBe(false);
  });

  it('follows a transfer: the new owner is effective owner, the former creator is not', () => {
    const grants = [grant('user', 'newOwner', 'owner')];
    expect(isEffectiveOwner(lake('creator'), actor({ userId: 'newOwner' }), grants)).toBe(true);
    expect(isEffectiveOwner(lake('creator'), actor({ userId: 'creator' }), grants)).toBe(false);
  });

  it('is NOT satisfied by admin, curator, or org-admin (owner-only predicate)', () => {
    expect(isEffectiveOwner(lake('creator'), actor({ userId: 'x', isAdmin: true }), [])).toBe(false);
    expect(isEffectiveOwner(lake('creator'), actor({ userId: 'cur' }), [grant('user', 'cur', 'curator')])).toBe(false);
    expect(isEffectiveOwner(lake('creator', 'org1'), actor({ userId: 'x', administeredOrgIds: ['org1'] }), [])).toBe(
      false
    );
  });
});

describe('canColdAddFileToLake', () => {
  it("admits the file's owner", () => {
    expect(canColdAddFileToLake(lake('creator'), actor({ userId: 'u' }), [], 'u')).toBe(true);
  });

  it("admits an admin or the lake's owner only for a file the lake's owner owns", () => {
    expect(canColdAddFileToLake(lake('creator'), actor({ userId: 'x', isAdmin: true }), [], 'creator')).toBe(true);
    expect(canColdAddFileToLake(lake('creator'), actor({ userId: 'creator' }), [], 'creator')).toBe(true);
    expect(canColdAddFileToLake(lake('creator'), actor({ userId: 'x', isAdmin: true }), [], 'third')).toBe(false);
    expect(canColdAddFileToLake(lake('creator'), actor({ userId: 'creator' }), [], 'third')).toBe(false);
  });

  it('does not admit a curator who owns neither the file nor the lake', () => {
    const grants = [grant('user', 'cur', 'curator')];
    expect(canColdAddFileToLake(lake('creator'), actor({ userId: 'cur' }), grants, 'creator')).toBe(false);
  });

  it('refuses an unknown file owner', () => {
    expect(canColdAddFileToLake(lake('creator'), actor({ userId: 'x', isAdmin: true }), [], undefined)).toBe(false);
  });
});

describe('canManageLake', () => {
  it('rung 1: platform admin manages any lake', () => {
    expect(canManageLake(lake('creator'), actor({ userId: 'root', isAdmin: true }))).toBe(true);
  });

  it('rung 2: the effective owner manages - creator when ungranted, new owner after transfer', () => {
    expect(canManageLake(lake('creator'), actor({ userId: 'creator' }))).toBe(true);
    const transferred = [grant('user', 'newOwner', 'owner')];
    expect(canManageLake(lake('creator'), actor({ userId: 'newOwner' }), transferred)).toBe(true);
    // The superseded creator can no longer manage - the core succession guarantee.
    expect(canManageLake(lake('creator'), actor({ userId: 'creator' }), transferred)).toBe(false);
  });

  it('rung 3: a curator user grant manages; a reader grant does NOT', () => {
    expect(canManageLake(lake('creator'), actor({ userId: 'cur' }), [grant('user', 'cur', 'curator')])).toBe(true);
    expect(canManageLake(lake('creator'), actor({ userId: 'rdr' }), [grant('user', 'rdr', 'reader')])).toBe(false);
  });

  it('rung 4: an admin of the lake org manages an org-scoped lake, but not an org-less one', () => {
    const orgAdmin = actor({ userId: 'orgAdmin', administeredOrgIds: ['org1'] });
    expect(canManageLake(lake('creator', 'org1'), orgAdmin)).toBe(true);
    // Not an admin of THIS lake's org.
    expect(canManageLake(lake('creator', 'org2'), orgAdmin)).toBe(false);
    // Org-less lake: the org rung cannot apply.
    expect(canManageLake(lake('creator'), orgAdmin)).toBe(false);
  });

  it('rung 5: an owner/curator ORG grant for an org the actor administers manages', () => {
    const member = actor({ userId: 'member', administeredOrgIds: ['orgX'] });
    expect(canManageLake(lake('creator'), member, [grant('organization', 'orgX', 'curator')])).toBe(true);
    // A reader org grant does not confer management.
    expect(canManageLake(lake('creator'), member, [grant('organization', 'orgX', 'reader')])).toBe(false);
    // The org grant is for an org this actor does not administer.
    expect(
      canManageLake(lake('creator'), actor({ userId: 'member', administeredOrgIds: ['orgY'] }), [
        grant('organization', 'orgX', 'owner'),
      ])
    ).toBe(false);
  });

  // Rung 5 used to compare the grant's org against the actor's admin rights and NOTHING else, so an
  // orgX admin holding an org grant managed - and, since canAccessLake calls this first, also read -
  // a lake belonging to orgY. Rung 4 above always compared; rung 5 did not.
  it('rung 5: an ORG grant never reaches across orgs', () => {
    const orgXAdmin = actor({ userId: 'member', administeredOrgIds: ['orgX'] });
    const orgXGrant = [grant('organization', 'orgX', 'owner')];

    // The hole: a lake owned by a DIFFERENT org.
    expect(canManageLake(lake('creator', 'orgY'), orgXAdmin, orgXGrant)).toBe(false);
    // Still granting, for the two shapes the rung exists to serve.
    expect(canManageLake(lake('creator'), orgXAdmin, orgXGrant)).toBe(true);
    expect(canManageLake(lake('creator', 'orgX'), orgXAdmin, orgXGrant)).toBe(true);
  });

  it('denies a stranger with no grant and no org rights', () => {
    expect(canManageLake(lake('creator', 'org1'), actor({ userId: 'stranger' }))).toBe(false);
  });

  it('fails closed on a blank identity even for a blank-creator lake', () => {
    expect(canManageLake(lake(''), actor({ userId: '' }))).toBe(false);
  });
});

describe('resolveLakeManageRung', () => {
  it('names each rung that canManageLake collapses to true', () => {
    expect(resolveLakeManageRung(lake('creator'), actor({ isAdmin: true, userId: 'anyone' }))).toBe('platform-admin');
    expect(resolveLakeManageRung(lake('creator'), actor({ userId: 'creator' }))).toBe('creator');
    expect(
      resolveLakeManageRung(lake('creator'), actor({ userId: 'newOwner' }), [grant('user', 'newOwner', 'owner')])
    ).toBe('grant-owner');
    expect(resolveLakeManageRung(lake('creator'), actor({ userId: 'cur' }), [grant('user', 'cur', 'curator')])).toBe(
      'grant-curator'
    );
    expect(
      resolveLakeManageRung(lake('creator', 'org-1'), actor({ userId: 'admin', administeredOrgIds: ['org-1'] }))
    ).toBe('org-admin');
    expect(
      resolveLakeManageRung(lake('creator'), actor({ userId: 'admin', administeredOrgIds: ['org-2'] }), [
        grant('organization', 'org-2', 'curator'),
      ])
    ).toBe('org-grant');
  });

  it('names no rung for a cross-org ORG grant, and still org-grant on the org-less lake', () => {
    const orgXAdmin = actor({ userId: 'member', administeredOrgIds: ['orgX'] });
    const orgXGrant = [grant('organization', 'orgX', 'owner')];

    expect(resolveLakeManageRung(lake('creator', 'orgY'), orgXAdmin, orgXGrant)).toBeNull();
    expect(resolveLakeManageRung(lake('creator'), orgXAdmin, orgXGrant)).toBe('org-grant');
    // The org-LESS lake is the only shape that reports this rung: on a same-org lake the org-admin
    // rung above fires first, and cross-org is now denied outright. Which is why the containment
    // admits the org-less lake rather than demanding strict equality - strict equality would make
    // rung 5 a subset of rung 4, and this rung (plus its persisted audit value) dead code.
    expect(resolveLakeManageRung(lake('creator', 'orgX'), orgXAdmin, orgXGrant)).toBe('org-admin');
  });

  it('returns null for an actor who cannot manage the lake at all', () => {
    expect(resolveLakeManageRung(lake('creator'), actor({ userId: 'stranger' }))).toBeNull();
    expect(resolveLakeManageRung(lake('creator'), actor({ userId: '' }))).toBeNull();
    // A reader grant is read access, never management.
    expect(resolveLakeManageRung(lake('creator'), actor({ userId: 'r' }), [grant('user', 'r', 'reader')])).toBeNull();
  });

  // The split isEffectiveOwner deliberately does NOT make: after a transfer, "the original author"
  // and "whoever ownership was moved to" are different answers to "who did this".
  it('reports the superseded creator as no rung at all once an owner grant exists', () => {
    const grants = [grant('user', 'newOwner', 'owner')];
    expect(resolveLakeManageRung(lake('creator'), actor({ userId: 'creator' }), grants)).toBeNull();
  });

  it('reports the demoted-to-curator creator as grant-curator, not creator', () => {
    const grants = [grant('user', 'newOwner', 'owner'), grant('user', 'creator', 'curator')];
    expect(resolveLakeManageRung(lake('creator'), actor({ userId: 'creator' }), grants)).toBe('grant-curator');
  });

  // Reverses an earlier rule that reported the MOST privileged applicable rung. That rung feeds a
  // history surface where `platform-admin` renders as a warning ("changed by somebody outside this
  // lake's own people"), so it fired on a dual-role account's routine edits to a lake it owns.
  // `platform-admin` now means what the warning claims: no lake-side relationship authorized this.
  it("reports the actor's own relationship to the lake, not platform-admin, when both apply", () => {
    const dualRole: ManageActor = { userId: 'creator', isAdmin: true, administeredOrgIds: ['org-1'] };
    expect(resolveLakeManageRung(lake('creator', 'org-1'), dualRole)).toBe('creator');
    expect(
      resolveLakeManageRung(lake('someoneElse'), { ...dualRole, userId: 'newOwner' }, [
        grant('user', 'newOwner', 'owner'),
      ])
    ).toBe('grant-owner');
    expect(
      resolveLakeManageRung(lake('someoneElse'), { ...dualRole, userId: 'cur' }, [grant('user', 'cur', 'curator')])
    ).toBe('grant-curator');
    // Only an admin with no relationship of their own to the lake still reports the admin rung.
    expect(resolveLakeManageRung(lake('creator', 'org-1'), actor({ userId: 'root', isAdmin: true }))).toBe(
      'platform-admin'
    );
    // ...as does an admin acting with no principal at all (a script running under admin rights).
    expect(resolveLakeManageRung(lake('creator'), actor({ userId: '', isAdmin: true }))).toBe('platform-admin');
  });

  // The two functions must agree in BOTH directions, or a new rung added to canManageLake without
  // one here would silently record every write under an older rung.
  it('agrees with canManageLake on every actor/grant combination', () => {
    const lakes = [lake('creator'), lake('creator', 'org-1'), lake(''), platformLake()];
    const actors: ManageActor[] = [
      actor({ userId: 'creator' }),
      actor({ userId: 'stranger' }),
      actor({ userId: 'admin', isAdmin: true }),
      actor({ userId: '' }),
      actor({ userId: 'orgAdmin', administeredOrgIds: ['org-1'] }),
      actor({ userId: 'orgAdmin', administeredOrgIds: ['org-2'] }),
      actor({ userId: PLATFORM_LAKES_SYSTEM_USER_ID }),
    ];
    const grantSets: LakeGrant[][] = [
      [],
      [grant('user', 'stranger', 'owner')],
      [grant('user', 'stranger', 'curator')],
      [grant('user', 'stranger', 'reader')],
      [grant('organization', 'org-2', 'owner')],
      [grant('organization', 'org-2', 'reader')],
      [grant('user', PLATFORM_LAKES_SYSTEM_USER_ID, 'owner')],
    ];

    for (const l of lakes) {
      for (const a of actors) {
        for (const g of grantSets) {
          expect(resolveLakeManageRung(l, a, g) !== null).toBe(canManageLake(l, a, g));
        }
      }
    }
  });
});

describe('resolveLakeManageRung branch ORDER', () => {
  // The parity cross-product never combines a curator grant with org-admin rights, so swapping these
  // two branches passed the whole suite. The order is load-bearing: transferLakeOwnership overrides
  // the rung precisely because this ladder would call an org-admin succession `grant-curator`.
  it('reports grant-curator ahead of org-admin when the actor holds both', () => {
    const rung = resolveLakeManageRung(
      lake('creator', 'org-1'),
      actor({ userId: 'both', administeredOrgIds: ['org-1'] }),
      [grant('user', 'both', 'curator')]
    );

    expect(rung).toBe('grant-curator');
  });

  it('reports org-admin when the same actor holds no curator grant', () => {
    const rung = resolveLakeManageRung(
      lake('creator', 'org-1'),
      actor({ userId: 'both', administeredOrgIds: ['org-1'] }),
      []
    );

    expect(rung).toBe('org-admin');
  });
});

describe('canShredLakeMemory', () => {
  it('admits the creator and a platform admin', () => {
    expect(canShredLakeMemory(lake('creator'), actor({ userId: 'creator' }), [])).toBe(true);
    expect(canShredLakeMemory(lake('creator'), actor({ userId: 'someone', isAdmin: true }), [])).toBe(true);
  });

  it('refuses non-owner managers admitted by `canManageLake`', () => {
    // A curator or org admin can manage routine lake operations, but a crypto-shred destroys facts
    // derived from documents the rest of the org contributed, so it stays owner-or-platform-admin.
    const orgLake = lake('creator', 'org-1');
    const curator = actor({ userId: 'curator-1' });
    const orgAdmin = actor({ userId: 'org-admin-1', administeredOrgIds: ['org-1'] });
    const grants = [grant('user', 'curator-1', 'curator')];

    expect(canManageLake(orgLake, curator, grants)).toBe(true);
    expect(canShredLakeMemory(orgLake, curator, grants)).toBe(false);

    expect(canManageLake(orgLake, orgAdmin)).toBe(true);
    expect(canShredLakeMemory(orgLake, orgAdmin, [])).toBe(false);

    expect(canShredLakeMemory(orgLake, actor({ userId: 'reader-1' }), [])).toBe(false);
  });

  it('follows an ownership transfer - the new owner gets the shred and the former creator loses it', () => {
    const transferred = lake('creator');
    const grants = [grant('user', 'new-owner', 'owner')];

    expect(isEffectiveOwner(transferred, actor({ userId: 'new-owner' }), grants)).toBe(true);
    expect(canShredLakeMemory(transferred, actor({ userId: 'new-owner' }), grants)).toBe(true);
    expect(canShredLakeMemory(transferred, actor({ userId: 'creator' }), grants)).toBe(false);
  });

  it('fails closed on a blank identity, so the synthetic fallback lake is never shreddable', () => {
    // `''  === ''` would otherwise make an anonymous actor the "creator" of the fallback document.
    expect(canShredLakeMemory(lake(''), actor({ userId: '' }), [])).toBe(false);
    expect(canShredLakeMemory(lake(''), actor({ userId: 'someone' }), [])).toBe(false);
  });
});

describe('platform-owned lakes', () => {
  it('does not name a human owner grant as the owner rung, matching canManageLake', () => {
    const grants = [grant('user', 'someone', 'owner')];
    expect(canManageLake(platformLake(), actor({ userId: 'someone' }), grants)).toBe(false);
    expect(resolveLakeManageRung(platformLake(), actor({ userId: 'someone' }), grants)).toBeNull();
  });

  it('resolves the system principal only when it holds an owner grant', () => {
    const grants = [grant('user', PLATFORM_LAKES_SYSTEM_USER_ID, 'owner')];
    expect(resolveEffectiveOwnerIds(platformLake(), grants)).toEqual([PLATFORM_LAKES_SYSTEM_USER_ID]);
  });

  it('never falls back to the creator, so a missing grant leaves no owner', () => {
    expect(resolveEffectiveOwnerIds(platformLake(), [])).toEqual([]);
    expect(resolveEffectiveOwnerIds(platformLake(), [grant('user', 'someone', 'owner')])).toEqual([]);
  });

  it('does not make the creator an effective owner', () => {
    expect(isEffectiveOwner(platformLake(), actor({ userId: 'someone' }), [])).toBe(false);
  });

  it('leaves a non-platform lake resolving exactly as before', () => {
    expect(resolveEffectiveOwnerIds(lake('creator'), [])).toEqual(['creator']);
  });
});
