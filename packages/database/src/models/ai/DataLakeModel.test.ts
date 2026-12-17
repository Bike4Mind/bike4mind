import { describe, it, expect, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import type { AccessContext, BatchFileStatus, DataLakeStatus, IDataLake } from '@bike4mind/common';
import { lakeMatchesAccess, normalizeEntitlementKey } from '@bike4mind/common';
import { dataLakeRepository, dataLakeBatchRepository, DataLakeModel } from './DataLakeModel';
import { setupMongoTest } from '../../__test__/utils';

const baseLake = (overrides: Partial<IDataLake> & Pick<IDataLake, 'slug'>): Omit<IDataLake, 'id'> =>
  ({
    name: overrides.slug,
    fileTagPrefix: `${overrides.slug}:`,
    datalakeTag: `datalake:${overrides.slug}`,
    createdByUserId: 'admin',
    status: 'active',
    ...overrides,
  }) as Omit<IDataLake, 'id'>;

describe('DataLakeRepository - auditQueryTextEnabled', () => {
  setupMongoTest();

  it('defaults to false on a lake created without it', async () => {
    // A governance flag defaulting to true would silently start logging every query for every
    // lake created before this ticket's opt-in existed - the worst possible failure mode here.
    const created = await dataLakeRepository.create(baseLake({ slug: 'no-audit-opt-in' }));
    expect(created.auditQueryTextEnabled).toBe(false);
  });

  it('persists an explicit true', async () => {
    const created = await dataLakeRepository.create(baseLake({ slug: 'audit-opt-in', auditQueryTextEnabled: true }));
    expect(created.auditQueryTextEnabled).toBe(true);
  });
});

describe('DataLakeRepository.findActiveByUserTagsAndEntitlements', () => {
  setupMongoTest();

  it('returns a both-fields (medlib) lake for a comp-tag holder AND a tag-less subscriber', async () => {
    await dataLakeRepository.create(
      baseLake({ slug: 'medlib', requiredUserTag: 'medlib', requiredEntitlement: 'medlib:pro' })
    );

    const viaTag = await dataLakeRepository.findActiveByUserTagsAndEntitlements(['medlib'], []);
    expect(viaTag.map(l => l.slug)).toEqual(['medlib']);

    const viaKey = await dataLakeRepository.findActiveByUserTagsAndEntitlements([], ['medlib:pro']);
    expect(viaKey.map(l => l.slug)).toEqual(['medlib']);

    const neither = await dataLakeRepository.findActiveByUserTagsAndEntitlements(['unrelated'], ['unrelated:key']);
    expect(neither).toEqual([]);
  });

  it('does NOT return an entitlement-only lake to a user lacking the key (not public)', async () => {
    await dataLakeRepository.create(baseLake({ slug: 'ent', requiredEntitlement: 'product:pro' }));

    expect(await dataLakeRepository.findActiveByUserTagsAndEntitlements(['anyone'], [])).toEqual([]);
    const granted = await dataLakeRepository.findActiveByUserTagsAndEntitlements([], ['product:pro']);
    expect(granted.map(l => l.slug)).toEqual(['ent']);
  });

  it('Private-by-default: a gateless, org-less lake is owner-only (not world-readable)', async () => {
    await dataLakeRepository.create(baseLake({ slug: 'personal', createdByUserId: 'alice' }));
    await dataLakeRepository.create(baseLake({ slug: 'acme', requiredUserTag: 'Opti' }));

    // A non-owner with no tags sees NEITHER the private lake nor the gated one.
    const stranger = await dataLakeRepository.findActiveByUserTagsAndEntitlements([], [], undefined, 'bob');
    expect(stranger).toEqual([]);

    // The owner retrieves their own private lake (owner bypass).
    const owner = await dataLakeRepository.findActiveByUserTagsAndEntitlements([], [], undefined, 'alice');
    expect(owner.map(l => l.slug)).toEqual(['personal']);

    // A tag holder gets the gated lake - but still NOT someone else's private lake.
    const optiUser = await dataLakeRepository.findActiveByUserTagsAndEntitlements(['Opti'], [], undefined, 'bob');
    expect(optiUser.map(l => l.slug)).toEqual(['acme']);
  });

  it('does not throw on empty entitlementKeys; a gateless lake stays owner-only', async () => {
    await dataLakeRepository.create(baseLake({ slug: 'personal', createdByUserId: 'alice' }));
    await dataLakeRepository.create(baseLake({ slug: 'medlib', requiredEntitlement: 'medlib:pro' }));

    // Non-owner with no tags/keys -> nothing (and no throw on empty keys).
    expect(await dataLakeRepository.findActiveByUserTagsAndEntitlements([], [], undefined, 'bob')).toEqual([]);
    // Owner sees their own gateless lake.
    const owner = await dataLakeRepository.findActiveByUserTagsAndEntitlements([], [], undefined, 'alice');
    expect(owner.map(l => l.slug)).toEqual(['personal']);
  });

  it('normalizes requiredEntitlement at write time (schema setter) so mixed-case input still matches', async () => {
    // Store a MIXED-CASE value via a direct repo.create: the schema setter must persist it
    // lowercase, so the case-sensitive $in query still matches.
    const created = await dataLakeRepository.create(baseLake({ slug: 'medlib', requiredEntitlement: 'Medlib:Pro' }));
    expect(created.requiredEntitlement).toBe('medlib:pro'); // write-time normalization guaranteed at the schema layer
    // Query side also normalizes the key, so a messy key resolves to the stored value.
    const res = await dataLakeRepository.findActiveByUserTagsAndEntitlements([], ['  MedLib:PRO  ']);
    expect(res.map(l => l.slug)).toEqual(['medlib']);
  });

  it('org-scopes the retrieval path: org lakes resolve only in-org; org-less gated lakes stay cross-org', async () => {
    await dataLakeRepository.create(baseLake({ slug: 'acme', organizationId: 'orgA' })); // gateless ORG lake
    await dataLakeRepository.create(baseLake({ slug: 'shared', requiredUserTag: 'Opti' })); // org-less, gated (curated-style)

    // Org-A member holding the tag: gets the gateless org lake (org IS its grant) + the cross-org gated lake.
    const inOrgWithTag = await dataLakeRepository.findActiveByUserTagsAndEntitlements(['Opti'], [], ['orgA'], 'u1');
    expect(inOrgWithTag.map(l => l.slug).sort()).toEqual(['acme', 'shared']);

    // Org-A member WITHOUT the tag: still gets the gateless org lake (org membership), not the gated one.
    const inOrgNoTag = await dataLakeRepository.findActiveByUserTagsAndEntitlements([], [], ['orgA'], 'u1');
    expect(inOrgNoTag.map(l => l.slug)).toEqual(['acme']);

    // Org-B member with the tag: gets the cross-org gated lake, NOT org-A's lake.
    const orgBWithTag = await dataLakeRepository.findActiveByUserTagsAndEntitlements(['Opti'], [], ['orgB'], 'u2');
    expect(orgBWithTag.map(l => l.slug)).toEqual(['shared']);
  });

  it('org is a hard prerequisite combined with the tag gate (needs BOTH matching org AND tag)', async () => {
    await dataLakeRepository.create(baseLake({ slug: 'gated', organizationId: 'orgA', requiredUserTag: 'team' }));

    // Right org, missing tag -> excluded.
    expect(await dataLakeRepository.findActiveByUserTagsAndEntitlements([], [], ['orgA'])).toEqual([]);
    // Right org + tag -> included.
    const ok = await dataLakeRepository.findActiveByUserTagsAndEntitlements(['team'], [], ['orgA']);
    expect(ok.map(l => l.slug)).toEqual(['gated']);
    // Wrong org even with the tag -> excluded (org is not a flat OR with the tag).
    expect(await dataLakeRepository.findActiveByUserTagsAndEntitlements(['team'], [], ['orgB'])).toEqual([]);
  });

  it('Public: an isPublic lake is retrievable by any user, cross-org, without owner/tag/key', async () => {
    await dataLakeRepository.create(baseLake({ slug: 'pub', isPublic: true, createdByUserId: 'alice' }));
    await dataLakeRepository.create(baseLake({ slug: 'personal', createdByUserId: 'alice' })); // private control

    // A stranger in a different org retrieves the public lake but NOT the private one.
    const stranger = await dataLakeRepository.findActiveByUserTagsAndEntitlements([], [], ['orgB'], 'bob');
    expect(stranger.map(l => l.slug)).toEqual(['pub']);
    // A tag/key-less stranger with no org still gets it.
    const orgless = await dataLakeRepository.findActiveByUserTagsAndEntitlements([], [], undefined, 'bob');
    expect(orgless.map(l => l.slug)).toEqual(['pub']);
  });

  it('Public + a (post-publish) gate still enforces the gate in retrieval — defense in depth', async () => {
    await dataLakeRepository.create(baseLake({ slug: 'pubgated', isPublic: true, requiredEntitlement: 'product:pro' }));

    // No key -> excluded even though isPublic is set (the gate holds).
    expect(await dataLakeRepository.findActiveByUserTagsAndEntitlements([], [], ['orgB'], 'bob')).toEqual([]);
    // Key held -> retrievable cross-org (public bypasses the org prerequisite).
    const withKey = await dataLakeRepository.findActiveByUserTagsAndEntitlements([], ['product:pro'], ['orgB'], 'bob');
    expect(withKey.map(l => l.slug)).toEqual(['pubgated']);
  });

  it('a gateless lake resolves for EVERY org in the membership set, not just the first', async () => {
    await dataLakeRepository.create(baseLake({ slug: 'in-a', organizationId: 'org-a' }));
    await dataLakeRepository.create(baseLake({ slug: 'in-b', organizationId: 'org-b' }));

    const bothOrgs = await dataLakeRepository.findActiveByUserTagsAndEntitlements([], [], ['org-a', 'org-b']);
    expect(bothOrgs.map(l => l.slug).sort()).toEqual(['in-a', 'in-b']);

    // An empty membership set never widens access - neither org lake resolves.
    expect(await dataLakeRepository.findActiveByUserTagsAndEntitlements([], [], [])).toEqual([]);
  });

  it('owner bypass reaches a GATED lake the creator does not personally satisfy', async () => {
    // The retrieval resolver relies on this arm to restore an owner's own gated lake after the
    // in-memory tag/entitlement filter drops it. Covered here at the datastore layer because the
    // resolver's own tests mock this repository, so they cannot prove the arm returns the row.
    await dataLakeRepository.create(
      baseLake({ slug: 'mine', createdByUserId: 'alice', requiredUserTag: 'TagAliceLacks' })
    );
    await dataLakeRepository.create(
      baseLake({ slug: 'theirs', createdByUserId: 'carol', requiredUserTag: 'TagAliceLacks' })
    );

    // Alice holds no tags and no keys, yet gets her own gated lake - and only hers.
    const owner = await dataLakeRepository.findActiveByUserTagsAndEntitlements([], [], undefined, 'alice');
    expect(owner.map(l => l.slug)).toEqual(['mine']);
    // A non-owner lacking the tag gets neither.
    expect(await dataLakeRepository.findActiveByUserTagsAndEntitlements([], [], undefined, 'bob')).toEqual([]);
  });

  it('owner bypass stays bounded by status: a creator does not retrieve their own DRAFT lake', async () => {
    // Retrieval is active-only across the board, so a draft lake remains browse-only. Pinned so
    // the owner exemption in the resolver is not read as "the owner sees everything they made".
    await dataLakeRepository.create(baseLake({ slug: 'draft', createdByUserId: 'alice', status: 'draft' }));

    expect(await dataLakeRepository.findActiveByUserTagsAndEntitlements([], [], undefined, 'alice')).toEqual([]);
  });

  it('includeDraftLakes lifts that status bound - the ATTACHMENT scope, which tracks browse', async () => {
    // Browse admits a draft lake's file to the workbench, so an attachment lookup resolved
    // active-only would be narrower than the door that admitted the file and silently drop it.
    await dataLakeRepository.create(baseLake({ slug: 'draft', createdByUserId: 'alice', status: 'draft' }));

    const attachment = await dataLakeRepository.findActiveByUserTagsAndEntitlements([], [], undefined, 'alice', {
      includeDraftLakes: true,
    });

    expect(attachment.map(l => l.slug)).toEqual(['draft']);
  });

  it('includeDraftLakes widens the STATUS filter only - never a gate, and never past draft', async () => {
    // The whole safety argument for the widening: it may add a lake the caller could have reached
    // had it been published, and nothing else. Both halves are asserted, because either one
    // failing turns a status fix into an authorization bug.
    await dataLakeRepository.create(
      baseLake({ slug: 'draft-gated', createdByUserId: 'alice', status: 'draft', requiredUserTag: 'TagBobLacks' })
    );
    await dataLakeRepository.create(baseLake({ slug: 'archived', createdByUserId: 'bob', status: 'archived' }));
    await dataLakeRepository.create(baseLake({ slug: 'deleted', createdByUserId: 'bob', status: 'deleted' }));
    await dataLakeRepository.create(baseLake({ slug: 'archiving', createdByUserId: 'bob', status: 'archiving' }));

    const bob = await dataLakeRepository.findActiveByUserTagsAndEntitlements([], [], undefined, 'bob', {
      includeDraftLakes: true,
    });

    // Bob's own archived/deleted/transitional lakes stay out despite the owner bypass, and Alice's
    // draft lake stays gated on the tag he does not hold.
    expect(bob).toEqual([]);
  });

  it('grant arm reaches a private, cross-org, gated lake - and an empty list adds no arm', async () => {
    // The transferred-owner case: transferLakeOwnership moves ownership through grant rows and
    // leaves createdByUserId alone, so without this arm the new owner browses a lake they cannot
    // ground on. Ids are pre-resolved by the caller (grantedLakeReachFor); passed directly here to
    // keep the test at the repo boundary.
    const gated = await dataLakeRepository.create(
      baseLake({ slug: 'granted', createdByUserId: 'alice', organizationId: 'orgA', requiredUserTag: 'TagBobLacks' })
    );
    const priv = await dataLakeRepository.create(baseLake({ slug: 'private', createdByUserId: 'alice' }));

    // Bob: no tags, no keys, a different org - reaches both only by grant.
    const byGrant = await dataLakeRepository.findActiveByUserTagsAndEntitlements([], [], ['orgB'], 'bob', {
      grantedLakeIds: [gated.id, priv.id],
    });
    expect(byGrant.map(l => l.slug).sort()).toEqual(['granted', 'private']);

    // Without the arm, neither resolves.
    expect(await dataLakeRepository.findActiveByUserTagsAndEntitlements([], [], ['orgB'], 'bob')).toEqual([]);
    expect(
      await dataLakeRepository.findActiveByUserTagsAndEntitlements([], [], ['orgB'], 'bob', { grantedLakeIds: [] })
    ).toEqual([]);
  });

  it('ORG grant arm lifts the gate only inside the GRANTING org', async () => {
    // The containment the grant WRITE path was meant to hold and does not exist yet: an org grant
    // may not reach a lake outside its own org. Asserted in the datastore because that is where the
    // lake's org lives - the id path cannot see it (see containedGrants for the gate's copy).
    const inA = await dataLakeRepository.create(
      baseLake({ slug: 'gated-in-a', organizationId: 'orgA', requiredUserTag: 'TagBobLacks' })
    );
    const inB = await dataLakeRepository.create(
      baseLake({ slug: 'gated-in-b', organizationId: 'orgB', requiredUserTag: 'TagBobLacks' })
    );
    const personal = await dataLakeRepository.create(baseLake({ slug: 'personal', createdByUserId: 'carol' }));

    // Bob is a member of orgA only. The orgA arm reaches the orgA lake past its gate, and stops at
    // the orgB one and the org-less one even though both ids were granted by orgA.
    const memberOfA = await dataLakeRepository.findActiveByUserTagsAndEntitlements([], [], ['orgA'], 'bob', {
      orgGrantedLakes: { orgA: [inA.id, inB.id, personal.id] },
    });
    expect(memberOfA.map(l => l.slug).sort()).toEqual(['gated-in-a']);

    // The USER arm has no such constraint - it is meant to cross orgs.
    const asUserGrant = await dataLakeRepository.findActiveByUserTagsAndEntitlements([], [], ['orgA'], 'bob', {
      grantedLakeIds: [inB.id],
    });
    expect(asUserGrant.map(l => l.slug)).toEqual(['gated-in-b']);
  });

  it('an ORG grant does not reach a lake in the caller OTHER org (multi-org caller)', async () => {
    // The whole point of keying reach by the GRANTING org. Bob belongs to orgA and orgB, so a bare
    // "is the lake in any of my orgs" prerequisite passes for an orgA-issued grant on an orgB lake -
    // and on the retrieval path there is no second gate behind this filter.
    const inB = await dataLakeRepository.create(
      baseLake({ slug: 'gated-in-b', organizationId: 'orgB', requiredUserTag: 'TagBobLacks' })
    );

    expect(
      await dataLakeRepository.findActiveByUserTagsAndEntitlements([], [], ['orgA', 'orgB'], 'bob', {
        orgGrantedLakes: { orgA: [inB.id] },
      })
    ).toEqual([]);

    // The same lake granted by its OWN org does resolve, so this is containment and not a dead arm.
    expect(
      (
        await dataLakeRepository.findActiveByUserTagsAndEntitlements([], [], ['orgA', 'orgB'], 'bob', {
          orgGrantedLakes: { orgB: [inB.id] },
        })
      ).map(l => l.slug)
    ).toEqual(['gated-in-b']);
  });

  it('grant arm stays bounded by status: a grant on a DRAFT lake does not retrieve it', async () => {
    // The arm is nested under the same `status: 'active'` conjunct as every other arm, so a grant
    // widens the gate and never the status - matching the owner bypass above.
    const draft = await dataLakeRepository.create(
      baseLake({ slug: 'draft-granted', createdByUserId: 'alice', status: 'draft' })
    );

    expect(
      await dataLakeRepository.findActiveByUserTagsAndEntitlements([], [], undefined, 'bob', {
        grantedLakeIds: [draft.id],
      })
    ).toEqual([]);
  });
});

// #3055: count-only companion to findActiveByUserTagsAndEntitlements. The population here is the
// deliberate COMPLEMENT of that method's own arms - a lake visible (org member or public) but
// gated in a way the caller cannot pass, with the owner/grant bypasses subtracted rather than
// counted, since a bypass means "not excluded" regardless of the gate.
describe('DataLakeRepository.countGateExcludedLakes', () => {
  setupMongoTest();

  it('counts a gated lake in the caller org that the caller holds neither the tag nor the entitlement for', async () => {
    await dataLakeRepository.create(
      baseLake({ slug: 'medlib', organizationId: 'orgA', requiredUserTag: 'medlib', requiredEntitlement: 'medlib:pro' })
    );

    expect(await dataLakeRepository.countGateExcludedLakes([], [], ['orgA'], 'bob')).toBe(1);
  });

  it('does not count a gate the caller DOES hold, by tag or by entitlement', async () => {
    await dataLakeRepository.create(baseLake({ slug: 'by-tag', organizationId: 'orgA', requiredUserTag: 'medlib' }));
    await dataLakeRepository.create(
      baseLake({ slug: 'by-key', organizationId: 'orgA', requiredEntitlement: 'medlib:pro' })
    );

    expect(await dataLakeRepository.countGateExcludedLakes(['medlib'], [], ['orgA'], 'bob')).toBe(1);
    expect(await dataLakeRepository.countGateExcludedLakes([], ['medlib:pro'], ['orgA'], 'bob')).toBe(1);
  });

  it('does not count a GATELESS lake - it resolves for every org member regardless', async () => {
    await dataLakeRepository.create(baseLake({ slug: 'open', organizationId: 'orgA' }));

    expect(await dataLakeRepository.countGateExcludedLakes([], [], ['orgA'], 'bob')).toBe(0);
  });

  it('does not count a lake outside the caller org and not public - never visible, so never "excluded"', async () => {
    await dataLakeRepository.create(baseLake({ slug: 'gated-in-b', organizationId: 'orgB', requiredUserTag: 'tag' }));

    expect(await dataLakeRepository.countGateExcludedLakes([], [], ['orgA'], 'bob')).toBe(0);
  });

  it('counts a gated lake in an org the caller administers but is not a member of, and not for a stranger', async () => {
    await dataLakeRepository.create(
      baseLake({ slug: 'gated-in-x', organizationId: 'orgX', createdByUserId: 'alice', requiredUserTag: 'tag' })
    );

    expect(
      await dataLakeRepository.countGateExcludedLakes([], [], ['orgA'], 'bob', { administeredOrgIds: ['orgX'] })
    ).toBe(1);
    expect(
      await dataLakeRepository.countGateExcludedLakes([], [], ['orgA'], 'bob', { administeredOrgIds: ['orgY'] })
    ).toBe(0);
    expect(await dataLakeRepository.countGateExcludedLakes([], [], ['orgA'], 'bob', { administeredOrgIds: [] })).toBe(
      0
    );
    expect(await dataLakeRepository.countGateExcludedLakes([], [], ['orgA'], 'bob')).toBe(0);
  });

  it('counts a gated PUBLIC lake app-wide, even with no shared org', async () => {
    await dataLakeRepository.create(
      baseLake({ slug: 'public-gated', organizationId: 'orgB', isPublic: true, requiredUserTag: 'tag' })
    );

    expect(await dataLakeRepository.countGateExcludedLakes([], [], ['orgA'], 'bob')).toBe(1);
  });

  it('never counts a lake the caller OWNS, gate or no gate', async () => {
    await dataLakeRepository.create(
      baseLake({ slug: 'mine', organizationId: 'orgA', createdByUserId: 'bob', requiredUserTag: 'TagBobLacks' })
    );

    expect(await dataLakeRepository.countGateExcludedLakes([], [], ['orgA'], 'bob')).toBe(0);
  });

  // #3055: `createdByUserId` is immutable creator provenance, not current ownership
  // - a lake whose ownership has since transferred away from its creator must count toward the
  // creator's exclusion once they hold neither the gate nor another grant. Mirrors
  // findActiveByUserTagsAndEntitlements's own supersededOwnLakeIds narrowing on the creator arm.
  it('counts a lake the caller created but whose ownership has since been transferred away (superseded)', async () => {
    const transferred = await dataLakeRepository.create(
      baseLake({ slug: 'transferred', organizationId: 'orgA', createdByUserId: 'alice', requiredUserTag: 'medlib' })
    );

    expect(
      await dataLakeRepository.countGateExcludedLakes([], [], ['orgA'], 'alice', {
        supersededOwnLakeIds: [transferred.id],
      })
    ).toBe(1);
  });

  it('still exempts a creator-owned lake NOT in supersededOwnLakeIds, even when other lakes are superseded', async () => {
    await dataLakeRepository.create(
      baseLake({ slug: 'still-mine', organizationId: 'orgA', createdByUserId: 'alice', requiredUserTag: 'medlib' })
    );
    const someOtherLakeId = (
      await dataLakeRepository.create(
        baseLake({ slug: 'unrelated', organizationId: 'orgA', createdByUserId: 'alice', requiredUserTag: 'medlib' })
      )
    ).id;

    expect(
      await dataLakeRepository.countGateExcludedLakes([], [], ['orgA'], 'alice', {
        supersededOwnLakeIds: [someOtherLakeId],
      })
    ).toBe(1);
  });

  it('never counts a lake the caller reaches by a USER or ORG grant', async () => {
    const byUserGrant = await dataLakeRepository.create(
      baseLake({ slug: 'user-granted', organizationId: 'orgA', requiredUserTag: 'TagBobLacks' })
    );
    const byOrgGrant = await dataLakeRepository.create(
      baseLake({ slug: 'org-granted', organizationId: 'orgA', requiredUserTag: 'TagBobLacks' })
    );

    expect(
      await dataLakeRepository.countGateExcludedLakes([], [], ['orgA'], 'bob', {
        grantedLakeIds: [byUserGrant.id],
        orgGrantedLakes: { orgA: [byOrgGrant.id] },
      })
    ).toBe(0);
  });

  // #3055: mirrors findActiveByUserTagsAndEntitlements's own multi-org containment test above
  // (see "an ORG grant does not reach a lake in the caller OTHER org"). Flattening every org's
  // granted ids into one list, as the count used to, loses which org issued which grant - a
  // multi-org caller would then have an orgA grant wrongly exempt an orgB lake from the count.
  it('an ORG grant does not exempt a lake in the caller OTHER org from the count (multi-org caller)', async () => {
    const inB = await dataLakeRepository.create(
      baseLake({ slug: 'gated-in-b', organizationId: 'orgB', requiredUserTag: 'TagBobLacks' })
    );

    // Bob belongs to both orgs. An orgA-issued grant on the orgB lake must not exempt it.
    expect(
      await dataLakeRepository.countGateExcludedLakes([], [], ['orgA', 'orgB'], 'bob', {
        orgGrantedLakes: { orgA: [inB.id] },
      })
    ).toBe(1);

    // The same lake granted by its OWN org does exempt it - containment, not a dead arm.
    expect(
      await dataLakeRepository.countGateExcludedLakes([], [], ['orgA', 'orgB'], 'bob', {
        orgGrantedLakes: { orgB: [inB.id] },
      })
    ).toBe(0);
  });

  it('restrictToTags limits the count to exactly the named lakes', async () => {
    const named = await dataLakeRepository.create(
      baseLake({ slug: 'named', organizationId: 'orgA', requiredUserTag: 'TagBobLacks' })
    );
    await dataLakeRepository.create(
      baseLake({ slug: 'unrelated', organizationId: 'orgA', requiredUserTag: 'TagBobLacks' })
    );

    expect(
      await dataLakeRepository.countGateExcludedLakes([], [], ['orgA'], 'bob', {
        restrictToTags: [named.datalakeTag],
      })
    ).toBe(1);

    // A tag naming no gate-excluded lake in scope - the unrestricted count would be 2 (both
    // lakes above), so this pins that restriction actually narrows the query rather than being
    // ignored.
    expect(
      await dataLakeRepository.countGateExcludedLakes([], [], ['orgA'], 'bob', {
        restrictToTags: ['datalake:does-not-exist'],
      })
    ).toBe(0);
  });

  describe('restrictToTags (identity-named lakes)', () => {
    it('counts a named PRIVATE gateless lake owned by someone else when the caller may see every lake', async () => {
      const privateLake = await dataLakeRepository.create(
        baseLake({ slug: 'private-other', organizationId: 'orgA', createdByUserId: 'alice' })
      );
      await dataLakeRepository.create(baseLake({ slug: 'mine', createdByUserId: 'bob' }));

      expect(
        await dataLakeRepository.countGateExcludedLakes([], [], [], 'bob', {
          restrictToTags: [privateLake.datalakeTag],
          callerMaySeeAllLakes: true,
        })
      ).toBe(1);
    });

    it('counts a named lake in another org, gated or not, when the caller may see every lake', async () => {
      const gated = await dataLakeRepository.create(
        baseLake({ slug: 'gated-in-b', organizationId: 'orgB', requiredUserTag: 'tag' })
      );
      const gateless = await dataLakeRepository.create(baseLake({ slug: 'open-in-b', organizationId: 'orgB' }));

      expect(
        await dataLakeRepository.countGateExcludedLakes([], [], ['orgA'], 'bob', {
          restrictToTags: [gated.datalakeTag, gateless.datalakeTag],
          callerMaySeeAllLakes: true,
        })
      ).toBe(2);
    });

    it('counts a named org lake for a non-member who administers that org, and still not for a stranger', async () => {
      const orgLake = await dataLakeRepository.create(
        baseLake({ slug: 'org-x-private', organizationId: 'orgX', createdByUserId: 'alice', requiredUserTag: 'tag' })
      );
      const restrictToTags = [orgLake.datalakeTag];

      expect(
        await dataLakeRepository.countGateExcludedLakes([], [], ['orgA'], 'bob', {
          restrictToTags,
          administeredOrgIds: ['orgX'],
        })
      ).toBe(1);
      expect(
        await dataLakeRepository.countGateExcludedLakes([], [], ['orgA'], 'bob', {
          restrictToTags,
          administeredOrgIds: ['orgY'],
        })
      ).toBe(0);
      expect(
        await dataLakeRepository.countGateExcludedLakes([], [], ['orgA'], 'bob', {
          restrictToTags,
          administeredOrgIds: [],
        })
      ).toBe(0);
    });

    it('does not let an administered org widen reach: a gateless org lake still counts for a non-member admin', async () => {
      const gateless = await dataLakeRepository.create(
        baseLake({ slug: 'org-x-gateless', organizationId: 'orgX', createdByUserId: 'alice' })
      );
      expect(
        await dataLakeRepository.countGateExcludedLakes([], [], [], 'bob', {
          restrictToTags: [gateless.datalakeTag],
          administeredOrgIds: ['orgX'],
        })
      ).toBe(1);
    });

    it('never counts a named lake the caller could not already see exist (guessed tag), unless they may see all', async () => {
      const hidden = await dataLakeRepository.create(
        baseLake({ slug: 'hidden-private', organizationId: 'orgB', createdByUserId: 'alice', requiredUserTag: 'tag' })
      );
      const restrictToTags = [hidden.datalakeTag];

      expect(await dataLakeRepository.countGateExcludedLakes([], [], ['orgA'], 'bob', { restrictToTags })).toBe(0);
      expect(
        await dataLakeRepository.countGateExcludedLakes([], [], ['orgA'], 'bob', {
          restrictToTags,
          callerMaySeeAllLakes: false,
        })
      ).toBe(0);
      expect(
        await dataLakeRepository.countGateExcludedLakes([], [], ['orgA'], 'bob', {
          restrictToTags,
          callerMaySeeAllLakes: true,
        })
      ).toBe(1);
    });

    it('counts a named lake visible to a non-admin (own org, gated) that they cannot reach', async () => {
      const gated = await dataLakeRepository.create(
        baseLake({ slug: 'gated-in-a', organizationId: 'orgA', requiredUserTag: 'tag' })
      );

      expect(
        await dataLakeRepository.countGateExcludedLakes([], [], ['orgA'], 'bob', {
          restrictToTags: [gated.datalakeTag],
        })
      ).toBe(1);
    });

    it('drives the public arm: a public gateless lake is reachable, a public gated lake is counted only where the caller could see it', async () => {
      const open = await dataLakeRepository.create(
        baseLake({ slug: 'public-open', organizationId: 'orgB', isPublic: true })
      );
      const gatedElsewhere = await dataLakeRepository.create(
        baseLake({ slug: 'public-gated', organizationId: 'orgB', isPublic: true, requiredUserTag: 'tag' })
      );
      const gatedInOwnOrg = await dataLakeRepository.create(
        baseLake({ slug: 'public-gated-own-org', organizationId: 'orgA', isPublic: true, requiredUserTag: 'tag' })
      );
      const count = (tag: string, callerMaySeeAllLakes?: boolean) =>
        dataLakeRepository.countGateExcludedLakes([], [], ['orgA'], 'bob', {
          restrictToTags: [tag],
          callerMaySeeAllLakes,
        });

      expect(await count(open.datalakeTag)).toBe(0);
      expect(await count(open.datalakeTag, true)).toBe(0);
      // Hidden from the caller by its gate, so a guessed tag must not confirm it exists.
      expect(await count(gatedElsewhere.datalakeTag)).toBe(0);
      expect(await count(gatedElsewhere.datalakeTag, true)).toBe(1);
      expect(await count(gatedInOwnOrg.datalakeTag)).toBe(1);
    });

    it('counts an org-less private lake owned by someone else only for a caller who may see every lake', async () => {
      const orgless = await dataLakeRepository.create(baseLake({ slug: 'private-orgless', createdByUserId: 'alice' }));
      const restrictToTags = [orgless.datalakeTag];

      expect(
        await dataLakeRepository.countGateExcludedLakes([], [], [], 'bob', {
          restrictToTags,
          callerMaySeeAllLakes: true,
        })
      ).toBe(1);
      expect(await dataLakeRepository.countGateExcludedLakes([], [], [], 'bob', { restrictToTags })).toBe(0);
      expect(await dataLakeRepository.countGateExcludedLakes([], [], undefined, undefined, { restrictToTags })).toBe(0);
    });

    it('takes the account-wide branch for an empty restrictToTags rather than matching nothing', async () => {
      await dataLakeRepository.create(baseLake({ slug: 'gated-in-a', organizationId: 'orgA', requiredUserTag: 'tag' }));

      expect(await dataLakeRepository.countGateExcludedLakes([], [], ['orgA'], 'bob', { restrictToTags: [] })).toBe(1);
    });

    it('splits the named lakes into exactly the set retrieval returns and the set the count reports (parity)', async () => {
      const fixtures = [
        baseLake({ slug: 'own', createdByUserId: 'bob' }),
        baseLake({ slug: 'org-open', organizationId: 'orgA' }),
        baseLake({ slug: 'org-gated', organizationId: 'orgA', requiredUserTag: 'tag' }),
        baseLake({ slug: 'org-entitled', organizationId: 'orgA', requiredEntitlement: 'medlib:pro' }),
        baseLake({ slug: 'public-open', organizationId: 'orgB', isPublic: true }),
        baseLake({ slug: 'public-gated', organizationId: 'orgB', isPublic: true, requiredUserTag: 'tag' }),
        baseLake({ slug: 'other-org', organizationId: 'orgB', createdByUserId: 'alice' }),
        baseLake({ slug: 'private-other', createdByUserId: 'alice' }),
      ];
      const created = await Promise.all(fixtures.map(f => dataLakeRepository.create(f)));
      const tagOf = new Map(created.map(l => [l.slug, l.datalakeTag]));
      const callerArgs = [[], [], ['orgA'], 'bob'] as const;
      const countOf = (slugs: string[]) =>
        dataLakeRepository.countGateExcludedLakes(...callerArgs, {
          restrictToTags: slugs.map(slug => tagOf.get(slug) as string),
          callerMaySeeAllLakes: true,
        });

      const reachable = (await dataLakeRepository.findActiveByUserTagsAndEntitlements(...callerArgs))
        .map(l => l.slug)
        .sort();
      const unreachable = fixtures.map(f => f.slug).filter(slug => !reachable.includes(slug));

      expect(reachable).toEqual(['org-open', 'own', 'public-open']);
      expect(await countOf(reachable)).toBe(0);
      expect(await countOf(unreachable)).toBe(unreachable.length);
      expect(unreachable).toHaveLength(5);
    });

    it('does not count a named lake the caller reaches (own lake, gateless org lake, held tag, user grant)', async () => {
      const own = await dataLakeRepository.create(baseLake({ slug: 'own', createdByUserId: 'bob' }));
      const orgOpen = await dataLakeRepository.create(baseLake({ slug: 'org-open', organizationId: 'orgA' }));
      const tagged = await dataLakeRepository.create(
        baseLake({ slug: 'tagged', organizationId: 'orgA', requiredUserTag: 'medlib' })
      );
      const granted = await dataLakeRepository.create(
        baseLake({ slug: 'granted', organizationId: 'orgB', createdByUserId: 'alice' })
      );

      expect(
        await dataLakeRepository.countGateExcludedLakes(['medlib'], [], ['orgA'], 'bob', {
          grantedLakeIds: [granted.id],
          restrictToTags: [own.datalakeTag, orgOpen.datalakeTag, tagged.datalakeTag, granted.datalakeTag],
        })
      ).toBe(0);
    });

    it('counts a named lake the caller created but no longer owns (superseded)', async () => {
      const transferred = await dataLakeRepository.create(baseLake({ slug: 'transferred', createdByUserId: 'alice' }));

      expect(
        await dataLakeRepository.countGateExcludedLakes([], [], [], 'alice', {
          supersededOwnLakeIds: [transferred.id],
          restrictToTags: [transferred.datalakeTag],
        })
      ).toBe(1);
    });

    it('an ORG grant exempts a named lake only in its own org (multi-org caller)', async () => {
      const inB = await dataLakeRepository.create(
        baseLake({ slug: 'named-in-b', organizationId: 'orgB', createdByUserId: 'alice', requiredUserTag: 'tag' })
      );

      expect(
        await dataLakeRepository.countGateExcludedLakes([], [], ['orgA', 'orgB'], 'bob', {
          orgGrantedLakes: { orgB: [inB.id] },
          restrictToTags: [inB.datalakeTag],
        })
      ).toBe(0);
      expect(
        await dataLakeRepository.countGateExcludedLakes([], [], ['orgA', 'orgB'], 'bob', {
          orgGrantedLakes: { orgA: [inB.id] },
          restrictToTags: [inB.datalakeTag],
        })
      ).toBe(1);
    });

    it('counts a named lake gated only by an entitlement the caller lacks, and not one the caller holds', async () => {
      const gated = await dataLakeRepository.create(
        baseLake({ slug: 'entitled', organizationId: 'orgA', requiredEntitlement: 'medlib:pro' })
      );

      expect(
        await dataLakeRepository.countGateExcludedLakes([], [], ['orgA'], 'bob', {
          restrictToTags: [gated.datalakeTag],
        })
      ).toBe(1);
      expect(
        await dataLakeRepository.countGateExcludedLakes([], ['medlib:pro'], ['orgA'], 'bob', {
          restrictToTags: [gated.datalakeTag],
        })
      ).toBe(0);
    });

    it('does not count a named lake that is not active', async () => {
      const draft = await dataLakeRepository.create(
        baseLake({ slug: 'draft-other', createdByUserId: 'alice', status: 'draft' })
      );

      expect(
        await dataLakeRepository.countGateExcludedLakes([], [], [], 'bob', { restrictToTags: [draft.datalakeTag] })
      ).toBe(0);
    });
  });

  it('never returns a lake document - count only, defense-in-depth stays with the caller', async () => {
    // Not a behavior a TypeScript signature alone proves - the return type is checked here against
    // the actual resolved value, not just declared.
    await dataLakeRepository.create(baseLake({ slug: 'medlib', organizationId: 'orgA', requiredUserTag: 'medlib' }));

    const result = await dataLakeRepository.countGateExcludedLakes([], [], ['orgA'], 'bob');
    expect(typeof result).toBe('number');
  });
});

describe('DataLakeRepository.countCountedCreatedBy', () => {
  setupMongoTest();

  it('counts every lake the user created except those being deleted or already gone', async () => {
    await dataLakeRepository.create(baseLake({ slug: 'draft', createdByUserId: 'alice', status: 'draft' }));
    await dataLakeRepository.create(baseLake({ slug: 'active', createdByUserId: 'alice', status: 'active' }));
    await dataLakeRepository.create(baseLake({ slug: 'archived', createdByUserId: 'alice', status: 'archived' }));
    await dataLakeRepository.create(baseLake({ slug: 'org', createdByUserId: 'alice', organizationId: 'org-1' }));
    for (const status of ['deleting', 'deleted', 'purging'] as const) {
      await dataLakeRepository.create(baseLake({ slug: status, createdByUserId: 'alice', status }));
    }
    await dataLakeRepository.create(baseLake({ slug: 'bobs', createdByUserId: 'bob' }));

    expect(await dataLakeRepository.countCountedCreatedBy('alice')).toBe(4);
    expect(await dataLakeRepository.countCountedCreatedBy('nobody')).toBe(0);
  });

  it('never counts for a blank caller id', async () => {
    await DataLakeModel.collection.insertOne({ ...baseLake({ slug: 'orphan' }), createdByUserId: '' });
    expect(await dataLakeRepository.countCountedCreatedBy('')).toBe(0);
  });
});

describe('DataLakeRepository.findIdsCreatedBy', () => {
  setupMongoTest();

  it('returns the ids of every lake the user created, in any status, and nothing else', async () => {
    // Any status on purpose: it is the candidate set for the owner-arm exclusion, and the archived,
    // deleted and transitional views each query a different one.
    const active = await dataLakeRepository.create(baseLake({ slug: 'active', createdByUserId: 'alice' }));
    const archived = await dataLakeRepository.create(
      baseLake({ slug: 'archived', createdByUserId: 'alice', status: 'archived' })
    );
    await dataLakeRepository.create(baseLake({ slug: 'bobs', createdByUserId: 'bob' }));

    const platform = await dataLakeRepository.create(
      baseLake({ slug: 'platform', createdByUserId: 'alice', ownerKind: 'platform' })
    );

    const found = await dataLakeRepository.findIdsCreatedBy('alice');
    expect(found.map(l => l.id).sort()).toEqual([active.id, archived.id, platform.id].sort());
    expect(found.find(l => l.id === platform.id)?.ownerKind).toBe('platform');
    expect(found.find(l => l.id === active.id)?.ownerKind).toBeUndefined();
    expect(await dataLakeRepository.findIdsCreatedBy('nobody')).toEqual([]);
  });

  it('returns plain id strings, comparable to the ids the rest of the service layer passes around', async () => {
    // The exclusion set is compared against `lake.id` (a string) in the service layer and cast back
    // to `_id` in the query, so an ObjectId leaking out here would break the first and not the second.
    const lake = await dataLakeRepository.create(baseLake({ slug: 'mine', createdByUserId: 'alice' }));
    const ids = await dataLakeRepository.findIdsCreatedBy('alice');

    expect(ids).toEqual([{ id: lake.id }]);
    expect(typeof ids[0].id).toBe('string');
  });

  it('never treats a blank caller id as a creator', async () => {
    // Inserted past the model, because `createdByUserId` is `required` and so rejects '' today. A
    // row like this is what a legacy write or a repair script leaves behind, and without the guard
    // `{ createdByUserId: '' }` is a perfectly good query that hands every one of them to a caller
    // who has no id at all.
    await DataLakeModel.collection.insertOne({ ...baseLake({ slug: 'orphan' }), createdByUserId: '' });

    expect(await dataLakeRepository.findIdsCreatedBy('')).toEqual([]);
  });
});

describe('DataLakeRepository.findAccessible — Private-by-default (HTTP/management path)', () => {
  setupMongoTest();

  const ctx = (over: Partial<AccessContext> = {}): AccessContext => ({
    userId: 'someone',
    isAdmin: false,
    userTags: [],
    organizationIds: [],
    ...over,
  });

  it('a gateless, org-less lake is owner-only — strangers do not see it, the owner and admins do', async () => {
    await dataLakeRepository.create(baseLake({ slug: 'personal', createdByUserId: 'alice' }));

    expect(await dataLakeRepository.findAccessible(ctx({ userId: 'bob' }))).toEqual([]);
    expect((await dataLakeRepository.findAccessible(ctx({ userId: 'alice' }))).map(l => l.slug)).toEqual(['personal']);
    // Admin bypass still sees everything.
    expect((await dataLakeRepository.findAccessible(ctx({ userId: 'bob', isAdmin: true }))).map(l => l.slug)).toEqual([
      'personal',
    ]);
  });

  it('the explicit-grant arm surfaces a lake the caller holds a grant on, even a private one they did not create', async () => {
    // A transferred/delegated lake: alice created it, but bob now holds an owner grant. It is a
    // private (org-less, gateless) lake, so bob reaches it ONLY via the grant arm (#1668).
    const lake = await dataLakeRepository.create(baseLake({ slug: 'transferred', createdByUserId: 'alice' }));

    // Without the grant id, bob (a stranger) sees nothing.
    expect(await dataLakeRepository.findAccessible(ctx({ userId: 'bob' }))).toEqual([]);
    // With bob's granted lake id threaded in, the private lake surfaces for him.
    expect(
      (await dataLakeRepository.findAccessible(ctx({ userId: 'bob' }), { grantedLakeIds: [lake.id] })).map(l => l.slug)
    ).toEqual(['transferred']);
  });

  it('the owner arm stops at creator provenance once ownership has moved off the creator', async () => {
    // Alice creates an org lake, then leaves orgA. The departure
    // hand-off mints an owner grant for a successor and lapses hers, so she is no longer the
    // EFFECTIVE owner (resolveEffectiveOwnerIds) - but `createdByUserId` never changes, which is
    // what kept the row in her list after the by-id gate had started refusing her.
    const lake = await dataLakeRepository.create(
      baseLake({ slug: 'handed-on', createdByUserId: 'alice', organizationId: 'orgA' })
    );
    const departedAlice = ctx({ userId: 'alice', organizationIds: [] });

    // The bug, pinned: with no exclusion set the bare provenance arm still hands her the row, so a
    // caller that forgets to resolve one gets the old behavior rather than a silent pass.
    expect((await dataLakeRepository.findAccessible(departedAlice)).map(l => l.slug)).toEqual(['handed-on']);

    expect(await dataLakeRepository.findAccessible(departedAlice, { supersededOwnLakeIds: [lake.id] })).toEqual([]);
  });

  it('supersession narrows the owner arm alone - every other claim on the same lake survives it', async () => {
    const lake = await dataLakeRepository.create(
      baseLake({ slug: 'handed-on', createdByUserId: 'alice', organizationId: 'orgA' })
    );

    // Demoted, not evicted: `transferLakeOwnership` leaves the prior owner a curator grant, and a
    // curator must keep seeing the lake. The grant arm is an $or sibling, so the exclusion on the
    // owner arm cannot reach it.
    expect(
      (
        await dataLakeRepository.findAccessible(ctx({ userId: 'alice' }), {
          supersededOwnLakeIds: [lake.id],
          grantedLakeIds: [lake.id],
        })
      ).map(l => l.slug)
    ).toEqual(['handed-on']);

    // Still in the org: the org arm carries her, exactly as it carries any other orgA member.
    expect(
      (
        await dataLakeRepository.findAccessible(ctx({ userId: 'alice', organizationIds: ['orgA'] }), {
          supersededOwnLakeIds: [lake.id],
        })
      ).map(l => l.slug)
    ).toEqual(['handed-on']);

    // And it narrows nobody else: the exclusion is ANDed onto `createdByUserId`, so an id in the
    // set that the caller did not create is inert rather than a hole punched in their access.
    expect(
      (
        await dataLakeRepository.findAccessible(ctx({ userId: 'bob', organizationIds: ['orgA'] }), {
          supersededOwnLakeIds: [lake.id],
        })
      ).map(l => l.slug)
    ).toEqual(['handed-on']);
  });

  it('the ORG-grant arm lifts the gate only inside the GRANTING org, for a caller in both orgs', async () => {
    const inA = await dataLakeRepository.create(
      baseLake({ slug: 'gated-in-a', createdByUserId: 'alice', organizationId: 'orgA', requiredUserTag: 'TagBobLacks' })
    );
    const inB = await dataLakeRepository.create(
      baseLake({ slug: 'gated-in-b', createdByUserId: 'alice', organizationId: 'orgB', requiredUserTag: 'TagBobLacks' })
    );
    const personal = await dataLakeRepository.create(baseLake({ slug: 'personal', createdByUserId: 'alice' }));

    const bobInA = ctx({ userId: 'bob', organizationIds: ['orgA'] });
    expect(
      (await dataLakeRepository.findAccessible(bobInA, { orgGrantedLakes: { orgA: [inA.id, inB.id] } })).map(
        l => l.slug
      )
    ).toEqual(['gated-in-a']);

    // Bob in BOTH orgs: the orgA grant still stops at the orgA lake. Membership in orgB is not what
    // the orgA grant entitles him to.
    const bobInBoth = ctx({ userId: 'bob', organizationIds: ['orgA', 'orgB'] });
    expect(
      (await dataLakeRepository.findAccessible(bobInBoth, { orgGrantedLakes: { orgA: [inA.id, inB.id] } })).map(
        l => l.slug
      )
    ).toEqual(['gated-in-a']);

    // An org-less (personal) lake matches no org arm - the same rule the grant writer applies.
    expect(await dataLakeRepository.findAccessible(bobInBoth, { orgGrantedLakes: { orgA: [personal.id] } })).toEqual(
      []
    );

    // Same ids on the USER arm, which is unconstrained by design.
    expect(
      (await dataLakeRepository.findAccessible(bobInA, { grantedLakeIds: [inA.id, inB.id] })).map(l => l.slug).sort()
    ).toEqual(['gated-in-a', 'gated-in-b']);
  });

  it('the ORG-grant arm is dropped in the archived/deleted MANAGEMENT views', async () => {
    // Those views pass includePublic:false because restore/cleanup are owner/admin-only. An org
    // grant carries no role through the reach, so a reader-level one must not surface someone
    // else's lake there.
    const archived = await dataLakeRepository.create(
      baseLake({
        slug: 'archived-in-a',
        createdByUserId: 'alice',
        organizationId: 'orgA',
        requiredUserTag: 'TagBobLacks',
        status: 'archived',
      })
    );
    const bobInA = ctx({ userId: 'bob', organizationIds: ['orgA'] });
    const opts = { statuses: ['archived'] as DataLakeStatus[], orgGrantedLakes: { orgA: [archived.id] } };

    expect(await dataLakeRepository.findAccessible(bobInA, { ...opts, includePublic: false })).toEqual([]);
    // The arm is live in the browse/read view, so this is a view distinction and not a dead arm.
    expect((await dataLakeRepository.findAccessible(bobInA, opts)).map(l => l.slug)).toEqual(['archived-in-a']);
  });

  it('a gateless ORG lake is visible to org members; a tag lake to tag holders; cross-org/non-holders excluded', async () => {
    await dataLakeRepository.create(baseLake({ slug: 'acme', organizationId: 'orgA' }));
    await dataLakeRepository.create(baseLake({ slug: 'shared', requiredUserTag: 'Opti' }));

    // Org-A member (no tag): sees the org lake, not the gated one, not anyone's private lake.
    expect(
      (await dataLakeRepository.findAccessible(ctx({ userId: 'u1', organizationIds: ['orgA'] }))).map(l => l.slug)
    ).toEqual(['acme']);
    // Org-B member holding the tag: the cross-org gated lake only - never org-A's lake.
    expect(
      (
        await dataLakeRepository.findAccessible(ctx({ userId: 'u2', organizationIds: ['orgB'], userTags: ['Opti'] }))
      ).map(l => l.slug)
    ).toEqual(['shared']);
  });

  it('lists org lakes from EVERY org in the membership set', async () => {
    await dataLakeRepository.create(baseLake({ slug: 'a-lake', organizationId: 'org-a' }));
    await dataLakeRepository.create(baseLake({ slug: 'b-lake', organizationId: 'org-b' }));
    await dataLakeRepository.create(baseLake({ slug: 'c-lake', organizationId: 'org-c' }));

    const lakes = await dataLakeRepository.findAccessible(ctx({ organizationIds: ['org-a', 'org-b'] }));

    const names = lakes.map(l => l.slug).sort();
    expect(names).toContain('a-lake');
    expect(names).toContain('b-lake');
    expect(names).not.toContain('c-lake');
  });

  it('Public: an isPublic lake is listed for a stranger in another org; a private one is not', async () => {
    await dataLakeRepository.create(baseLake({ slug: 'pub', isPublic: true, createdByUserId: 'alice' }));
    await dataLakeRepository.create(baseLake({ slug: 'personal', createdByUserId: 'alice' }));

    // A non-owner in a different org gets the public lake but never the org-less private one.
    const res = await dataLakeRepository.findAccessible(ctx({ userId: 'bob', organizationIds: ['orgB'] }));
    expect(res.map(l => l.slug)).toEqual(['pub']);
  });

  it('management view (includePublic:false) drops the public arm: a stranger is excluded, the owner still sees their own', async () => {
    await dataLakeRepository.create(
      baseLake({ slug: 'pubarch', isPublic: true, createdByUserId: 'alice', status: 'archived' })
    );

    // Browse/read view (default includePublic) would surface it to a stranger...
    expect(
      (await dataLakeRepository.findAccessible(ctx({ userId: 'bob' }), { statuses: ['archived'] })).map(l => l.slug)
    ).toEqual(['pubarch']);
    // ...but the management view drops the public arm, so a stranger sees nothing.
    expect(
      await dataLakeRepository.findAccessible(ctx({ userId: 'bob' }), { statuses: ['archived'], includePublic: false })
    ).toEqual([]);
    // The owner still sees their own archived public lake via the owner arm.
    expect(
      (
        await dataLakeRepository.findAccessible(ctx({ userId: 'alice' }), {
          statuses: ['archived'],
          includePublic: false,
        })
      ).map(l => l.slug)
    ).toEqual(['pubarch']);
  });
});

describe('DataLakeRepository.findAccessible — management gate (entitlement-aware any-of)', () => {
  setupMongoTest();

  const ctx = (overrides: Partial<AccessContext> = {}): AccessContext => ({
    userId: 'someone-else',
    isAdmin: false,
    userTags: [],
    organizationIds: [],
    ...overrides,
  });

  it('does NOT leak an entitlement-only lake to a non-owner lacking the key (the both-blank restructure)', async () => {
    // Before the fix, the blank `requiredUserTag` arm returned this lake to EVERYONE. The
    // restructured requirement arm requires BOTH fields blank for the "no restriction" case,
    // so an entitlement-only lake is gated by the key.
    await dataLakeRepository.create(baseLake({ slug: 'ent', requiredEntitlement: 'product:pro' }));

    expect(await dataLakeRepository.findAccessible(ctx({ entitlementKeys: [] }))).toEqual([]);
    expect(await dataLakeRepository.findAccessible(ctx({ entitlementKeys: ['other:pro'] }))).toEqual([]);
    const granted = await dataLakeRepository.findAccessible(ctx({ entitlementKeys: ['product:pro'] }));
    expect(granted.map(l => l.slug)).toEqual(['ent']);
  });

  it('returns a both-fields lake via EITHER the tag OR the entitlement key', async () => {
    await dataLakeRepository.create(
      baseLake({ slug: 'medlib', requiredUserTag: 'medlib', requiredEntitlement: 'medlib:pro' })
    );
    expect((await dataLakeRepository.findAccessible(ctx({ userTags: ['medlib'] }))).map(l => l.slug)).toEqual([
      'medlib',
    ]);
    expect(
      (await dataLakeRepository.findAccessible(ctx({ entitlementKeys: ['medlib:pro'] }))).map(l => l.slug)
    ).toEqual(['medlib']);
    expect(await dataLakeRepository.findAccessible(ctx())).toEqual([]);
  });

  it('owner bypass: the creator sees their own lakes without any tag/key — a private one and a gated one alike', async () => {
    // Private-by-default: an org-less no-restriction lake ('myprivate') is owner-only, NOT
    // world-readable. The owner still sees it (and their gated lake) via the owner bypass.
    await dataLakeRepository.create(baseLake({ slug: 'myprivate', createdByUserId: 'someone-else' }));
    await dataLakeRepository.create(
      baseLake({ slug: 'mine', createdByUserId: 'someone-else', requiredEntitlement: 'product:pro' })
    );
    const res = await dataLakeRepository.findAccessible(ctx());
    expect(res.map(l => l.slug).sort()).toEqual(['mine', 'myprivate']); // both via owner bypass
  });

  it('admin sees all lakes regardless of tag/entitlement/org', async () => {
    await dataLakeRepository.create(baseLake({ slug: 'ent', requiredEntitlement: 'product:pro' }));
    await dataLakeRepository.create(baseLake({ slug: 'orglake', organizationId: 'orgZ', requiredUserTag: 'x' }));
    const res = await dataLakeRepository.findAccessible(ctx({ isAdmin: true }));
    expect(res.map(l => l.slug).sort()).toEqual(['ent', 'orglake']);
  });

  it('org is a hard prerequisite: an entitlement-holder in a DIFFERENT org is excluded', async () => {
    await dataLakeRepository.create(
      baseLake({ slug: 'orgent', organizationId: 'orgA', requiredEntitlement: 'product:pro' })
    );
    // Right org + key -> included.
    expect(
      (
        await dataLakeRepository.findAccessible(ctx({ organizationIds: ['orgA'], entitlementKeys: ['product:pro'] }))
      ).map(l => l.slug)
    ).toEqual(['orgent']);
    // Wrong org even with the key -> excluded (org is not a flat OR with the requirement).
    expect(
      await dataLakeRepository.findAccessible(ctx({ organizationIds: ['orgB'], entitlementKeys: ['product:pro'] }))
    ).toEqual([]);
  });

  it('does not throw on empty entitlementKeys', async () => {
    // Use a tag-gated (non-private) lake the caller holds: private-by-default would hide an
    // org-less no-gate lake, so the empty-keys guard ($in: undefined) is exercised on a lake
    // that is actually visible.
    await dataLakeRepository.create(baseLake({ slug: 'tagged', requiredUserTag: 'team' }));
    await dataLakeRepository.create(baseLake({ slug: 'ent', requiredEntitlement: 'product:pro' }));
    const res = await dataLakeRepository.findAccessible(ctx({ userTags: ['team'], entitlementKeys: [] }));
    expect(res.map(l => l.slug)).toEqual(['tagged']);
  });

  it('DB ↔ in-memory parity: findAccessible agrees with private-by-default + public layered over lakeMatchesAccess', async () => {
    // Lock the management DB pre-filter to the same decision the in-memory logic makes for a
    // non-owner: (isPublic OR not-private) applied on top of the any-of predicate. lakeMatchesAccess
    // alone returns true for a no-requirement lake, so the private-by-default arm must be composed
    // in to mirror findAccessible's `notPrivate`, and the public arm to mirror `publicArm`.
    // 'gateless' is a gateless, org-less (private-by-default) lake despite the innocuous name.
    const fixtures = [
      baseLake({ slug: 'gateless' }),
      baseLake({ slug: 'tagonly', requiredUserTag: 'team' }),
      baseLake({ slug: 'entonly', requiredEntitlement: 'product:pro' }),
      baseLake({ slug: 'both', requiredUserTag: 'team', requiredEntitlement: 'product:pro' }),
      baseLake({ slug: 'publicopen', isPublic: true }),
      baseLake({ slug: 'publicgated', isPublic: true, requiredUserTag: 'team' }),
    ];
    for (const f of fixtures) await dataLakeRepository.create(f);

    // Org-less + no gate = private -> owner-only, so a non-owner never sees it (unless public).
    const isPrivate = (f: (typeof fixtures)[number]) =>
      !f.organizationId && !f.requiredUserTag && !f.requiredEntitlement;

    const cases: AccessContext[] = [
      ctx(),
      ctx({ userTags: ['team'] }),
      ctx({ entitlementKeys: ['product:pro'] }),
      ctx({ userTags: ['team'], entitlementKeys: ['product:pro'] }),
    ];
    for (const c of cases) {
      const fromDb = (await dataLakeRepository.findAccessible(c)).map(l => l.slug).sort();
      const normTags = c.userTags.map(t => t.toLowerCase());
      const normKeys = (c.entitlementKeys ?? []).map(normalizeEntitlementKey);
      // Non-owner mirror: the gate (lakeMatchesAccess) must pass, AND the lake must be reachable
      // either because it is public or because it is not private-by-default. (All fixtures are
      // org-less and ctxs org-less, so the org prerequisite is trivially satisfied here.)
      const fromMemory = fixtures
        .filter(f => lakeMatchesAccess(f, normTags, normKeys) && (!!f.isPublic || !isPrivate(f)))
        .map(f => f.slug)
        .sort();
      expect(fromDb, `ctx=${JSON.stringify(c)}`).toEqual(fromMemory);
    }
  });
});

describe('DataLakeRepository.findPublicLakes — public discover catalog', () => {
  setupMongoTest();

  // A stranger: not the owner ('admin' by baseLake default), no tags, no keys, not an admin.
  const viewer = (overrides: Partial<AccessContext> = {}): AccessContext => ({
    userId: 'stranger',
    isAdmin: false,
    userTags: [],
    organizationIds: [],
    entitlementKeys: [],
    ...overrides,
  });

  // Seed the catalog once per test: a mix that exercises every exclusion rule.
  const seedMixed = async () => {
    await dataLakeRepository.create(baseLake({ slug: 'alpha', name: 'Alpha Lake', isPublic: true }));
    await dataLakeRepository.create(
      baseLake({ slug: 'beta', name: 'Beta Lake', description: 'about widgets', isPublic: true })
    );
    // Excluded: private (not public).
    const privateLake = await dataLakeRepository.create(baseLake({ slug: 'private-lake', createdByUserId: 'alice' }));
    // Excluded for a caller lacking the gate; admitted for one who holds it (see below).
    await dataLakeRepository.create(baseLake({ slug: 'gated', isPublic: true, requiredUserTag: 'Opti' }));
    // Excluded: public but archived (browse is active-only).
    const archivedPub = await dataLakeRepository.create(
      baseLake({ slug: 'archived-pub', isPublic: true, status: 'archived' })
    );
    return { privateLake, archivedPub };
  };

  it('pages by a (name, id) keyset without skipping or repeating same-named lakes', async () => {
    for (const slug of ['dup-a', 'dup-b', 'dup-c']) {
      await dataLakeRepository.create(baseLake({ slug, name: 'Same Name', isPublic: true }));
    }
    await dataLakeRepository.create(baseLake({ slug: 'zulu', name: 'Zulu', isPublic: true }));
    await dataLakeRepository.create(baseLake({ slug: 'aardvark', name: 'Aardvark', isPublic: true }));

    const seen: string[] = [];
    let after: { name: string; id: string } | undefined;
    for (let page = 0; page < 5; page++) {
      const { lakes, total } = await dataLakeRepository.findPublicLakes(viewer(), { limit: 2, after });
      expect(total).toBe(5);
      if (lakes.length === 0) break;
      seen.push(...lakes.map(l => l.slug));
      const last = lakes[lakes.length - 1];
      after = { name: last.name, id: last.id };
    }
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
    expect(seen[0]).toBe('aardvark');
    expect(seen[4]).toBe('zulu');
  });

  it('answers an empty page for a keyset id that is not an ObjectId', async () => {
    await seedMixed();
    const { lakes, total } = await dataLakeRepository.findPublicLakes(viewer(), {
      after: { name: 'Alpha Lake', id: 'not-an-id' },
    });
    expect(lakes).toEqual([]);
    expect(total).toBe(2);
  });

  it('returns only active, public lakes whose gate the caller passes', async () => {
    await seedMixed();
    const { lakes, total } = await dataLakeRepository.findPublicLakes(viewer());
    expect(lakes.map(l => l.slug)).toEqual(['alpha', 'beta']); // sorted by name
    expect(total).toBe(2);
  });

  it('surfaces a gated public lake to a caller who HOLDS the gate (tag or entitlement key)', async () => {
    await seedMixed();
    await dataLakeRepository.create(baseLake({ slug: 'ent-gated', isPublic: true, requiredEntitlement: 'medlib:pro' }));

    const viaTag = await dataLakeRepository.findPublicLakes(viewer({ userTags: ['Opti'] }));
    expect(viaTag.lakes.map(l => l.slug)).toEqual(['alpha', 'beta', 'gated']);
    expect(viaTag.total).toBe(3);

    // Entitlement holder.
    const viaKey = await dataLakeRepository.findPublicLakes(viewer({ entitlementKeys: ['medlib:pro'] }));
    expect(viaKey.lakes.map(l => l.slug)).toEqual(['alpha', 'beta', 'ent-gated']);

    // Holding neither gate leaves both out.
    const neither = await dataLakeRepository.findPublicLakes(viewer({ userTags: ['unrelated'] }));
    expect(neither.lakes.map(l => l.slug)).toEqual(['alpha', 'beta']);
  });

  it('surfaces a gated public lake to its owner and to admins', async () => {
    await seedMixed();

    const owner = await dataLakeRepository.findPublicLakes(viewer({ userId: 'admin' }));
    expect(owner.lakes.map(l => l.slug)).toEqual(['alpha', 'beta', 'gated']);

    // Admin: gate bypassed entirely, but the catalog is still public + active only.
    const admin = await dataLakeRepository.findPublicLakes(viewer({ isAdmin: true }));
    expect(admin.lakes.map(l => l.slug)).toEqual(['alpha', 'beta', 'gated']);
  });

  it('honors an ORG grant on a public lake only inside the GRANTING org', async () => {
    // A public lake is not exempt from its own gate, and an org grant must not be the thing that
    // lifts it for a member of some other org - the same containment findAccessible applies.
    const inB = await dataLakeRepository.create(
      baseLake({ slug: 'pub-gated-in-b', isPublic: true, organizationId: 'orgB', requiredUserTag: 'Opti' })
    );
    const inBoth = viewer({ userId: 'bob', organizationIds: ['orgA', 'orgB'] });

    expect((await dataLakeRepository.findPublicLakes(inBoth, { orgGrantedLakes: { orgA: [inB.id] } })).lakes).toEqual(
      []
    );
    expect(
      (await dataLakeRepository.findPublicLakes(inBoth, { orgGrantedLakes: { orgB: [inB.id] } })).lakes.map(l => l.slug)
    ).toEqual(['pub-gated-in-b']);

    // And the org-less arm of the same rule: no org can be the granting org of a lake that has
    // none, matching the writer's refusal to issue such a row.
    const orgLess = await dataLakeRepository.create(
      baseLake({ slug: 'pub-gated-org-less', isPublic: true, requiredUserTag: 'Opti' })
    );
    expect(
      (await dataLakeRepository.findPublicLakes(inBoth, { orgGrantedLakes: { orgA: [orgLess.id] } })).lakes
    ).toEqual([]);
  });

  it('agrees with findAccessible on which public lakes a caller can see', async () => {
    await seedMixed();
    await dataLakeRepository.create(baseLake({ slug: 'ent-gated', isPublic: true, requiredEntitlement: 'medlib:pro' }));
    // Org-scoped AND gated: findAccessible can reach this one by its org arm as well as its
    // public arm, so it is the case that would expose a divergence if either filter's org
    // handling drifted. Seeded here only, so the slug-by-slug tests above stay as written.
    const orgGated = await dataLakeRepository.create(
      baseLake({ slug: 'org-gated-pub', isPublic: true, organizationId: 'orgB', requiredUserTag: 'Opti' })
    );

    // Grant arm: both filters must honor an explicit grant, so a transferred/delegated owner
    // discovers the lake they can already open. Resolved by the caller in the real paths
    // (grantedLakeReachFor); passed directly here to keep this test at the repo boundary.
    const grantee = { userId: 'grantee', grantedLakeIds: [orgGated.id] };

    const cases: { ctx: AccessContext; grantedLakeIds?: string[] }[] = [
      { ctx: viewer() },
      { ctx: viewer({ userTags: ['Opti'] }) },
      { ctx: viewer({ entitlementKeys: ['medlib:pro'] }) },
      { ctx: viewer({ userTags: ['Opti'], entitlementKeys: ['medlib:pro'] }) },
      { ctx: viewer({ userTags: ['unrelated'], entitlementKeys: ['unrelated:key'] }) },
      { ctx: viewer({ userId: 'admin' }) },
      { ctx: viewer({ isAdmin: true }) },
      { ctx: viewer({ organizationIds: ['orgB'] }) },
      { ctx: viewer({ organizationIds: ['orgB'], userTags: ['Opti'] }) },
      { ctx: viewer({ userId: grantee.userId }), grantedLakeIds: grantee.grantedLakeIds },
    ];

    for (const { ctx, grantedLakeIds } of cases) {
      const discovered = (await dataLakeRepository.findPublicLakes(ctx, { grantedLakeIds })).lakes
        .map(l => l.slug)
        .sort();
      // What findAccessible grants this caller, restricted to the catalog's own scope
      // (public + active). Anything the caller can access there must be discoverable.
      const accessible = (await dataLakeRepository.findAccessible(ctx, { statuses: ['active'], grantedLakeIds }))
        .filter(l => l.isPublic)
        .map(l => l.slug)
        .sort();
      expect(discovered, `ctx=${JSON.stringify({ ...ctx, grantedLakeIds })}`).toEqual(accessible);
    }
  });

  it('surfaces a public lake the caller holds an explicit grant on, gate or no gate', async () => {
    const { privateLake, archivedPub } = await seedMixed();
    const gated = (await dataLakeRepository.findPublicLakes(viewer({ isAdmin: true }))).lakes.find(
      l => l.slug === 'gated'
    )!;

    const withGrant = await dataLakeRepository.findPublicLakes(viewer(), { grantedLakeIds: [gated.id] });
    expect(withGrant.lakes.map(l => l.slug)).toEqual(['alpha', 'beta', 'gated']);
    expect(withGrant.total).toBe(3);

    // The grant arm is nested inside the reach $or, so it can widen the gate but never the
    // public/active restriction: granting a real private lake and a real archived one must
    // still leave the catalog untouched.
    const unrelated = await dataLakeRepository.findPublicLakes(viewer(), {
      grantedLakeIds: [privateLake.id, archivedPub.id, 'deadbeefdeadbeefdeadbeef'],
    });
    expect(unrelated.lakes.map(l => l.slug)).toEqual(['alpha', 'beta']);
  });

  it('admits a public lake as soon as its first member file activates it (#1342)', async () => {
    // The coupling the bug lived in: every lake is created in 'draft', and this catalog is the
    // only place the persisted fileCount is rendered, so a lake that never activates is one no
    // user can reach. Pins the value the transition writes against the value this query wants.
    const created = await dataLakeRepository.create(
      baseLake({ slug: 'brand-new', name: 'Brand New', isPublic: true, status: 'draft' })
    );
    expect((await dataLakeRepository.findPublicLakes(viewer())).lakes).toEqual([]);

    await dataLakeRepository.activateIfDraft(created.id);

    expect((await dataLakeRepository.findPublicLakes(viewer())).lakes.map(l => l.slug)).toEqual(['brand-new']);
  });

  it('search matches name OR description, case-insensitively', async () => {
    await seedMixed();
    expect((await dataLakeRepository.findPublicLakes(viewer(), { search: 'alpha' })).lakes.map(l => l.slug)).toEqual([
      'alpha',
    ]);
    // "widgets" only appears in beta's description.
    expect((await dataLakeRepository.findPublicLakes(viewer(), { search: 'WIDGETS' })).lakes.map(l => l.slug)).toEqual([
      'beta',
    ]);
    expect((await dataLakeRepository.findPublicLakes(viewer(), { search: 'lake' })).total).toBe(2);
  });

  it('paginates with limit/offset while total stays the full count', async () => {
    await seedMixed();
    const page1 = await dataLakeRepository.findPublicLakes(viewer(), { limit: 1, offset: 0 });
    expect(page1.lakes.map(l => l.slug)).toEqual(['alpha']);
    expect(page1.total).toBe(2);
    const page2 = await dataLakeRepository.findPublicLakes(viewer(), { limit: 1, offset: 1 });
    expect(page2.lakes.map(l => l.slug)).toEqual(['beta']);
    expect(page2.total).toBe(2);
  });

  it('paginates deterministically across same-named lakes (no dup/skip between pages)', async () => {
    // Same name on every lake -> name alone is not a total order; the _id tiebreaker is what
    // keeps skip/limit pages disjoint and complete.
    for (const slug of ['s1', 's2', 's3', 's4']) {
      await dataLakeRepository.create(baseLake({ slug, name: 'Same', isPublic: true }));
    }
    const seen: string[] = [];
    for (let offset = 0; offset < 4; offset += 2) {
      const { lakes } = await dataLakeRepository.findPublicLakes(viewer(), { limit: 2, offset });
      seen.push(...lakes.map(l => l.slug));
    }
    // All four returned exactly once across the two pages - no overlap, nothing missed.
    expect(seen.length).toBe(4);
    expect(new Set(seen).size).toBe(4);
    expect([...seen].sort()).toEqual(['s1', 's2', 's3', 's4']);
  });

  it('treats a regex-metacharacter search as a literal (no injection)', async () => {
    await dataLakeRepository.create(baseLake({ slug: 'dotstar', name: 'a.b', isPublic: true }));
    await dataLakeRepository.create(baseLake({ slug: 'plain', name: 'axb', isPublic: true }));
    // ".*" must match the literal "a.b" name, not act as a wildcard matching "axb".
    const { lakes } = await dataLakeRepository.findPublicLakes(viewer(), { search: 'a.b' });
    expect(lakes.map(l => l.slug)).toEqual(['dotstar']);
  });

  it('exposes the Load more boundary end to end at the real page size (>24 public lakes)', async () => {
    // The QA gap this closes (issue #989 item 3): preview had only 2 public lakes, so the 24-item
    // page threshold (the client's PUBLIC_LAKES_PAGE_SIZE, mirrored by this repo's default limit)
    // never tripped and Load more could not be exercised. Seed just past it and drive the two
    // pages the UI would, asserting every observable the button's presence keys off.
    const PAGE = 24;
    const TOTAL = PAGE + 1; // one past a full page, so page two holds exactly the remainder.
    for (let i = 0; i < TOTAL; i++) {
      const n = String(i).padStart(2, '0'); // zero-padded so name-sort matches seed order
      await dataLakeRepository.create(baseLake({ slug: `lake-${n}`, name: `Lake ${n}`, isPublic: true }));
    }

    // Page 1 uses the repo default limit (24) - the same fixed size the client requests.
    const page1 = await dataLakeRepository.findPublicLakes(viewer());
    expect(page1.lakes).toHaveLength(PAGE);
    expect(page1.total).toBe(TOTAL);
    // loaded (24) < total (25) -> the client renders Load more.
    expect(page1.lakes.length).toBeLessThan(page1.total);

    // Page 2 at offset = how many are already loaded (what getNextPageParam feeds back).
    const page2 = await dataLakeRepository.findPublicLakes(viewer(), { offset: page1.lakes.length });
    expect(page2.lakes).toHaveLength(TOTAL - PAGE); // the single remainder
    expect(page2.total).toBe(TOTAL); // "Showing X of Y" - Y stays the full count across pages
    // loaded (25) == total (25) -> Load more disappears.
    expect(page1.lakes.length + page2.lakes.length).toBe(TOTAL);

    // The two pages together cover every lake exactly once - nothing duplicated or skipped across
    // the page boundary (the name+_id total order is what guarantees this).
    const seen = [...page1.lakes, ...page2.lakes].map(l => l.slug);
    expect(new Set(seen).size).toBe(TOTAL);
  });
});

describe('DataLakeRepository — slug is unique per org', () => {
  setupMongoTest();

  // cleanupTestDB drops the whole DB before each test, so (re)build the model's indexes
  // (including the { organizationId, slug } unique index) before asserting the constraint.
  beforeEach(async () => {
    await DataLakeModel.ensureIndexes();
  });

  it('rejects a second lake with the same slug in the same org', async () => {
    // Distinct datalakeTags so the rejection is attributable to the (organizationId, slug)
    // index, not the separate unique index on datalakeTag. Distinct creators for the same
    // reason against the (createdByUserId, fileTagPrefix) index tested separately below -
    // baseLake defaults fileTagPrefix off the slug, and same-slug-same-creator would otherwise
    // also collide there.
    await dataLakeRepository.create(
      baseLake({ slug: 'dupe', organizationId: 'orgA', createdByUserId: 'ownerA', datalakeTag: 'datalake:orgA:dupe-1' })
    );
    await expect(
      dataLakeRepository.create(
        baseLake({
          slug: 'dupe',
          organizationId: 'orgA',
          createdByUserId: 'ownerB',
          datalakeTag: 'datalake:orgA:dupe-2',
        })
      )
    ).rejects.toThrow();
  });

  it('allows the same slug in different orgs (unique per org, not global)', async () => {
    // Distinct creators so this is attributable to the (organizationId, slug) index alone -
    // baseLake defaults fileTagPrefix off the slug, and same-slug would otherwise also collide
    // on the (createdByUserId, fileTagPrefix) index tested separately below.
    await dataLakeRepository.create(
      baseLake({
        slug: 'shared',
        organizationId: 'orgA',
        createdByUserId: 'ownerA',
        datalakeTag: 'datalake:orgA:shared',
      })
    );
    await expect(
      dataLakeRepository.create(
        baseLake({
          slug: 'shared',
          organizationId: 'orgB',
          createdByUserId: 'ownerB',
          datalakeTag: 'datalake:orgB:shared',
        })
      )
    ).resolves.toBeDefined();
  });
});

describe('DataLakeRepository.findBySlug', () => {
  setupMongoTest();

  it('resolves the lexicographically-lowest organizationId when two own orgs share a slug (N5)', async () => {
    // Both lakes are equally "own-org" for this caller; the sort makes the tie-break
    // deterministic rather than document-order-dependent. Input order is deliberately
    // reversed from the expected winner so a naive "first in organizationIds" bug would fail.
    await dataLakeRepository.create(
      baseLake({
        slug: 'shared-slug',
        organizationId: 'org-a',
        createdByUserId: 'ownerA',
        datalakeTag: 'datalake:org-a:shared-slug',
      })
    );
    await dataLakeRepository.create(
      baseLake({
        slug: 'shared-slug',
        organizationId: 'org-b',
        createdByUserId: 'ownerB',
        datalakeTag: 'datalake:org-b:shared-slug',
      })
    );

    const resolved = await dataLakeRepository.findBySlug('shared-slug', ['org-b', 'org-a']);
    expect(resolved?.organizationId).toBe('org-a');
  });

  // #2425 review: null and '' are both stored as "org-less" but are distinct index keys, so two
  // org-less lakes CAN share a slug - this had no tie-break at all before this fix.
  it('resolves org-less lakes deterministically when organizationId is null vs empty string', async () => {
    await dataLakeRepository.create(baseLake({ slug: 'orgless-tie', organizationId: '', createdByUserId: 'someone' }));
    await dataLakeRepository.create(baseLake({ slug: 'orgless-tie', createdByUserId: 'someone-else' }));

    const resolved = await dataLakeRepository.findBySlug('orgless-tie');

    // Both are legitimately org-less; the assertion is determinism (same winner every call),
    // not which one - repeat to catch a naive unsorted `$in` returning either at random.
    for (let i = 0; i < 3; i++) {
      expect((await dataLakeRepository.findBySlug('orgless-tie'))?.createdByUserId).toBe(resolved?.createdByUserId);
    }
  });
});

describe('DataLakeRepository.findBySlugAmongIds', () => {
  setupMongoTest();

  // #2425: a lake scoped to an org the caller does NOT belong to is invisible to `findBySlug`'s
  // own-org and org-less arms. A real owner/curator grant on it (e.g. after a cross-org
  // transferLakeOwnership) is still legitimate access, so `assertLakeAccess` resolves the
  // caller's granted lake ids itself and retries here, with this method taking the id set as an
  // already-resolved argument rather than a thunk (#2425 review - keeps the "when to pay for the
  // extra grants query" decision in the service layer, not hidden inside this repository method).
  it('resolves a foreign-org lake by slug when the given id set includes it', async () => {
    const created = await dataLakeRepository.create(
      baseLake({ slug: 'foreign-org-lake', organizationId: 'org-a', createdByUserId: 'org-a-owner' })
    );

    const resolved = await dataLakeRepository.findBySlugAmongIds('foreign-org-lake', [created.id]);

    expect(resolved?.id).toBe(created.id);
  });

  it('returns null when the given id set is empty - no enumeration widening', async () => {
    await dataLakeRepository.create(
      baseLake({ slug: 'foreign-org-lake-2', organizationId: 'org-a', createdByUserId: 'org-a-owner' })
    );

    const resolved = await dataLakeRepository.findBySlugAmongIds('foreign-org-lake-2', []);

    expect(resolved).toBeNull();
  });

  it('returns null when no id in the given set matches the slug - no enumeration widening', async () => {
    await dataLakeRepository.create(
      baseLake({ slug: 'foreign-org-lake-3', organizationId: 'org-a', createdByUserId: 'org-a-owner' })
    );

    const resolved = await dataLakeRepository.findBySlugAmongIds('foreign-org-lake-3', [
      new mongoose.Types.ObjectId().toString(),
    ]);

    expect(resolved).toBeNull();
  });

  it('resolves the lowest lake id when two granted lakes across different orgs share a slug', async () => {
    // Mirrors the own-org arm's N5 test above: input order deliberately reversed from the
    // expected winner so a naive "first in ids" bug (rather than the sort) would fail.
    const second = await dataLakeRepository.create(
      baseLake({ slug: 'shared-grant-slug', organizationId: 'org-b', createdByUserId: 'org-b-owner' })
    );
    const first = await dataLakeRepository.create(
      baseLake({ slug: 'shared-grant-slug', organizationId: 'org-a', createdByUserId: 'org-a-owner' })
    );
    const [lower, higher] = [first.id, second.id].sort();

    const resolved = await dataLakeRepository.findBySlugAmongIds('shared-grant-slug', [second.id, first.id]);

    expect(resolved?.id).toBe(lower);
    expect(resolved?.id).not.toBe(higher);
  });
});

describe('DataLakeRepository - fileTagPrefix is unique per creator (DB backstop)', () => {
  setupMongoTest();

  // cleanupTestDB drops the whole DB before each test, so (re)build the model's indexes
  // (including the { createdByUserId, fileTagPrefix } unique index) before asserting the
  // constraint.
  beforeEach(async () => {
    await DataLakeModel.ensureIndexes();
  });

  it('rejects a second lake with the same prefix for the same creator, regardless of org', async () => {
    await dataLakeRepository.create(
      baseLake({ slug: 'first', fileTagPrefix: 'acme:', createdByUserId: 'owner', datalakeTag: 'datalake:first' })
    );
    await expect(
      dataLakeRepository.create(
        baseLake({
          slug: 'second',
          fileTagPrefix: 'acme:',
          createdByUserId: 'owner',
          organizationId: 'orgA',
          datalakeTag: 'datalake:orgA:second',
        })
      )
    ).rejects.toThrow();
  });

  it('allows the same prefix for different creators in the same org (org-scope collisions stay app-level only)', async () => {
    await dataLakeRepository.create(
      baseLake({
        slug: 'first',
        fileTagPrefix: 'acme:',
        createdByUserId: 'ownerA',
        organizationId: 'orgA',
        datalakeTag: 'datalake:orgA:first',
      })
    );
    await expect(
      dataLakeRepository.create(
        baseLake({
          slug: 'second',
          fileTagPrefix: 'acme:',
          createdByUserId: 'ownerB',
          organizationId: 'orgA',
          datalakeTag: 'datalake:orgA:second',
        })
      )
    ).resolves.toBeDefined();
  });

  it('allows the same prefix for different creators who are both org-less (personal lakes)', async () => {
    await dataLakeRepository.create(
      baseLake({ slug: 'first', fileTagPrefix: 'acme:', createdByUserId: 'ownerA', datalakeTag: 'datalake:first' })
    );
    await expect(
      dataLakeRepository.create(
        baseLake({ slug: 'second', fileTagPrefix: 'acme:', createdByUserId: 'ownerB', datalakeTag: 'datalake:second' })
      )
    ).resolves.toBeDefined();
  });

  it('allows a nested (not exact-equal) prefix for the same creator - nesting stays app-level only', async () => {
    await dataLakeRepository.create(
      baseLake({ slug: 'outer', fileTagPrefix: 'acme:', createdByUserId: 'owner', datalakeTag: 'datalake:outer' })
    );
    await expect(
      dataLakeRepository.create(
        baseLake({ slug: 'inner', fileTagPrefix: 'acme:hr:', createdByUserId: 'owner', datalakeTag: 'datalake:inner' })
      )
    ).resolves.toBeDefined();
  });
});

describe('DataLakeRepository - lake-memory extraction lease + continuation cursor (#1501)', () => {
  setupMongoTest();

  const makeLake = () => dataLakeRepository.create(baseLake({ slug: 'mem-lake' }));

  it('claims the lease when free, blocks a fresh concurrent claim, and frees it on release', async () => {
    const lake = await makeLake();
    const t1 = new Date('2026-01-01T00:00:00Z');
    const staleBefore1 = new Date(t1.getTime() - 15 * 60_000);
    expect(await dataLakeRepository.claimLakeMemoryExtraction(lake.id, t1, staleBefore1)).toBe(true);

    // A run a minute later sees a FRESH stamp (not older than its staleBefore) and loses.
    const t2 = new Date('2026-01-01T00:01:00Z');
    const staleBefore2 = new Date(t2.getTime() - 15 * 60_000);
    expect(await dataLakeRepository.claimLakeMemoryExtraction(lake.id, t2, staleBefore2)).toBe(false);

    // The holder releases and the lease is claimable again.
    await dataLakeRepository.releaseLakeMemoryExtraction(lake.id, t1);
    expect((await dataLakeRepository.findById(lake.id))?.lakeMemoryExtractionAt ?? null).toBeNull();
    expect(await dataLakeRepository.claimLakeMemoryExtraction(lake.id, t2, staleBefore2)).toBe(true);
  });

  it('reclaims a lease whose stamp has aged past the window (crashed run, no reconciler)', async () => {
    const lake = await makeLake();
    await DataLakeModel.updateOne(
      { _id: lake.id },
      { $set: { lakeMemoryExtractionAt: new Date('2026-01-01T00:00:00Z') } }
    );

    const now = new Date('2026-01-01T01:00:00Z'); // an hour later - well past the 15-minute lease
    const staleBefore = new Date(now.getTime() - 15 * 60_000);
    expect(await dataLakeRepository.claimLakeMemoryExtraction(lake.id, now, staleBefore)).toBe(true);
  });

  it('release is a compare-and-clear: a late finish does not clear a newer run lease', async () => {
    const lake = await makeLake();
    const mine = new Date('2026-01-01T00:00:00Z');
    // A stale takeover has since replaced my stamp with a newer one.
    const newer = new Date('2026-01-01T00:30:00Z');
    await DataLakeModel.updateOne({ _id: lake.id }, { $set: { lakeMemoryExtractionAt: newer } });

    await dataLakeRepository.releaseLakeMemoryExtraction(lake.id, mine);
    const after = await dataLakeRepository.findById(lake.id);
    expect(after?.lakeMemoryExtractionAt?.getTime()).toBe(newer.getTime());
  });

  it('persists and clears the continuation cursor', async () => {
    const lake = await makeLake();
    await dataLakeRepository.setLakeMemoryCursor(lake.id, 'doc-42');
    expect((await dataLakeRepository.findById(lake.id))?.lakeMemoryCursor).toBe('doc-42');

    await dataLakeRepository.setLakeMemoryCursor(lake.id, null);
    expect((await dataLakeRepository.findById(lake.id))?.lakeMemoryCursor ?? null).toBeNull();
  });

  describe('fence-guarded cursor write', () => {
    it('advances the cursor while the fence still matches the snapshot', async () => {
      const lake = await makeLake();
      expect(await dataLakeRepository.setLakeMemoryCursorIfFenceUnmoved(lake.id, 'doc-42', null)).toBe(true);
      expect((await dataLakeRepository.findById(lake.id))?.lakeMemoryCursor).toBe('doc-42');
    });

    it('refuses the write once a purge has moved the fence', async () => {
      // The race the guard exists for: the extraction snapshotted an unpurged fence, a purge landed and
      // cleared the cursor, and the unguarded write would reinstate it - sending the next build past
      // documents whose beliefs the purge destroyed.
      const lake = await makeLake();
      await dataLakeRepository.stampLakeMemoryPurge(lake.id, new Date('2026-03-01T00:00:00Z'));

      expect(await dataLakeRepository.setLakeMemoryCursorIfFenceUnmoved(lake.id, 'doc-42', null)).toBe(false);
      expect((await dataLakeRepository.findById(lake.id))?.lakeMemoryCursor ?? null).toBeNull();
    });

    it('accepts the write when the snapshot carries the SAME earlier purge', async () => {
      // A lake purged before the run started is a normal build, not a race. Comparing against a
      // hardcoded null instead of the snapshot would lock out exactly these lakes.
      const lake = await makeLake();
      const purgedAt = new Date('2026-03-01T00:00:00Z');
      await dataLakeRepository.stampLakeMemoryPurge(lake.id, purgedAt);

      expect(await dataLakeRepository.setLakeMemoryCursorIfFenceUnmoved(lake.id, 'doc-42', purgedAt)).toBe(true);
      expect((await dataLakeRepository.findById(lake.id))?.lakeMemoryCursor).toBe('doc-42');
    });

    it('reports false for a lake that no longer exists', async () => {
      expect(
        await dataLakeRepository.setLakeMemoryCursorIfFenceUnmoved(new mongoose.Types.ObjectId().toString(), 'd', null)
      ).toBe(false);
    });

    it('reports true when re-writing the cursor value it already holds', async () => {
      // `matchedCount`, not `modifiedCount`: mongo may elide a self-valued $set, so a modified-count
      // guard would report a lost race on a write that in fact succeeded.
      const lake = await makeLake();
      await dataLakeRepository.setLakeMemoryCursor(lake.id, 'doc-42');
      expect(await dataLakeRepository.setLakeMemoryCursorIfFenceUnmoved(lake.id, 'doc-42', null)).toBe(true);
    });
  });

  describe('purge fence', () => {
    it('stamps the fence and clears the continuation cursor in one write', async () => {
      // Both halves matter: the stamp stops an in-flight run, and the cleared cursor is what makes
      // the NEXT build start from the beginning instead of resuming past documents whose facts the
      // purge destroyed.
      const lake = await makeLake();
      await dataLakeRepository.setLakeMemoryCursor(lake.id, 'doc-42');

      const at = new Date('2026-03-01T00:00:00Z');
      await dataLakeRepository.stampLakeMemoryPurge(lake.id, at);

      const after = await dataLakeRepository.findById(lake.id);
      expect(after?.lakeMemoryPurgedAt?.getTime()).toBe(at.getTime());
      expect(after?.lakeMemoryCursor ?? null).toBeNull();
    });

    it('moves the fence forward on a later purge', async () => {
      const lake = await makeLake();
      const first = new Date('2026-03-01T00:00:00Z');
      const second = new Date('2026-03-02T00:00:00Z');
      await dataLakeRepository.stampLakeMemoryPurge(lake.id, first);
      await dataLakeRepository.stampLakeMemoryPurge(lake.id, second);

      expect((await dataLakeRepository.findById(lake.id))?.lakeMemoryPurgedAt?.getTime()).toBe(second.getTime());
    });

    it('never moves the fence backwards, so a late write cannot undo a newer purge', async () => {
      // The write is `$max`, not `$set`. Two purges racing on one lake would otherwise let the later
      // WRITE land the earlier TIMESTAMP, and the field is the honest answer to "when was this last
      // purged". The cursor clear is unconditional either way - it is not part of the comparison.
      const lake = await makeLake();
      const newer = new Date('2026-03-02T00:00:00Z');
      const older = new Date('2026-03-01T00:00:00Z');
      await dataLakeRepository.stampLakeMemoryPurge(lake.id, newer);
      await dataLakeRepository.setLakeMemoryCursor(lake.id, 'doc-7');

      await dataLakeRepository.stampLakeMemoryPurge(lake.id, older);

      const after = await dataLakeRepository.findById(lake.id);
      expect(after?.lakeMemoryPurgedAt?.getTime()).toBe(newer.getTime());
      expect(after?.lakeMemoryCursor ?? null).toBeNull();
    });

    it('reads back a never-purged lake as existing with no stamp', async () => {
      const lake = await makeLake();
      expect(await dataLakeRepository.getLakeMemoryFence(lake.id)).toEqual({ exists: true, purgedAt: null });
    });

    it('reports a deleted lake as absent, which the extractor treats as a purge', async () => {
      // A vanished document and a never-purged one both have no stamp, and they mean opposite things
      // to a running extraction: the deletion sweep shreds the profile before it deletes the record,
      // so `exists: false` has to stop the run rather than read as "nothing has happened".
      const lake = await makeLake();
      await dataLakeRepository.delete(lake.id);
      expect(await dataLakeRepository.getLakeMemoryFence(lake.id)).toEqual({ exists: false, purgedAt: null });
    });

    it('reports a fence read for an id that never existed as absent, not a throw', async () => {
      const gone = new mongoose.Types.ObjectId().toString();
      expect(await dataLakeRepository.getLakeMemoryFence(gone)).toEqual({ exists: false, purgedAt: null });
    });
  });
});

describe('DataLakeBatchRepository - taxonomyBilling', () => {
  setupMongoTest();

  it.each(['orgB', null])('persists payer %s through the taxonomy claim and list projection', async organizationId => {
    const taxonomyBilling = { organizationId, apiKeyId: 'key1', source: 'cli' as const };
    const batch = await dataLakeBatchRepository.create({
      dataLakeId: 'lake1',
      userId: 'u1',
      wantsTaxonomy: true,
      taxonomyBilling,
    });

    const claimed = await dataLakeBatchRepository.setTaxonomyStatusIfActive(batch.id, ['none'], 'queued');
    expect(claimed?.taxonomyBilling).toMatchObject(taxonomyBilling);
    const listed = await dataLakeBatchRepository.findActiveByUserId('u1');
    expect(listed.find(item => item.id === batch.id)?.taxonomyBilling).toMatchObject(taxonomyBilling);
  });

  it('leaves legacy batches without a billing snapshot for the legacy owner fallback', async () => {
    const batch = await dataLakeBatchRepository.create({ dataLakeId: 'lake1', userId: 'u1' });
    expect(batch.taxonomyBilling).toBeUndefined();
  });
});

describe('DataLakeBatchRepository.markTerminalIfActive — completionReason', () => {
  setupMongoTest();

  const activeBatch = () => dataLakeBatchRepository.create({ dataLakeId: 'lake1', userId: 'u1' });

  it('persists completionReason when the reconciler forces a terminal transition', async () => {
    const batch = await activeBatch();
    const forced = await dataLakeBatchRepository.markTerminalIfActive(batch.id, 'completed_with_errors', 'reconciler');
    expect(forced?.status).toBe('completed_with_errors');
    expect(forced?.completionReason).toBe('reconciler');
  });

  it('leaves completionReason unset on a normal (reasonless) terminal transition', async () => {
    const batch = await activeBatch();
    const finalized = await dataLakeBatchRepository.markTerminalIfActive(batch.id, 'completed');
    expect(finalized?.status).toBe('completed');
    expect(finalized?.completionReason).toBeUndefined();
  });
});

describe('DataLakeBatchRepository.claimUploadHistory - one upload History row per batch', () => {
  setupMongoTest();

  it('lets exactly one caller claim, and a reopen does not release the claim', async () => {
    const batch = await dataLakeBatchRepository.create({
      dataLakeId: 'lake1',
      userId: 'u1',
      files: [{ fabFileId: 'f1', fileName: 'a.txt', status: 'failed', error: 'enqueue: boom' }],
    });
    await dataLakeBatchRepository.markTerminalIfActive(batch.id, 'completed_with_errors');
    expect(await dataLakeBatchRepository.claimUploadHistory(batch.id)).toBe(true);
    expect(await dataLakeBatchRepository.claimUploadHistory(batch.id)).toBe(false);

    const reopened = await dataLakeBatchRepository.reopenFinalizedWithErrors(batch.id, {
      fabFileId: 'f1',
      errorPrefix: 'enqueue:',
    });
    expect(reopened?.status).toBe('processing');
    await dataLakeBatchRepository.markTerminalIfActive(batch.id, 'completed');
    expect(await dataLakeBatchRepository.claimUploadHistory(batch.id)).toBe(false);
  });
});

describe('DataLakeBatchRepository.setStatusIfActive - guarded non-terminal transition', () => {
  setupMongoTest();

  const activeBatch = () => dataLakeBatchRepository.create({ dataLakeId: 'lake1', userId: 'u1' });

  it('moves a non-terminal batch to the requested in-flight status', async () => {
    const batch = await activeBatch();
    const moved = await dataLakeBatchRepository.setStatusIfActive(batch.id, 'processing');
    expect(moved?.status).toBe('processing');
  });

  it('is a no-op on a terminal batch, so a client flip cannot resurrect a finalized one', async () => {
    const batch = await activeBatch();
    await dataLakeBatchRepository.markTerminalIfActive(batch.id, 'completed_with_errors');

    const moved = await dataLakeBatchRepository.setStatusIfActive(batch.id, 'processing');
    expect(moved).toBeNull();
    // The terminal status is untouched - no revival to 'processing'.
    const fresh = await dataLakeBatchRepository.findById(batch.id);
    expect(fresh?.status).toBe('completed_with_errors');
  });
});

describe('DataLakeBatchRepository.updateIfActive - guarded multi-field transition (#2089)', () => {
  setupMongoTest();

  const activeBatch = () => dataLakeBatchRepository.create({ dataLakeId: 'lake1', userId: 'u1' });

  it('applies status and the failure tallies together on a non-terminal batch', async () => {
    const batch = await activeBatch();
    const moved = await dataLakeBatchRepository.updateIfActive(batch.id, {
      status: 'completed_with_errors',
      failedFiles: 2,
      failedFileNames: ['a.pdf', 'b.pdf'],
    });
    expect(moved?.status).toBe('completed_with_errors');
    expect(moved?.failedFiles).toBe(2);
    expect(moved?.failedFileNames).toEqual(['a.pdf', 'b.pdf']);
  });

  it('is a no-op on a terminal batch, so a PUT cannot write a settled one back to in-flight', async () => {
    // The resurrection the PUT route allowed before it was guarded: the batch would reappear in
    // findActiveByUserId and reconcileStuckBatches would later force-fail a batch that succeeded.
    const batch = await activeBatch();
    await dataLakeBatchRepository.markTerminalIfActive(batch.id, 'completed');

    const moved = await dataLakeBatchRepository.updateIfActive(batch.id, { status: 'uploading' });
    expect(moved).toBeNull();
    const fresh = await dataLakeBatchRepository.findById(batch.id);
    expect(fresh?.status).toBe('completed');
  });

  it('refuses the whole write when it loses, not just the status', async () => {
    // The fields ride one atomic $set, so a lost claim must leave the tallies alone too - a partial
    // apply would report failures against a batch this caller never actually moved.
    const batch = await activeBatch();
    await dataLakeBatchRepository.markTerminalIfActive(batch.id, 'completed');

    await dataLakeBatchRepository.updateIfActive(batch.id, { status: 'uploading', failedFiles: 7 });
    const fresh = await dataLakeBatchRepository.findById(batch.id);
    expect(fresh?.failedFiles).toBe(0);
  });
});

describe('DataLakeBatchRepository.setTotalFilesIfActive - re-plan plus the write-off (#2394)', () => {
  setupMongoTest();

  const activeBatch = () =>
    dataLakeBatchRepository.create({ dataLakeId: 'lake1', userId: 'u1', totalFiles: 500 } as never);

  // The field has to exist in BOTH the entity type and the Mongoose schema or the $set is dropped on
  // write with no error, leaving the narrowed total behind and nothing recording what it wrote off.
  // Asserting on a re-read, not the returned doc, is the point: only the re-read proves it persisted.
  it('persists the deferred count alongside the narrowed total', async () => {
    const batch = await activeBatch();

    const settled = await dataLakeBatchRepository.setTotalFilesIfActive(batch.id, 3, 497);
    expect(settled?.totalFiles).toBe(3);

    const fresh = await dataLakeBatchRepository.findById(batch.id);
    expect(fresh?.totalFiles).toBe(3);
    expect(fresh?.deferredFiles).toBe(497);
  });

  // The mid-chain RAISE omits the argument, and must not stamp a zero over a count a settle wrote (or,
  // symmetrically, claim a write-off it did not make).
  it('leaves the deferred count untouched when the caller omits it', async () => {
    const batch = await activeBatch();
    await dataLakeBatchRepository.setTotalFilesIfActive(batch.id, 3, 497);

    await dataLakeBatchRepository.setTotalFilesIfActive(batch.id, 600);

    const fresh = await dataLakeBatchRepository.findById(batch.id);
    expect(fresh?.totalFiles).toBe(600);
    expect(fresh?.deferredFiles).toBe(497);
  });

  it('defaults the deferred count to zero on a batch no chain ever wrote off', async () => {
    const batch = await activeBatch();
    expect((await dataLakeBatchRepository.findById(batch.id))?.deferredFiles).toBe(0);
  });

  it('is a no-op on a terminal batch, so a settled batch cannot be re-planned', async () => {
    const batch = await activeBatch();
    await dataLakeBatchRepository.markTerminalIfActive(batch.id, 'completed');

    const settled = await dataLakeBatchRepository.setTotalFilesIfActive(batch.id, 3, 497);
    expect(settled).toBeNull();
    const fresh = await dataLakeBatchRepository.findById(batch.id);
    expect(fresh?.totalFiles).toBe(500);
    expect(fresh?.deferredFiles).toBe(0);
  });
});

describe('DataLakeBatchRepository.claimFileStatus - from-set gating', () => {
  setupMongoTest();

  const batchWithFile = async (status: import('@bike4mind/common').BatchFileStatus) => {
    const batch = await dataLakeBatchRepository.create({ dataLakeId: 'lake1', userId: 'u1', totalFiles: 1 } as never);
    await dataLakeBatchRepository.appendFiles(batch.id, [{ fabFileId: 'ff1', fileName: 'a.pdf', status }]);
    return batch;
  };

  it('claims a manifest file from uploaded to chunking', async () => {
    const batch = await batchWithFile('uploaded');
    const claimed = await dataLakeBatchRepository.claimFileStatus(batch.id, 'ff1', ['uploaded', 'pending'], 'chunking');
    expect(claimed).toBe(true);
    const fresh = await dataLakeBatchRepository.findById(batch.id);
    expect(fresh?.files[0].status).toBe('chunking');
  });

  it('is a no-op once the entry is failed - the exact mechanism a premature failure exploits (#1412): no success path can ever claim a file back out of failed, so marking one failed before a retry has a chance to succeed is unrecoverable', async () => {
    const batch = await batchWithFile('failed');
    const claimed = await dataLakeBatchRepository.claimFileStatus(
      batch.id,
      'ff1',
      ['chunking', 'uploaded', 'pending'],
      'complete'
    );
    expect(claimed).toBe(false);
    const fresh = await dataLakeBatchRepository.findById(batch.id);
    expect(fresh?.files[0].status).toBe('failed');
  });

  it('a repeated claim to the same target is a no-op (redelivery safety)', async () => {
    const batch = await batchWithFile('uploaded');
    const first = await dataLakeBatchRepository.claimFileStatus(batch.id, 'ff1', ['uploaded', 'pending'], 'chunking');
    const second = await dataLakeBatchRepository.claimFileStatus(batch.id, 'ff1', ['uploaded', 'pending'], 'chunking');
    expect(first).toBe(true);
    expect(second).toBe(false);
  });
});

// The pessimistic half of the failure-attribution pair: the status write is unguarded while the
// $inc that follows is guarded, so "not charged" has to land in the same document write.
describe('DataLakeBatchRepository.updateFileStatus - the failureCounted stamp', () => {
  setupMongoTest();

  const batchWithEntry = async () => {
    const batch = await dataLakeBatchRepository.create({ dataLakeId: 'lake1', userId: 'u1', totalFiles: 1 } as never);
    await dataLakeBatchRepository.appendFiles(batch.id, [{ fabFileId: 'ff1', fileName: 'a.pdf', status: 'chunking' }]);
    return batch;
  };

  it('stamps a failure as uncounted in the same write as the status', async () => {
    const batch = await batchWithEntry();
    await dataLakeBatchRepository.updateFileStatus(batch.id, 'ff1', 'failed', 'boom');
    const fresh = await dataLakeBatchRepository.findById(batch.id);
    expect(fresh?.files[0].status).toBe('failed');
    expect(fresh?.files[0].failureCounted).toBe(false);
  });

  it('leaves the marker alone for a non-failure status', async () => {
    const batch = await batchWithEntry();
    await dataLakeBatchRepository.updateFileStatus(batch.id, 'ff1', 'complete');
    const fresh = await dataLakeBatchRepository.findById(batch.id);
    expect(fresh?.files[0].failureCounted).toBeUndefined();
  });

  // The false stamp is what keeps the residual false-DIRTY (a failure left counted) rather than
  // false-CLEAN (a batch reporting clean over a genuinely failed file) when the raise is lost.
  it('refuses to hand counters back for an entry whose raise never landed', async () => {
    const batch = await dataLakeBatchRepository.create({
      dataLakeId: 'lake1',
      userId: 'u1',
      totalFiles: 2,
      failedFiles: 1,
      processingFailedFiles: 1,
    } as never);
    await dataLakeBatchRepository.appendFiles(batch.id, [{ fabFileId: 'ff1', fileName: 'a.pdf', status: 'chunking' }]);
    await dataLakeBatchRepository.updateFileStatus(
      batch.id,
      'ff1',
      'failed',
      'Could not hand off for vector indexing: SQS throttled'
    );
    const updated = await dataLakeBatchRepository.revertFileFailure(batch.id, 'ff1', 'chunking', {
      errorPrefix: 'Could not hand off for vector indexing',
    });
    expect(updated?.files[0].status).toBe('chunking');
    expect(updated?.failedFiles).toBe(1);
  });
});

// The exit from the state the describe above pins: 'failed' is in no success path's from-set, so a
// file that recovers needs an explicit revoke or it is counted failed forever.
describe('DataLakeBatchRepository.revertFileFailure - the exit from failed', () => {
  setupMongoTest();

  const PREFIX = 'Could not hand off for vector indexing';

  const failedBatch = async (overrides: Record<string, unknown> = {}) => {
    const batch = await dataLakeBatchRepository.create({
      dataLakeId: 'lake1',
      userId: 'u1',
      totalFiles: 1,
      failedFiles: 1,
      processingFailedFiles: 1,
      ...overrides,
    } as never);
    await dataLakeBatchRepository.appendFiles(batch.id, [
      { fabFileId: 'ff1', fileName: 'a.pdf', status: 'failed', error: `${PREFIX}: SQS throttled` },
    ]);
    return batch;
  };

  it('moves the entry back, drops its error and hands both failure counters back in one write', async () => {
    const batch = await failedBatch();
    const updated = await dataLakeBatchRepository.revertFileFailure(batch.id, 'ff1', 'chunking', {
      errorPrefix: PREFIX,
    });
    expect(updated?.failedFiles).toBe(0);
    expect(updated?.processingFailedFiles).toBe(0);
    expect(updated?.files[0].status).toBe('chunking');
    expect(updated?.files[0].error).toBeFalsy();
  });

  it('reopens the from-set gate: the reverted entry can be claimed to complete again', async () => {
    const batch = await failedBatch();
    await dataLakeBatchRepository.revertFileFailure(batch.id, 'ff1', 'chunking', { errorPrefix: PREFIX });
    const claimed = await dataLakeBatchRepository.claimFileStatus(
      batch.id,
      'ff1',
      ['chunking', 'uploaded', 'pending'],
      'complete'
    );
    expect(claimed).toBe(true);
  });

  it('applies alsoIncrement in the same write, for a file that lands straight on complete', async () => {
    const batch = await failedBatch();
    const updated = await dataLakeBatchRepository.revertFileFailure(batch.id, 'ff1', 'complete', {
      errorPrefix: PREFIX,
      alsoIncrement: { vectorizedFiles: 1 },
    });
    expect(updated?.vectorizedFiles).toBe(1);
    expect(updated?.failedFiles).toBe(0);
    expect(updated?.files[0].status).toBe('complete');
  });

  it('refuses an entry whose failure the caller did not write', async () => {
    const batch = await failedBatch();
    const updated = await dataLakeBatchRepository.revertFileFailure(batch.id, 'ff1', 'chunking', {
      errorPrefix: 'Some other subsystem',
    });
    expect(updated).toBeNull();
    const fresh = await dataLakeBatchRepository.findById(batch.id);
    expect(fresh?.files[0].status).toBe('failed');
    expect(fresh?.failedFiles).toBe(1);
  });

  it('treats the prefix as a literal, so a regex metacharacter cannot widen the ownership guard', async () => {
    const batch = await failedBatch();
    const updated = await dataLakeBatchRepository.revertFileFailure(batch.id, 'ff1', 'chunking', {
      errorPrefix: '.*',
    });
    expect(updated).toBeNull();
  });

  it('never drives a counter negative when the failure was recorded onto an already-terminal batch', async () => {
    // accountFileFailure's manifest write is unguarded while its $inc is guarded on a non-terminal
    // batch, so this pairing is reachable: 'failed' with nothing actually counted.
    const batch = await failedBatch({ failedFiles: 0, processingFailedFiles: 0 });
    const updated = await dataLakeBatchRepository.revertFileFailure(batch.id, 'ff1', 'chunking', {
      errorPrefix: PREFIX,
    });
    expect(updated?.failedFiles).toBe(0);
    expect(updated?.processingFailedFiles).toBe(0);
    // The entry is still repaired - it is the lie the recovered file would otherwise keep.
    expect(updated?.files[0].status).toBe('chunking');
    expect(updated?.files[0].error).toBeFalsy();
  });

  it('is a no-op for an entry that was never failed', async () => {
    const batch = await dataLakeBatchRepository.create({ dataLakeId: 'lake1', userId: 'u1', totalFiles: 1 } as never);
    await dataLakeBatchRepository.appendFiles(batch.id, [{ fabFileId: 'ff1', fileName: 'a.pdf', status: 'chunking' }]);
    const updated = await dataLakeBatchRepository.revertFileFailure(batch.id, 'ff1', 'chunking', {
      errorPrefix: PREFIX,
    });
    expect(updated).toBeNull();
  });

  // Cancel is a status-only transition that neither stops in-flight messages nor clears the
  // FabFile markers, so the rescue sweep does reach a stranded file on a settled batch - and must
  // not rewrite the tally of a batch someone deliberately settled (#2102).
  it.each(['cancelled', 'failed'] as const)('leaves a %s batch untouched - a decision, not a tally', async status => {
    const batch = await failedBatch();
    await dataLakeBatchRepository.markTerminalIfActive(batch.id, status);
    const updated = await dataLakeBatchRepository.revertFileFailure(batch.id, 'ff1', 'complete', {
      errorPrefix: PREFIX,
      alsoIncrement: { vectorizedFiles: 1 },
    });
    expect(updated).toBeNull();
    const fresh = await dataLakeBatchRepository.findById(batch.id);
    expect(fresh?.status).toBe(status);
    expect(fresh?.failedFiles).toBe(1);
    expect(fresh?.vectorizedFiles).toBe(0);
    expect(fresh?.files[0].status).toBe('failed');
  });

  // Attribution: two entries can sit at 'failed' with only ONE of them charged, so a batch-level
  // failedFiles >= 1 is not evidence that THIS entry's recovery is owed a decrement.
  describe('with a second failed file on the batch', () => {
    const twoFailed = async () => {
      // A: charged. B: 'failed' with nothing counted (its $inc was swallowed by a terminal batch).
      const batch = await dataLakeBatchRepository.create({
        dataLakeId: 'lake1',
        userId: 'u1',
        totalFiles: 2,
        failedFiles: 1,
        processingFailedFiles: 1,
      } as never);
      await dataLakeBatchRepository.appendFiles(batch.id, [
        { fabFileId: 'ffA', fileName: 'a.pdf', status: 'failed', error: `${PREFIX}: SQS throttled` },
        { fabFileId: 'ffB', fileName: 'b.pdf', status: 'failed', error: `${PREFIX}: SQS throttled` },
      ]);
      await dataLakeBatchRepository.markFailureCounted(batch.id, 'ffA', true);
      await dataLakeBatchRepository.markFailureCounted(batch.id, 'ffB', false);
      return batch;
    };

    it("does not spend another file's failure counters when the recovered entry was never charged", async () => {
      const batch = await twoFailed();
      const updated = await dataLakeBatchRepository.revertFileFailure(batch.id, 'ffB', 'complete', {
        errorPrefix: PREFIX,
        alsoIncrement: { vectorizedFiles: 1 },
      });
      // B is repaired, but A's counters stay spent - dropping failedFiles to 0 here would make the
      // batch report clean over a file that is still genuinely failed.
      expect(updated?.files[1].status).toBe('complete');
      expect(updated?.failedFiles).toBe(1);
      expect(updated?.processingFailedFiles).toBe(1);
      expect(updated?.vectorizedFiles).toBe(1);
      expect(updated?.files[0].status).toBe('failed');
    });

    it('hands back exactly the counters the recovered entry was charged', async () => {
      const batch = await twoFailed();
      const updated = await dataLakeBatchRepository.revertFileFailure(batch.id, 'ffA', 'chunking', {
        errorPrefix: PREFIX,
      });
      expect(updated?.files[0].status).toBe('chunking');
      expect(updated?.failedFiles).toBe(0);
      expect(updated?.files[1].status).toBe('failed'); // B untouched
    });

    it('clears the counted marker with the revert, so a later re-failure re-charges cleanly', async () => {
      const batch = await twoFailed();
      await dataLakeBatchRepository.revertFileFailure(batch.id, 'ffA', 'chunking', { errorPrefix: PREFIX });
      const fresh = await dataLakeBatchRepository.findById(batch.id);
      expect(fresh?.files[0].failureCounted).toBeUndefined();
    });
  });

  // Entries written before failureCounted existed carry no marker but DID spend their counters,
  // so absent must keep meaning "counted" or the tally would be stuck a failure high forever.
  it('treats an entry predating the marker as counted', async () => {
    const batch = await failedBatch();
    const updated = await dataLakeBatchRepository.revertFileFailure(batch.id, 'ff1', 'chunking', {
      errorPrefix: PREFIX,
    });
    expect(updated?.failedFiles).toBe(0);
  });
});

// What this write must NOT touch is the point of it, and a mocked caller can only assert the call.
// `failureCounted` is the per-entry attribution revertFileFailure hands the counters back by, and
// the 'failed' scope is what keeps a superseding verdict from stamping an error onto an entry that
// carries no charge - both live inside the query, so only a real server can show them holding.
describe('DataLakeBatchRepository.supersedeFileError - error text and nothing else', () => {
  setupMongoTest();

  const PREFIX = 'Could not hand off for vector indexing';

  const batchWithEntry = async (status: BatchFileStatus, error?: string) => {
    const batch = await dataLakeBatchRepository.create({ dataLakeId: 'lake1', userId: 'u1', totalFiles: 1 } as never);
    await dataLakeBatchRepository.appendFiles(batch.id, [{ fabFileId: 'ff1', fileName: 'a.pdf', status, error }]);
    return batch;
  };

  it('rewrites the error on a failed entry', async () => {
    const batch = await batchWithEntry('failed', 'Chunking failed: corrupt PDF');
    await dataLakeBatchRepository.supersedeFileError(batch.id, 'ff1', `${PREFIX}: Reprocess it`);
    const fresh = await dataLakeBatchRepository.findById(batch.id);
    expect(fresh?.files[0].error).toBe(`${PREFIX}: Reprocess it`);
    expect(fresh?.files[0].status).toBe('failed');
  });

  // The counters were charged against the OUTGOING failure, and this flag is how revertFileFailure
  // knows they were. updateFileStatus would restamp it false, which makes the revert decline and
  // reintroduces the double charge from the other side - so this write must leave it where it is.
  it('leaves the failureCounted attribution untouched', async () => {
    const batch = await batchWithEntry('failed', 'Chunking failed: corrupt PDF');
    await dataLakeBatchRepository.markFailureCounted(batch.id, 'ff1', true);

    await dataLakeBatchRepository.supersedeFileError(batch.id, 'ff1', `${PREFIX}: Reprocess it`);

    const fresh = await dataLakeBatchRepository.findById(batch.id);
    expect(fresh?.files[0].failureCounted).toBe(true);
  });

  // Drop `status: 'failed'` from the filter and this entry gets an error string contradicting its
  // own status - a completed file rendered as failed, with no failure to revert it.
  it('refuses to stamp an entry that is not failed', async () => {
    const batch = await batchWithEntry('complete');
    await dataLakeBatchRepository.supersedeFileError(batch.id, 'ff1', `${PREFIX}: Reprocess it`);
    const fresh = await dataLakeBatchRepository.findById(batch.id);
    expect(fresh?.files[0].error).toBeUndefined();
    expect(fresh?.files[0].status).toBe('complete');
  });

  // The $elemMatch is what makes the two conditions describe ONE entry. Split them across dotted
  // paths (`'files.fabFileId'` + `'files.status'`) and Mongo satisfies them from DIFFERENT elements:
  // the batch below matches because ffB exists and ffA is failed, and the positional `files.$` then
  // binds to the wrong entry - stamping ffB's refusal reason onto ffA, a file that failed for its
  // own reason and whose counters are attributed to it. A single-entry case cannot show this, which
  // is why the no-op case above passes under both forms.
  it('does not satisfy its two conditions from two different entries', async () => {
    const batch = await dataLakeBatchRepository.create({ dataLakeId: 'lake1', userId: 'u1', totalFiles: 2 } as never);
    await dataLakeBatchRepository.appendFiles(batch.id, [
      { fabFileId: 'ffA', fileName: 'a.pdf', status: 'failed', error: 'Chunking failed: corrupt PDF' },
      { fabFileId: 'ffB', fileName: 'b.pdf', status: 'complete' },
    ]);

    await dataLakeBatchRepository.supersedeFileError(batch.id, 'ffB', `${PREFIX}: Reprocess it`);

    const fresh = await dataLakeBatchRepository.findById(batch.id);
    expect(fresh?.files[0].error).toBe('Chunking failed: corrupt PDF'); // ffA keeps its own reason
    expect(fresh?.files[1].error).toBeUndefined(); // ffB was never eligible
  });

  it('stamps the right entry when the batch carries several', async () => {
    const batch = await dataLakeBatchRepository.create({ dataLakeId: 'lake1', userId: 'u1', totalFiles: 2 } as never);
    await dataLakeBatchRepository.appendFiles(batch.id, [
      { fabFileId: 'ffA', fileName: 'a.pdf', status: 'complete' },
      { fabFileId: 'ffB', fileName: 'b.pdf', status: 'failed', error: 'Chunking failed: corrupt PDF' },
    ]);

    await dataLakeBatchRepository.supersedeFileError(batch.id, 'ffB', `${PREFIX}: Reprocess it`);

    const fresh = await dataLakeBatchRepository.findById(batch.id);
    expect(fresh?.files[0].error).toBeUndefined();
    expect(fresh?.files[1].error).toBe(`${PREFIX}: Reprocess it`);
  });

  it('is a no-op for a fabFileId this batch does not carry', async () => {
    const batch = await batchWithEntry('failed', 'Chunking failed: corrupt PDF');
    await dataLakeBatchRepository.supersedeFileError(batch.id, 'ff-other', `${PREFIX}: Reprocess it`);
    const fresh = await dataLakeBatchRepository.findById(batch.id);
    expect(fresh?.files[0].error).toBe('Chunking failed: corrupt PDF');
  });

  // The `_id: batchId` conjunct, which none of the cases above reach: every one of them varies the
  // entry WITHIN one batch, so dropping the batch scope leaves them all green. The same fabFileId
  // in two batches is the ordinary shape here - re-running a lake appends a fresh manifest over the
  // same files - and unscoped, updateOne stamps whichever batch it reaches first, landing one
  // batch's refusal reason on another batch's entry.
  it('does not stamp an identically-shaped entry in another batch', async () => {
    const other = await batchWithEntry('failed', 'Chunking failed: corrupt PDF');
    const target = await batchWithEntry('failed', 'Chunking failed: corrupt PDF');

    await dataLakeBatchRepository.supersedeFileError(target.id, 'ff1', `${PREFIX}: Reprocess it`);

    expect((await dataLakeBatchRepository.findById(target.id))?.files[0].error).toBe(`${PREFIX}: Reprocess it`);
    expect((await dataLakeBatchRepository.findById(other.id))?.files[0].error).toBe('Chunking failed: corrupt PDF');
  });
});

describe('DataLakeBatchRepository.reopenFinalizedWithErrors', () => {
  setupMongoTest();

  const PREFIX = 'Could not hand off for vector indexing';
  const owner = { fabFileId: 'ff1', errorPrefix: PREFIX };

  const settled = async (
    status: 'completed_with_errors' | 'completed' | 'cancelled' | 'failed',
    entry: Record<string, unknown> = { fabFileId: 'ff1', fileName: 'x.pdf', status: 'failed', error: `${PREFIX}: x` }
  ) => {
    const batch = await dataLakeBatchRepository.create({ dataLakeId: 'lake1', userId: 'u1', totalFiles: 1 } as never);
    await dataLakeBatchRepository.appendFiles(batch.id, [entry as never]);
    await dataLakeBatchRepository.markTerminalIfActive(batch.id, status);
    return batch;
  };

  it('reopens an errors verdict a recovery can legitimately overturn, and clears its completion stamp', async () => {
    const batch = await settled('completed_with_errors');
    const reopened = await dataLakeBatchRepository.reopenFinalizedWithErrors(batch.id, owner);
    expect(reopened?.status).toBe('processing');
    expect(reopened?.completedAt).toBeFalsy();
    // The whole point: counter writes are guarded on a non-terminal batch.
    const bumped = await dataLakeBatchRepository.incrementCounter(batch.id, 'vectorizedFiles');
    expect(bumped?.vectorizedFiles).toBe(1);
  });

  it.each(['completed', 'cancelled', 'failed'] as const)('leaves a %s batch settled', async status => {
    const batch = await settled(status);
    expect(await dataLakeBatchRepository.reopenFinalizedWithErrors(batch.id, owner)).toBeNull();
    expect((await dataLakeBatchRepository.findById(batch.id))?.status).toBe(status);
  });

  // The predicate is revertFileFailure's own, so a resume with nothing of ours to revoke never
  // flips the verdict out and straight back - that round trip re-runs the whole post-finalize
  // block, which costs a recordBatchCompletion and a capped lake-memory extraction slot.
  it('leaves the verdict alone when this file carries no failure of ours to revoke', async () => {
    const batch = await settled('completed_with_errors', {
      fabFileId: 'ff1',
      fileName: 'x.pdf',
      status: 'failed',
      error: 'Chunking failed: bad pdf',
    });
    expect(await dataLakeBatchRepository.reopenFinalizedWithErrors(batch.id, owner)).toBeNull();
    expect((await dataLakeBatchRepository.findById(batch.id))?.status).toBe('completed_with_errors');
  });

  it('leaves the verdict alone when the file is not failed at all', async () => {
    const batch = await settled('completed_with_errors', {
      fabFileId: 'ff1',
      fileName: 'x.pdf',
      status: 'complete',
    });
    expect(await dataLakeBatchRepository.reopenFinalizedWithErrors(batch.id, owner)).toBeNull();
  });

  it("leaves the verdict alone when another file owns the batch's failure", async () => {
    const batch = await settled('completed_with_errors', {
      fabFileId: 'ffOther',
      fileName: 'other.pdf',
      status: 'failed',
      error: `${PREFIX}: SQS throttled`,
    });
    expect(await dataLakeBatchRepository.reopenFinalizedWithErrors(batch.id, owner)).toBeNull();
    expect((await dataLakeBatchRepository.findById(batch.id))?.status).toBe('completed_with_errors');
  });
});

describe('DataLakeBatchRepository.touchIfActive - guarded heartbeat', () => {
  setupMongoTest();

  const activeBatch = () => dataLakeBatchRepository.create({ dataLakeId: 'lake1', userId: 'u1' });

  it('advances updatedAt on a non-terminal batch', async () => {
    const batch = await activeBatch();
    const before = batch.updatedAt.getTime();
    await new Promise(resolve => setTimeout(resolve, 5));
    await dataLakeBatchRepository.touchIfActive(batch.id);
    const fresh = await dataLakeBatchRepository.findById(batch.id);
    expect(fresh!.updatedAt.getTime()).toBeGreaterThan(before);
  });

  it('is a no-op on an already-terminal batch, so it cannot resurrect one the pipeline finalized', async () => {
    const batch = await activeBatch();
    const finalized = await dataLakeBatchRepository.markTerminalIfActive(batch.id, 'completed_with_errors');
    const terminalUpdatedAt = finalized!.updatedAt.getTime();

    await new Promise(resolve => setTimeout(resolve, 5));
    await dataLakeBatchRepository.touchIfActive(batch.id);

    const fresh = await dataLakeBatchRepository.findById(batch.id);
    expect(fresh?.status).toBe('completed_with_errors');
    expect(fresh!.updatedAt.getTime()).toBe(terminalUpdatedAt);
  });
});

describe('DataLakeBatchRepository.incrementCounter - additive, not clobbering', () => {
  setupMongoTest();

  // The client's browser-failure accounting and the pipeline's own failures both land on
  // failedFiles; both must go through $inc so a later write never overwrites an earlier one
  // (the bug a client-side $set would reintroduce).
  it('accumulates concurrent-style increments on the same counter', async () => {
    const batch = await dataLakeBatchRepository.create({ dataLakeId: 'lake1', userId: 'u1', totalFiles: 5 } as never);
    await dataLakeBatchRepository.incrementCounter(batch.id, 'failedFiles', 2);
    const after = await dataLakeBatchRepository.incrementCounter(batch.id, 'failedFiles', 1);
    expect(after?.failedFiles).toBe(3);
  });
});

describe('DataLakeBatchRepository.recordSkippedDriveFile - idempotent per driveFileId', () => {
  setupMongoTest();

  // A Drive ingest chain re-diffs the same permanently-unsupported file on every slice (skip() mints
  // no FabFile, so it is invisible to the ordinary alreadyIngested subtraction) - without the gate,
  // that would double-count skippedFiles once per slice for the same file.
  it('increments skippedFiles and records the id on the first call, no-ops on a repeat', async () => {
    const batch = await dataLakeBatchRepository.create({ dataLakeId: 'lake1', userId: 'u1', totalFiles: 5 } as never);

    const first = await dataLakeBatchRepository.recordSkippedDriveFile(batch.id, 'd1');
    expect(first).toBe(true);
    const after1 = await dataLakeBatchRepository.findById(batch.id);
    expect(after1?.skippedFiles).toBe(1);
    expect(after1?.skippedDriveFileIds).toEqual(['d1']);

    const second = await dataLakeBatchRepository.recordSkippedDriveFile(batch.id, 'd1');
    expect(second).toBe(false);
    const after2 = await dataLakeBatchRepository.findById(batch.id);
    expect(after2?.skippedFiles).toBe(1);
    expect(after2?.skippedDriveFileIds).toEqual(['d1']);
  });

  it('tracks distinct driveFileIds independently', async () => {
    const batch = await dataLakeBatchRepository.create({ dataLakeId: 'lake1', userId: 'u1', totalFiles: 5 } as never);

    await dataLakeBatchRepository.recordSkippedDriveFile(batch.id, 'd1');
    await dataLakeBatchRepository.recordSkippedDriveFile(batch.id, 'd2');

    const after = await dataLakeBatchRepository.findById(batch.id);
    expect(after?.skippedFiles).toBe(2);
    expect(after?.skippedDriveFileIds?.sort()).toEqual(['d1', 'd2']);
  });

  it('is a no-op on an already-terminal batch, so a late-arriving skip cannot reopen it', async () => {
    const batch = await dataLakeBatchRepository.create({ dataLakeId: 'lake1', userId: 'u1', totalFiles: 5 } as never);
    await dataLakeBatchRepository.markTerminalIfActive(batch.id, 'completed');

    const result = await dataLakeBatchRepository.recordSkippedDriveFile(batch.id, 'd1');
    expect(result).toBe(false);
    const fresh = await dataLakeBatchRepository.findById(batch.id);
    expect(fresh?.skippedFiles).toBe(0);
  });
});

describe('DataLakeBatchRepository.incrementCounters - atomic multi-field increment', () => {
  setupMongoTest();

  it('bumps two counters in one write, so neither can land without the other', async () => {
    const batch = await dataLakeBatchRepository.create({ dataLakeId: 'lake1', userId: 'u1', totalFiles: 5 } as never);
    const after = await dataLakeBatchRepository.incrementCounters(batch.id, {
      failedFiles: 1,
      processingFailedFiles: 1,
    });
    expect(after?.failedFiles).toBe(1);
    expect(after?.processingFailedFiles).toBe(1);
  });

  it('composes with prior single-field increments rather than clobbering them', async () => {
    const batch = await dataLakeBatchRepository.create({ dataLakeId: 'lake1', userId: 'u1', totalFiles: 5 } as never);
    await dataLakeBatchRepository.incrementCounter(batch.id, 'vectorizedFiles', 2);
    const after = await dataLakeBatchRepository.incrementCounters(batch.id, {
      failedFiles: 1,
      processingFailedFiles: 1,
    });
    expect(after?.vectorizedFiles).toBe(2);
    expect(after?.failedFiles).toBe(1);
    expect(after?.processingFailedFiles).toBe(1);
  });

  it('is a no-op on an already-terminal batch, so a late-arriving increment cannot push a counter past what a caller already treated as final', async () => {
    const batch = await dataLakeBatchRepository.create({ dataLakeId: 'lake1', userId: 'u1', totalFiles: 5 } as never);
    await dataLakeBatchRepository.markTerminalIfActive(batch.id, 'completed');

    const result = await dataLakeBatchRepository.incrementCounters(batch.id, {
      failedFiles: 1,
      processingFailedFiles: 1,
    });
    expect(result).toBeNull();

    const fresh = await dataLakeBatchRepository.findById(batch.id);
    expect(fresh?.failedFiles).toBe(0);
    expect(fresh?.processingFailedFiles).toBe(0);
    expect(fresh?.status).toBe('completed');
  });

  it('returns null without querying Mongo for an empty fields object', async () => {
    const batch = await dataLakeBatchRepository.create({ dataLakeId: 'lake1', userId: 'u1', totalFiles: 5 } as never);
    await expect(dataLakeBatchRepository.incrementCounters(batch.id, {})).resolves.toBeNull();
  });
});

describe('DataLakeBatchRepository.findStuck — global cross-user stale scan', () => {
  setupMongoTest();

  const CUTOFF = new Date('2021-01-01T00:00:00Z');

  // `timestamps: true` auto-stamps updatedAt to now on create, so backdate it directly
  // (timestamps:false) to seed a genuinely-stale doc.
  const seedBatch = async (status: string, updatedAt?: Date) => {
    const b = await dataLakeBatchRepository.create({ dataLakeId: 'lake1', userId: 'u1', status } as never);
    if (updatedAt) {
      await mongoose.models.DataLakeBatch.updateOne({ _id: b.id }, { $set: { updatedAt } }, { timestamps: false });
    }
    return b;
  };

  it('returns only stale non-terminal batches (excludes fresh and terminal)', async () => {
    const stale = await seedBatch('processing', new Date('2020-01-01T00:00:00Z'));
    await seedBatch('processing'); // fresh (updatedAt ~ now) -> excluded
    await seedBatch('completed', new Date('2020-01-01T00:00:00Z')); // stale but terminal -> excluded
    const stuck = await dataLakeBatchRepository.findStuck(CUTOFF);
    expect(stuck.map(b => b.id)).toEqual([stale.id]);
  });

  it('orders oldest-first and honors the limit', async () => {
    const older = await seedBatch('processing', new Date('2019-01-01T00:00:00Z'));
    const newer = await seedBatch('uploading', new Date('2020-06-01T00:00:00Z'));
    expect((await dataLakeBatchRepository.findStuck(CUTOFF)).map(b => b.id)).toEqual([older.id, newer.id]);
    expect((await dataLakeBatchRepository.findStuck(CUTOFF, 1)).map(b => b.id)).toEqual([older.id]);
  });

  it('excludes the per-file manifest and fileAssignments - the reconciler only reads scalars', async () => {
    const stale = await dataLakeBatchRepository.create({
      dataLakeId: 'lake1',
      userId: 'u1',
      status: 'processing',
      files: [{ fabFileId: 'f1', fileName: 'a.txt' }],
      taxonomySuggestions: {
        tags: [{ suffix: 'type:invoice', originalName: 'acme:type:invoice', strength: 0.9, source: 'ai' }],
        fileAssignments: [{ relativePath: 'a.txt', suggestedTags: [{ name: 'acme:type:invoice', strength: 0.9 }] }],
      },
    } as never);
    await mongoose.models.DataLakeBatch.updateOne(
      { _id: stale.id },
      { $set: { updatedAt: new Date('2020-01-01T00:00:00Z') } },
      { timestamps: false }
    );

    const [stuck] = await dataLakeBatchRepository.findStuck(CUTOFF);
    // A `.select('-files')` exclusion omits the key entirely (not an empty array) - this
    // asserts the projection is actually active, not just that the field happens to be empty.
    expect(stuck.files).toBeUndefined();
    expect(stuck.taxonomySuggestions?.fileAssignments).toBeUndefined();
    expect(stuck.taxonomySuggestions?.tags).toEqual([
      { suffix: 'type:invoice', originalName: 'acme:type:invoice', strength: 0.9, source: 'ai' },
    ]);
    // The scalars reconcileStuckBatches actually reads must survive the projection.
    expect(stuck.id).toBe(stale.id);
    expect(stuck.status).toBe('processing');
    expect(stuck.dataLakeId).toBe('lake1');
    expect(stuck.updatedAt).toEqual(new Date('2020-01-01T00:00:00Z'));
  });
});

describe('DataLakeBatchRepository.setTaxonomyStatusIfActive - guarded taxonomy-phase transition', () => {
  setupMongoTest();

  const activeBatch = () =>
    dataLakeBatchRepository.create({ dataLakeId: 'lake1', userId: 'u1', taxonomyStatus: 'queued' } as never);

  it('moves a matching phase forward and persists extra fields', async () => {
    const batch = await activeBatch();
    const started = new Date('2024-01-01T00:00:00Z');
    const moved = await dataLakeBatchRepository.setTaxonomyStatusIfActive(batch.id, ['queued'], 'analyzing', {
      taxonomyStartedAt: started,
    });
    expect(moved?.taxonomyStatus).toBe('analyzing');
    expect(moved?.taxonomyStartedAt).toEqual(started);
  });

  it('is a no-op when the current phase is not in `from`, so a redelivered message cannot double-process', async () => {
    const batch = await activeBatch();
    await dataLakeBatchRepository.setTaxonomyStatusIfActive(batch.id, ['queued'], 'analyzing');

    // A second, redelivered "queued -> analyzing" claim must lose the guard.
    const lost = await dataLakeBatchRepository.setTaxonomyStatusIfActive(batch.id, ['queued'], 'analyzing');
    expect(lost).toBeNull();
    const fresh = await dataLakeBatchRepository.findById(batch.id);
    expect(fresh?.taxonomyStatus).toBe('analyzing');
  });

  it('persists taxonomySuggestions on the ready transition', async () => {
    const batch = await activeBatch();
    await dataLakeBatchRepository.setTaxonomyStatusIfActive(batch.id, ['queued'], 'analyzing');
    const ready = await dataLakeBatchRepository.setTaxonomyStatusIfActive(batch.id, ['analyzing'], 'ready', {
      taxonomySuggestions: { tags: [], fileAssignments: [] },
    });
    expect(ready?.taxonomyStatus).toBe('ready');
    expect(ready?.taxonomySuggestions).toEqual({ tags: [], fileAssignments: [] });
  });
});

describe('DataLakeBatchRepository.findStuckTaxonomy - global cross-user stale scan', () => {
  setupMongoTest();

  const CUTOFF = new Date('2021-01-01T00:00:00Z');
  const STALE = new Date('2020-01-01T00:00:00Z');

  const seedBatch = async (taxonomyStatus: string, taxonomyStartedAt?: Date) =>
    dataLakeBatchRepository.create({ dataLakeId: 'lake1', userId: 'u1', taxonomyStatus, taxonomyStartedAt } as never);

  it('returns stale non-terminal phases and never-started ones, excluding fresh/ready/none', async () => {
    const neverStarted = await seedBatch('analyzing'); // no taxonomyStartedAt -> treated as maximally stale, not excluded
    const stale = await seedBatch('analyzing', STALE);
    await seedBatch('analyzing', new Date('2022-01-01T00:00:00Z')); // fresh -> excluded
    await seedBatch('ready', STALE); // stale but terminal-ish -> excluded
    await seedBatch('none', STALE); // never opted in -> excluded
    const stuck = await dataLakeBatchRepository.findStuckTaxonomy(CUTOFF);
    // Missing sorts first in ascending order (Mongo treats it like null), so neverStarted leads.
    // Inclusion here matters beyond this scan: it's what makes the never-started batch reachable
    // at all for forceFailStuckTaxonomy's own missing-field handling - if the scan excluded it,
    // that write-side guard would never actually be exercised for such a batch.
    expect(stuck.map(b => b.id)).toEqual([neverStarted.id, stale.id]);
  });

  it('filters on taxonomyStartedAt, not updatedAt - an unrelated write must not hide a stuck batch', async () => {
    const stillStuck = await seedBatch('analyzing', STALE);
    // Simulates an unrelated write (e.g. an ingest counter tick) bumping updatedAt well past
    // the cutoff while taxonomyStartedAt - when this taxonomy attempt actually began - stays
    // fixed. If the query filtered on updatedAt, this batch would wrongly dodge the scan.
    await mongoose.models.DataLakeBatch.updateOne(
      { _id: stillStuck.id },
      { $set: { updatedAt: new Date('2022-01-01T00:00:00Z') } },
      { timestamps: false }
    );

    const stuck = await dataLakeBatchRepository.findStuckTaxonomy(CUTOFF);
    expect(stuck.map(b => b.id)).toEqual([stillStuck.id]);
  });

  it('excludes a batch whose taxonomyStartedAt is fresh even if its updatedAt looks stale', async () => {
    const freshlyReclaimed = await seedBatch('analyzing', new Date('2022-01-01T00:00:00Z'));
    await mongoose.models.DataLakeBatch.updateOne(
      { _id: freshlyReclaimed.id },
      { $set: { updatedAt: STALE } },
      { timestamps: false }
    );

    const stuck = await dataLakeBatchRepository.findStuckTaxonomy(CUTOFF);
    expect(stuck).toEqual([]);
  });

  it('orders oldest-taxonomyStartedAt-first, not by updatedAt - the cron caps results per run and must reconcile the truly-oldest first', async () => {
    // updatedAt is deliberately the OPPOSITE order of taxonomyStartedAt here: if the query
    // sorted on updatedAt (the wrong clock, same bug the filter itself was fixed for), this
    // assertion would see [newest, oldest] instead.
    const oldest = await seedBatch('analyzing', new Date('2019-01-01T00:00:00Z'));
    const newest = await seedBatch('analyzing', new Date('2020-06-01T00:00:00Z'));
    await mongoose.models.DataLakeBatch.updateOne(
      { _id: oldest.id },
      { $set: { updatedAt: new Date('2020-12-31T00:00:00Z') } },
      { timestamps: false }
    );
    await mongoose.models.DataLakeBatch.updateOne(
      { _id: newest.id },
      { $set: { updatedAt: new Date('2020-01-01T00:00:00Z') } },
      { timestamps: false }
    );

    const stuck = await dataLakeBatchRepository.findStuckTaxonomy(CUTOFF);
    expect(stuck.map(b => b.id)).toEqual([oldest.id, newest.id]);
  });

  it('excludes the per-file manifest and fileAssignments - the reconciler only reads scalars', async () => {
    const stale = await dataLakeBatchRepository.create({
      dataLakeId: 'lake1',
      userId: 'u1',
      taxonomyStatus: 'analyzing',
      taxonomyStartedAt: STALE,
      files: [{ fabFileId: 'f1', fileName: 'a.txt' }],
      taxonomySuggestions: {
        tags: [{ suffix: 'type:invoice', originalName: 'acme:type:invoice', strength: 0.9, source: 'ai' }],
        fileAssignments: [{ relativePath: 'a.txt', suggestedTags: [{ name: 'acme:type:invoice', strength: 0.9 }] }],
      },
    } as never);

    const [stuck] = await dataLakeBatchRepository.findStuckTaxonomy(CUTOFF);
    expect(stuck.files).toBeUndefined();
    expect(stuck.taxonomySuggestions?.fileAssignments).toBeUndefined();
    expect(stuck.taxonomySuggestions?.tags).toEqual([
      { suffix: 'type:invoice', originalName: 'acme:type:invoice', strength: 0.9, source: 'ai' },
    ]);
    // The scalars reconcileStuckTaxonomy actually reads must survive the projection.
    expect(stuck.id).toBe(stale.id);
    expect(stuck.taxonomyStatus).toBe('analyzing');
    expect(stuck.taxonomyStartedAt).toEqual(STALE);
  });
});

describe('DataLakeBatchRepository.forceFailStuckTaxonomy - reconciler write, guarded on status AND staleness', () => {
  setupMongoTest();

  const CUTOFF = new Date('2021-01-01T00:00:00Z');
  const STALE = new Date('2020-01-01T00:00:00Z');
  const FRESH = new Date('2022-01-01T00:00:00Z');

  it('succeeds when status is in `from` and taxonomyStartedAt is before the cutoff', async () => {
    const b = await dataLakeBatchRepository.create({
      dataLakeId: 'lake1',
      userId: 'u1',
      taxonomyStatus: 'analyzing',
      taxonomyStartedAt: STALE,
    } as never);

    const result = await dataLakeBatchRepository.forceFailStuckTaxonomy(
      b.id,
      ['queued', 'analyzing', 'applying'],
      CUTOFF,
      'Timed out waiting for AI tag suggestion'
    );

    expect(result?.taxonomyStatus).toBe('failed');
    expect(result?.taxonomyError).toBe('Timed out waiting for AI tag suggestion');
  });

  it('is a no-op when taxonomyStartedAt is NOT before the cutoff, even if status still matches - the exact race this guard closes', async () => {
    // Simulates a legitimate re-claim (e.g. a manual re-analyze) landing between the
    // reconciler's read and its write: taxonomyStatus is still non-terminal, but
    // taxonomyStartedAt now reflects the NEW attempt, not the stale one the reconciler saw.
    const b = await dataLakeBatchRepository.create({
      dataLakeId: 'lake1',
      userId: 'u1',
      taxonomyStatus: 'analyzing',
      taxonomyStartedAt: FRESH,
    } as never);

    const result = await dataLakeBatchRepository.forceFailStuckTaxonomy(
      b.id,
      ['queued', 'analyzing', 'applying'],
      CUTOFF,
      'Timed out waiting for AI tag suggestion'
    );

    expect(result).toBeNull();
    const fresh = await dataLakeBatchRepository.findById(b.id);
    expect(fresh?.taxonomyStatus).toBe('analyzing'); // untouched - the re-claim's work survives
  });

  it('is a no-op when status does not match, regardless of staleness', async () => {
    const b = await dataLakeBatchRepository.create({
      dataLakeId: 'lake1',
      userId: 'u1',
      taxonomyStatus: 'ready',
      taxonomyStartedAt: STALE,
    } as never);

    const result = await dataLakeBatchRepository.forceFailStuckTaxonomy(
      b.id,
      ['queued', 'analyzing', 'applying'],
      CUTOFF,
      'Timed out waiting for AI tag suggestion'
    );

    expect(result).toBeNull();
  });

  it('succeeds when taxonomyStartedAt is missing entirely, not just when it is before the cutoff', async () => {
    // reconcileStuckTaxonomy.ts treats a missing taxonomyStartedAt as "definitely stuck" (epoch
    // 0). A plain $lt guard would never match a missing field, silently no-opping forever on
    // such a batch - this proves the guard's $not/$gte form closes that gap.
    const b = await dataLakeBatchRepository.create({
      dataLakeId: 'lake1',
      userId: 'u1',
      taxonomyStatus: 'analyzing',
    } as never);

    const result = await dataLakeBatchRepository.forceFailStuckTaxonomy(
      b.id,
      ['queued', 'analyzing', 'applying'],
      CUTOFF,
      'Timed out waiting for AI tag suggestion'
    );

    expect(result?.taxonomyStatus).toBe('failed');
  });
});

describe('DataLakeBatchRepository.findActiveByUserId - list-surface query', () => {
  setupMongoTest();

  it('excludes the per-file manifest - this is a list view, never a per-file read', async () => {
    await dataLakeBatchRepository.create({
      dataLakeId: 'lake1',
      userId: 'u1',
      status: 'processing',
      files: [{ fabFileId: 'f1', fileName: 'a.txt' }],
    } as never);

    const [active] = await dataLakeBatchRepository.findActiveByUserId('u1');
    // A `.select('-files')` exclusion omits the key entirely (not an empty array) - this
    // asserts the projection is actually active, not just that the field happens to be empty.
    expect(active.files).toBeUndefined();
  });

  it('excludes taxonomySuggestions.fileAssignments - ingest and taxonomy are independent clocks, so an applied-taxonomy batch can still be ingest-active', async () => {
    await dataLakeBatchRepository.create({
      dataLakeId: 'lake1',
      userId: 'u1',
      status: 'processing',
      taxonomyStatus: 'applied',
      taxonomySuggestions: {
        tags: [{ suffix: 'type:invoice', originalName: 'acme:type:invoice', strength: 0.9, source: 'ai' }],
        fileAssignments: [{ relativePath: 'a.txt', suggestedTags: [{ name: 'acme:type:invoice', strength: 0.9 }] }],
      },
    } as never);

    const [active] = await dataLakeBatchRepository.findActiveByUserId('u1');
    expect(active.taxonomySuggestions?.tags).toEqual([
      { suffix: 'type:invoice', originalName: 'acme:type:invoice', strength: 0.9, source: 'ai' },
    ]);
    expect(active.taxonomySuggestions?.fileAssignments).toBeUndefined();
  });
});

describe('DataLakeBatchRepository.findActiveByDataLakeId - teardown-scan query', () => {
  setupMongoTest();

  it('excludes the per-file manifest - callers only ever read .id', async () => {
    await dataLakeBatchRepository.create({
      dataLakeId: 'lake1',
      userId: 'u1',
      status: 'processing',
      files: [{ fabFileId: 'f1', fileName: 'a.txt' }],
    } as never);

    const [active] = await dataLakeBatchRepository.findActiveByDataLakeId('lake1');
    expect(active.files).toBeUndefined();
  });

  it('excludes taxonomySuggestions.fileAssignments too', async () => {
    await dataLakeBatchRepository.create({
      dataLakeId: 'lake1',
      userId: 'u1',
      status: 'processing',
      taxonomyStatus: 'applied',
      taxonomySuggestions: {
        tags: [{ suffix: 'type:invoice', originalName: 'acme:type:invoice', strength: 0.9, source: 'ai' }],
        fileAssignments: [{ relativePath: 'a.txt', suggestedTags: [{ name: 'acme:type:invoice', strength: 0.9 }] }],
      },
    } as never);

    const [active] = await dataLakeBatchRepository.findActiveByDataLakeId('lake1');
    expect(active.taxonomySuggestions?.fileAssignments).toBeUndefined();
  });

  it('scopes to the requesting lake only', async () => {
    await dataLakeBatchRepository.create({ dataLakeId: 'lake1', userId: 'u1', status: 'processing' } as never);
    await dataLakeBatchRepository.create({ dataLakeId: 'lake2', userId: 'u1', status: 'processing' } as never);

    const active = await dataLakeBatchRepository.findActiveByDataLakeId('lake1');
    expect(active).toHaveLength(1);
  });
});

describe('DataLakeBatchRepository.findTaxonomyAttentionByUserId - list-surface query', () => {
  setupMongoTest();

  const seed = (taxonomyStatus: string, userId = 'u1') =>
    dataLakeBatchRepository.create({ dataLakeId: 'lake1', userId, taxonomyStatus } as never);

  it('includes queued/analyzing/ready/failed but not none or applied', async () => {
    const queued = await seed('queued');
    const analyzing = await seed('analyzing');
    const ready = await seed('ready');
    const failed = await seed('failed');
    await seed('none');
    await seed('applied');

    const attention = await dataLakeBatchRepository.findTaxonomyAttentionByUserId('u1');
    expect(attention.map(b => b.id).sort()).toEqual([queued.id, analyzing.id, ready.id, failed.id].sort());
  });

  it('scopes to the requesting user only', async () => {
    await seed('ready', 'u1');
    await seed('ready', 'u2');
    const attention = await dataLakeBatchRepository.findTaxonomyAttentionByUserId('u1');
    expect(attention).toHaveLength(1);
  });

  it('excludes the per-file manifest - this is a list view, never a per-file read', async () => {
    await dataLakeBatchRepository.create({
      dataLakeId: 'lake1',
      userId: 'u1',
      taxonomyStatus: 'ready',
      files: [{ fabFileId: 'f1', fileName: 'a.txt' }],
    } as never);

    const [attention] = await dataLakeBatchRepository.findTaxonomyAttentionByUserId('u1');
    // A `.select('-files')` exclusion omits the key entirely (not an empty array) - this
    // asserts the projection is actually active, not just that the field happens to be empty.
    expect(attention.files).toBeUndefined();
  });

  it('excludes taxonomySuggestions.fileAssignments but keeps tags', async () => {
    await dataLakeBatchRepository.create({
      dataLakeId: 'lake1',
      userId: 'u1',
      taxonomyStatus: 'ready',
      taxonomySuggestions: {
        tags: [{ suffix: 'type:invoice', originalName: 'acme:type:invoice', strength: 0.9, source: 'ai' }],
        fileAssignments: [{ relativePath: 'a.txt', suggestedTags: [{ name: 'acme:type:invoice', strength: 0.9 }] }],
      },
    } as never);

    const [attention] = await dataLakeBatchRepository.findTaxonomyAttentionByUserId('u1');
    expect(attention.taxonomySuggestions?.tags).toEqual([
      { suffix: 'type:invoice', originalName: 'acme:type:invoice', strength: 0.9, source: 'ai' },
    ]);
    expect(attention.taxonomySuggestions?.fileAssignments).toBeUndefined();
  });

  it('orders most-recently-updated first and caps a large backlog', async () => {
    // A user with no exit path for old suggestions (no dismiss yet) can accumulate an
    // unbounded backlog - seed past the cap and confirm both the order and the bound.
    // Uses an explicit small `limit` override (production default is 500) so the test
    // stays fast without seeding hundreds of documents.
    const batches = [];
    for (let i = 0; i < 6; i++) {
      batches.push(await seed('ready'));
      // Force each create's updatedAt strictly later than the last (timestamps:true otherwise
      // collapses same-millisecond creates to an unstable order).
      await mongoose.models.DataLakeBatch.updateOne(
        { _id: batches[i].id },
        { $set: { updatedAt: new Date(2024, 0, 1, 0, 0, i) } },
        { timestamps: false }
      );
    }

    const attention = await dataLakeBatchRepository.findTaxonomyAttentionByUserId('u1', 5);
    expect(attention).toHaveLength(5);
    // Most recently updated (highest i, seeded last) comes first.
    expect(attention[0].id).toBe(batches[5].id);
    expect(attention.map(b => b.id)).not.toContain(batches[0].id);
  });

  it('runs the no-arg (default-limit) path without requiring a caller to pass one', async () => {
    // Only confirms the omitted-argument call works end to end - it can't practically pin the
    // exact default value (500) without seeding past it, which the explicit-limit test above
    // already covers for the cap-enforcement logic itself. The literal default lives at the
    // call site (`limit = 500` in the method signature) and is reviewed there.
    await seed('ready');
    const attention = await dataLakeBatchRepository.findTaxonomyAttentionByUserId('u1');
    expect(attention).toHaveLength(1);
  });
});

describe('DataLakeBatchRepository.findActiveTaxonomyByUserId - reconciler input', () => {
  setupMongoTest();

  const seed = (taxonomyStatus: string, userId = 'u1') =>
    dataLakeBatchRepository.create({ dataLakeId: 'lake1', userId, taxonomyStatus } as never);

  it('includes only queued/analyzing/applying, not ready/failed/none/applied', async () => {
    const queued = await seed('queued');
    const analyzing = await seed('analyzing');
    const applying = await seed('applying');
    await seed('ready');
    await seed('failed');
    await seed('none');
    await seed('applied');

    const active = await dataLakeBatchRepository.findActiveTaxonomyByUserId('u1');
    expect(active.map(b => b.id).sort()).toEqual([queued.id, analyzing.id, applying.id].sort());
  });

  it('is not capped, unlike findTaxonomyAttentionByUserId - a stale batch must not be excluded', async () => {
    const batches = [];
    for (let i = 0; i < 55; i++) {
      batches.push(await seed('analyzing'));
      await mongoose.models.DataLakeBatch.updateOne(
        { _id: batches[i].id },
        { $set: { updatedAt: new Date(2024, 0, 1, 0, 0, i) } },
        { timestamps: false }
      );
    }

    const active = await dataLakeBatchRepository.findActiveTaxonomyByUserId('u1');
    expect(active).toHaveLength(55);
    expect(active.map(b => b.id)).toContain(batches[0].id);
  });

  it('excludes the per-file manifest', async () => {
    await dataLakeBatchRepository.create({
      dataLakeId: 'lake1',
      userId: 'u1',
      taxonomyStatus: 'analyzing',
      files: [{ fabFileId: 'f1', fileName: 'a.txt' }],
    } as never);

    const [active] = await dataLakeBatchRepository.findActiveTaxonomyByUserId('u1');
    expect(active.files).toBeUndefined();
  });

  it('excludes taxonomySuggestions.fileAssignments but keeps tags', async () => {
    await dataLakeBatchRepository.create({
      dataLakeId: 'lake1',
      userId: 'u1',
      taxonomyStatus: 'applying',
      taxonomySuggestions: {
        tags: [{ suffix: 'type:invoice', originalName: 'acme:type:invoice', strength: 0.9, source: 'ai' }],
        fileAssignments: [{ relativePath: 'a.txt', suggestedTags: [{ name: 'acme:type:invoice', strength: 0.9 }] }],
      },
    } as never);

    const [active] = await dataLakeBatchRepository.findActiveTaxonomyByUserId('u1');
    expect(active.taxonomySuggestions?.tags).toEqual([
      { suffix: 'type:invoice', originalName: 'acme:type:invoice', strength: 0.9, source: 'ai' },
    ]);
    expect(active.taxonomySuggestions?.fileAssignments).toBeUndefined();
  });
});

describe('DataLakeRepository — systemPrompt round-trip (#843)', () => {
  setupMongoTest();

  it('persists and reads back a systemPrompt uncapped (long value survives)', async () => {
    const longPrompt = 'x'.repeat(20000);
    const created = await dataLakeRepository.create(baseLake({ slug: 'prompted', systemPrompt: longPrompt }));
    const found = await dataLakeRepository.findById(created.id);
    expect(found?.systemPrompt).toBe(longPrompt);
  });

  it('omits systemPrompt when never set (feature is opt-in)', async () => {
    const created = await dataLakeRepository.create(baseLake({ slug: 'unprompted' }));
    const found = await dataLakeRepository.findById(created.id);
    expect(found?.systemPrompt).toBeUndefined();
  });
});

describe('DataLakeRepository purge-accept claims (#1744)', () => {
  setupMongoTest();

  it('claims deleted -> purging exactly once', async () => {
    const created = await dataLakeRepository.create(baseLake({ slug: 'purge-once', status: 'deleted' }));

    expect(await dataLakeRepository.claimPurging(created.id, 'claim-a')).toBe(true);
    expect((await dataLakeRepository.findById(created.id))?.status).toBe('purging');
    // A second accept (another tab, a duplicate request) must lose rather than re-accept.
    expect(await dataLakeRepository.claimPurging(created.id, 'claim-a')).toBe(false);
  });

  it.each(['active', 'archived', 'restoring', 'draft'] as const)(
    'refuses to claim a lake in %s status',
    async status => {
      const created = await dataLakeRepository.create(baseLake({ slug: `purge-from-${status}`, status }));
      expect(await dataLakeRepository.claimPurging(created.id, 'claim-a')).toBe(false);
      expect((await dataLakeRepository.findById(created.id))?.status).toBe(status);
    }
  );

  it('LOSES to a restore that got there first, which is the race #1744 turns on', async () => {
    // The ordering the bug needed: the caller read 'deleted', a restore moved the lake, and the
    // accept lands afterwards. With a plain status write this would overwrite the restore and the
    // sweep would later be abandoned; the filter is what turns it into a refusal.
    const created = await dataLakeRepository.create(baseLake({ slug: 'purge-loses', status: 'deleted' }));
    expect(await dataLakeRepository.claimRestoring(created.id)).toBe(true);

    expect(await dataLakeRepository.claimPurging(created.id, 'claim-a')).toBe(false);
    expect((await dataLakeRepository.findById(created.id))?.status).toBe('restoring');
  });

  it('claimRestoring loses to a purge that got there first', async () => {
    const created = await dataLakeRepository.create(baseLake({ slug: 'restore-loses', status: 'deleted' }));
    expect(await dataLakeRepository.claimPurging(created.id, 'claim-a')).toBe(true);

    expect(await dataLakeRepository.claimRestoring(created.id)).toBe(false);
    expect((await dataLakeRepository.findById(created.id))?.status).toBe('purging');
  });

  it('claimRestoring is re-entrant from restoring, so a crashed attempt can retry', async () => {
    // matchedCount, not modifiedCount: the second call changes nothing and must still be allowed,
    // or a retry of a crashed restore would be refused as if a purge had won.
    const created = await dataLakeRepository.create(baseLake({ slug: 'restore-reentrant', status: 'deleted' }));
    expect(await dataLakeRepository.claimRestoring(created.id)).toBe(true);
    expect(await dataLakeRepository.claimRestoring(created.id)).toBe(true);
  });

  it('claimUnarchiving enters unarchiving from archived', async () => {
    // The archive axis has its OWN transitional status. Sharing 'restoring' with the delete axis
    // let both claims succeed on one lake and both settle 'active'; a terminal settle conditional
    // on the claimed status cannot separate two callers holding the same one.
    const created = await dataLakeRepository.create(baseLake({ slug: 'unarchive-claim', status: 'archived' }));
    expect(await dataLakeRepository.claimUnarchiving(created.id)).toBe(true);
    expect((await dataLakeRepository.findById(created.id))?.status).toBe('unarchiving');
  });

  it('claimUnarchiving loses to a delete that got there first (#2086)', async () => {
    // The race the claim exists for: deleteDataLake also accepts 'archived', so it can settle
    // 'deleted' between unarchiveDataLake's status read and this write. Losing here is what stops
    // the unarchive carrying on to settle 'active' over a lake whose members are already
    // soft-deleted - a state restoreDeletedDataLake refuses, leaving the files unreachable.
    const created = await dataLakeRepository.create(baseLake({ slug: 'unarchive-loses', status: 'archived' }));
    await dataLakeRepository.update({ id: created.id, status: 'deleted' });

    expect(await dataLakeRepository.claimUnarchiving(created.id)).toBe(false);
    expect((await dataLakeRepository.findById(created.id))?.status).toBe('deleted');
  });

  it('claimUnarchiving is re-entrant from restoring, so a crashed attempt can retry', async () => {
    // matchedCount, not modifiedCount, for the same reason as claimRestoring: the second call
    // changes nothing and must still be allowed, matching the guard in unarchiveDataLake which
    // admits 'restoring' for exactly this retry.
    const created = await dataLakeRepository.create(baseLake({ slug: 'unarchive-reentrant', status: 'archived' }));
    expect(await dataLakeRepository.claimUnarchiving(created.id)).toBe(true);
    expect(await dataLakeRepository.claimUnarchiving(created.id)).toBe(true);
  });

  it('claimUnarchiving refuses an active lake, so it cannot resurrect a settled transition', async () => {
    const created = await dataLakeRepository.create(baseLake({ slug: 'unarchive-active', status: 'active' }));
    expect(await dataLakeRepository.claimUnarchiving(created.id)).toBe(false);
    expect((await dataLakeRepository.findById(created.id))?.status).toBe('active');
  });

  it('releases purging -> deleted so a refused sweep leaves a visible, retryable lake', async () => {
    const created = await dataLakeRepository.create(baseLake({ slug: 'purge-release', status: 'deleted' }));
    await DataLakeModel.updateOne({ _id: created.id }, { $set: { status: 'purging' } });

    expect(await dataLakeRepository.releasePurgingToDeleted(created.id)).toBe(true);
    const released = await DataLakeModel.findById(created.id).lean();
    expect(released?.status).toBe('deleted');
    expect(released).not.toHaveProperty('purgeClaimId');
  });

  it('anonymous release never releases a keyed claim', async () => {
    const created = await dataLakeRepository.create(baseLake({ slug: 'purge-release-anon-keyed', status: 'deleted' }));
    await dataLakeRepository.claimPurging(created.id, 'claim-a');

    expect(await dataLakeRepository.releasePurgingToDeleted(created.id)).toBe(false);
    expect((await dataLakeRepository.findById(created.id))?.status).toBe('purging');
  });

  it('releases by claim id only the claim that id took, never a concurrent one', async () => {
    // A request whose commit failed must not undo a purge another request claimed and enqueued.
    const created = await dataLakeRepository.create(baseLake({ slug: 'purge-release-owned', status: 'deleted' }));
    await dataLakeRepository.claimPurging(created.id, 'claim-a');

    expect(await dataLakeRepository.releasePurgingToDeleted(created.id, 'claim-b')).toBe(false);
    expect((await dataLakeRepository.findById(created.id))?.status).toBe('purging');

    expect(await dataLakeRepository.releasePurgingToDeleted(created.id, 'claim-a')).toBe(true);
    const released = await DataLakeModel.findById(created.id).lean();
    expect(released?.status).toBe('deleted');
    expect(released?.purgeClaimId).toBe('claim-a');
  });

  it('releases nothing when the lake is not purging, so it can never resurrect another transition', async () => {
    const created = await dataLakeRepository.create(baseLake({ slug: 'release-noop', status: 'active' }));
    expect(await dataLakeRepository.releasePurgingToDeleted(created.id)).toBe(false);
    expect((await dataLakeRepository.findById(created.id))?.status).toBe('active');
  });

  it('drops a purging lake out of the deleted-lakes query, which is the behaviour #1744 turns on', async () => {
    // The one invariant the whole fix rests on, and the one nothing else covers: the deleted list
    // asks for statuses ['deleted'], so claiming 'purging' is what removes the lake from it. That
    // query needed no change, which is exactly why it has no test - every service-level case mocks
    // findAccessible outright. Widening it to ['deleted', 'purging'] (a plausible "let users watch
    // the purge" change) reintroduces the original bug with every other test still green.
    const owner = { userId: 'alice', isAdmin: false, userTags: [], organizationIds: [] } as AccessContext;
    await dataLakeRepository.create(baseLake({ slug: 'still-deleted', status: 'deleted', createdByUserId: 'alice' }));
    const purging = await dataLakeRepository.create(
      baseLake({ slug: 'accepted-purge', status: 'deleted', createdByUserId: 'alice' })
    );
    await dataLakeRepository.claimPurging(purging.id, 'claim-a');

    const listed = await dataLakeRepository.findAccessible(owner, { statuses: ['deleted'], includePublic: false });
    expect(listed.map(l => l.slug)).toEqual(['still-deleted']);
  });
});

describe('DataLakeRepository archive-axis lifecycle claims', () => {
  setupMongoTest();

  it('claimUnarchiving LOSES to a delete that settled first', async () => {
    // The race the archive axis was missing: the unarchive read 'archived', a teardown settled the
    // lake, and a plain status write revived it - leaving it 'active' with every file soft-deleted
    // and out of the deleted list, so neither restore path could reach it.
    const created = await dataLakeRepository.create(baseLake({ slug: 'unarchive-loses', status: 'archived' }));
    expect(await dataLakeRepository.claimDeleting(created.id)).toBe(true);

    expect(await dataLakeRepository.claimUnarchiving(created.id)).toBe(false);
    expect((await dataLakeRepository.findById(created.id))?.status).toBe('deleting');
  });

  it('claimDeleting LOSES to an unarchive that claimed first', async () => {
    const created = await dataLakeRepository.create(baseLake({ slug: 'delete-loses', status: 'archived' }));
    expect(await dataLakeRepository.claimUnarchiving(created.id)).toBe(true);

    expect(await dataLakeRepository.claimDeleting(created.id)).toBe(false);
    expect((await dataLakeRepository.findById(created.id))?.status).toBe('unarchiving');
  });

  it.each(['deleting', 'deleted', 'purging', 'active'] as const)(
    'claimUnarchiving refuses a lake in %s status',
    async status => {
      const created = await dataLakeRepository.create(baseLake({ slug: `unarchive-from-${status}`, status }));
      expect(await dataLakeRepository.claimUnarchiving(created.id)).toBe(false);
      expect((await dataLakeRepository.findById(created.id))?.status).toBe(status);
    }
  );

  it.each(['restoring', 'unarchiving', 'deleted', 'purging'] as const)(
    'claimDeleting refuses a lake in %s status',
    async status => {
      const created = await dataLakeRepository.create(baseLake({ slug: `delete-from-${status}`, status }));
      expect(await dataLakeRepository.claimDeleting(created.id)).toBe(false);
      expect((await dataLakeRepository.findById(created.id))?.status).toBe(status);
    }
  );

  it.each(['archived', 'restoring', 'unarchiving', 'deleting', 'deleted', 'purging'] as const)(
    'claimArchiving refuses a lake in %s status',
    async status => {
      const created = await dataLakeRepository.create(baseLake({ slug: `archive-from-${status}`, status }));
      expect(await dataLakeRepository.claimArchiving(created.id)).toBe(false);
      expect((await dataLakeRepository.findById(created.id))?.status).toBe(status);
    }
  );

  // The mirror of claimDeleting's refuses block, and the half that was missing: without it, narrowing the
  // admitted set would make deleting an ordinary lake throw "changed status mid-request" for every
  // user with both suites still green. 'archiving' is in here on purpose - see claimDeleting's note.
  it.each(['draft', 'active', 'archiving', 'archived'] as const)(
    'claimDeleting admits a lake in %s status',
    async status => {
      const created = await dataLakeRepository.create(baseLake({ slug: `delete-ok-${status}`, status }));
      expect(await dataLakeRepository.claimDeleting(created.id)).toBe(true);
      expect((await dataLakeRepository.findById(created.id))?.status).toBe('deleting');
    }
  );

  it.each(['draft', 'active'] as const)('claimArchiving admits a lake in %s status', async status => {
    const created = await dataLakeRepository.create(baseLake({ slug: `archive-ok-${status}`, status }));
    expect(await dataLakeRepository.claimArchiving(created.id)).toBe(true);
    expect((await dataLakeRepository.findById(created.id))?.status).toBe('archiving');
  });

  // matchedCount, not modifiedCount: re-entering a transitional state is a legitimate retry of a
  // crashed attempt, and reporting it as a loss would refuse work the service guards allow.
  it.each([
    ['claimArchiving', 'archiving'],
    ['claimDeleting', 'deleting'],
    ['claimUnarchiving', 'unarchiving'],
  ] as const)('%s is re-entrant from its own transitional state', async (method, status) => {
    const created = await dataLakeRepository.create(baseLake({ slug: `reentrant-${status}`, status }));
    expect(await dataLakeRepository[method](created.id)).toBe(true);
    expect(await dataLakeRepository[method](created.id)).toBe(true);
  });

  // The case a conditional TERMINAL settle cannot fix on its own, and the reason the archive axis
  // got its own status: while both axes landed on 'restoring' and both admitted it for re-entry,
  // an unarchive and a restore-from-deleted could each hold it and each settle 'active' - with the
  // unarchive's dedup pass hard-deleting rows the restore was concurrently un-deleting.
  it('claimUnarchiving and claimRestoring cannot both hold the same lake', async () => {
    const created = await dataLakeRepository.create(baseLake({ slug: 'two-claimants', status: 'deleted' }));
    expect(await dataLakeRepository.claimRestoring(created.id)).toBe(true);

    // Legacy 'restoring' is still admitted as a SOURCE, so this converts the lake onto the archive
    // axis rather than stranding it - and that is precisely what demotes the restore holding it.
    expect(await dataLakeRepository.claimUnarchiving(created.id)).toBe(true);
    expect((await dataLakeRepository.findById(created.id))?.status).toBe('unarchiving');

    // The restore-from-deleted caller no longer holds its hop, so its settle finds nothing.
    expect(await dataLakeRepository.settleLifecycleStatus(created.id, 'restoring', { status: 'active' })).toBeNull();
    expect((await dataLakeRepository.findById(created.id))?.status).toBe('unarchiving');
  });
});

describe('DataLakeRepository.settleLifecycleStatus', () => {
  setupMongoTest();

  it('settles a lake still holding the claimed transitional status, echoing the merged document', async () => {
    const created = await dataLakeRepository.create(
      baseLake({ slug: 'settle-wins', status: 'archiving', filesArchivedAt: new Date('2026-05-01') })
    );

    const settled = await dataLakeRepository.settleLifecycleStatus(created.id, 'archiving', {
      status: 'archived',
      lastUpdatedByUserId: 'owner',
    });

    expect(settled?.status).toBe('archived');
    expect(settled?.lastUpdatedByUserId).toBe('owner');
    expect((await dataLakeRepository.findById(created.id))?.status).toBe('archived');
  });

  it('writes NOTHING when the lake moved off the claimed status', async () => {
    // The archive-vs-delete interleaving: this caller claimed 'archiving' and swept, a teardown
    // claimed 'deleting' on top of it, and settling 'archived' anyway would leave the lake reading
    // archived with every one of its files soft-deleted by the other operation.
    const created = await dataLakeRepository.create(baseLake({ slug: 'settle-loses', status: 'deleting' }));

    expect(await dataLakeRepository.settleLifecycleStatus(created.id, 'archiving', { status: 'archived' })).toBeNull();
    expect((await dataLakeRepository.findById(created.id))?.status).toBe('deleting');
  });

  it('clears a spent sweep mark with an explicit null as it settles', async () => {
    // undefined would be dropped by mongoose and leave the spent stamp in place, which reads
    // downstream as a batch a later reversal should still be bounded to.
    const created = await dataLakeRepository.create(
      baseLake({ slug: 'settle-clears', status: 'restoring', filesDeletedAt: new Date('2026-05-01') })
    );

    const settled = await dataLakeRepository.settleLifecycleStatus(created.id, 'restoring', {
      status: 'active',
      filesDeletedAt: null,
    });

    expect(settled?.status).toBe('active');
    expect(settled?.filesDeletedAt ?? null).toBeNull();
  });

  it('resolves null for a lake that vanished, the same shape a lost settle returns', async () => {
    const created = await dataLakeRepository.create(baseLake({ slug: 'settle-gone', status: 'deleting' }));
    const { id } = created;
    await dataLakeRepository.delete(id);

    expect(await dataLakeRepository.settleLifecycleStatus(id, 'deleting', { status: 'deleted' })).toBeNull();
  });
});

describe('DataLakeRepository platform release and budget', () => {
  setupMongoTest();

  it('releases an active platform lake once and pulls it back once', async () => {
    const created = await dataLakeRepository.create(
      baseLake({ slug: 'plat', status: 'active', ownerKind: 'platform' })
    );
    const at = new Date('2026-01-01T00:00:00Z');

    expect(await dataLakeRepository.setPlatformRelease(created.id, true, at)).toBe(true);
    expect(await dataLakeRepository.setPlatformRelease(created.id, true, new Date())).toBe(false);
    expect((await dataLakeRepository.findById(created.id))?.releasedAt).toEqual(at);

    expect(await dataLakeRepository.setPlatformRelease(created.id, false, new Date())).toBe(true);
    expect(await dataLakeRepository.setPlatformRelease(created.id, false, new Date())).toBe(false);
    expect((await dataLakeRepository.findById(created.id))?.releasedAt).toBeUndefined();
  });

  it('refuses to release a non-active or non-platform lake', async () => {
    const draft = await dataLakeRepository.create(
      baseLake({ slug: 'p-draft', status: 'draft', ownerKind: 'platform' })
    );
    const plain = await dataLakeRepository.create(baseLake({ slug: 'p-plain', status: 'active' }));
    expect(await dataLakeRepository.setPlatformRelease(draft.id, true, new Date())).toBe(false);
    expect(await dataLakeRepository.setPlatformRelease(plain.id, true, new Date())).toBe(false);
  });

  it('sets and unsets the research budget on a platform lake only', async () => {
    const created = await dataLakeRepository.create(baseLake({ slug: 'p-budget', ownerKind: 'platform' }));
    const plain = await dataLakeRepository.create(baseLake({ slug: 'p-budget-plain' }));

    expect(await dataLakeRepository.setPlatformResearchBudget(created.id, 12)).toBe(true);
    expect((await dataLakeRepository.findById(created.id))?.researchBudgetMonthlyUsd).toBe(12);
    expect(await dataLakeRepository.setPlatformResearchBudget(created.id, null)).toBe(true);
    expect((await dataLakeRepository.findById(created.id))?.researchBudgetMonthlyUsd).toBeUndefined();
    expect(await dataLakeRepository.setPlatformResearchBudget(plain.id, 5)).toBe(false);
    await expect(dataLakeRepository.setPlatformResearchBudget(created.id, -1)).rejects.toThrow();
  });
});

describe('DataLakeRepository.activateIfDraft', () => {
  setupMongoTest();

  it('flips a draft lake to active, and only the first call does it', async () => {
    const created = await dataLakeRepository.create(baseLake({ slug: 'fresh', status: 'draft' }));

    expect(await dataLakeRepository.activateIfDraft(created.id)).toBe(true);
    expect((await dataLakeRepository.findById(created.id))?.status).toBe('active');
    expect(await dataLakeRepository.activateIfDraft(created.id)).toBe(false);
  });

  it('activates a lake stored before the status field existed', async () => {
    // Inserted through the driver, not the model: mongoose would stamp the schema default and
    // there would be no missing-field row left to test.
    const { insertedId } = await DataLakeModel.collection.insertOne({
      name: 'legacy',
      slug: 'legacy',
      fileTagPrefix: 'legacy:',
      datalakeTag: 'datalake:legacy',
      createdByUserId: 'admin',
    });

    expect(await dataLakeRepository.activateIfDraft(insertedId.toString())).toBe(true);
    expect((await dataLakeRepository.findById(insertedId.toString()))?.status).toBe('active');
  });

  it('leaves every other status untouched', async () => {
    // The teardown statuses matter most: a membership door hands over a lake document it read
    // before the lifecycle write, so a guard on the caller's copy would resurrect these.
    for (const status of ['active', 'archiving', 'archived', 'restoring', 'deleting', 'deleted'] as const) {
      const created = await dataLakeRepository.create(baseLake({ slug: `lake-${status}`, status }));

      expect(await dataLakeRepository.activateIfDraft(created.id)).toBe(false);
      expect((await dataLakeRepository.findById(created.id))?.status).toBe(status);
    }
  });

  it('reports false for an id that matches no lake', async () => {
    expect(await dataLakeRepository.activateIfDraft(new mongoose.Types.ObjectId().toString())).toBe(false);
  });
});

describe('DataLakeRepository.demoteToDraft', () => {
  setupMongoTest();

  it('flips an active lake back to draft, and only the first call does it', async () => {
    const created = await dataLakeRepository.create(baseLake({ slug: 'fresh', status: 'active' }));

    expect(await dataLakeRepository.demoteToDraft(created.id)).toBe(true);
    expect((await dataLakeRepository.findById(created.id))?.status).toBe('draft');
    expect(await dataLakeRepository.demoteToDraft(created.id)).toBe(false);
  });

  it('leaves every other status untouched', async () => {
    for (const status of ['draft', 'archiving', 'archived', 'restoring', 'deleting', 'deleted'] as const) {
      const created = await dataLakeRepository.create(baseLake({ slug: `lake-${status}`, status }));

      expect(await dataLakeRepository.demoteToDraft(created.id)).toBe(false);
      expect((await dataLakeRepository.findById(created.id))?.status).toBe(status);
    }
  });

  it('reports false for an id that matches no lake', async () => {
    expect(await dataLakeRepository.demoteToDraft(new mongoose.Types.ObjectId().toString())).toBe(false);
  });
});

describe('DataLakeRepository teardown stamp', () => {
  setupMongoTest();

  // The config-write actor stamp shares this block rather than opening its own: every
  // `setupMongoTest()` starts another `mongod` (see __test__/utils.ts), this file already starts
  // ~30, and the whole shard competes for the same runner. Same server, same reasoning about
  // schema-level round trips, no extra process.
  //
  // Every service-level test of the stamp mocks the repository, so a missing schema path would be
  // invisible there: mongoose drops an unknown field on write without complaint, and the lake would
  // silently keep answering "nobody has ever changed me".
  it('round-trips lastUpdatedByUserId through the schema', async () => {
    const created = await dataLakeRepository.create(baseLake({ slug: 'stamped' }));

    await dataLakeRepository.update({ id: created.id, lastUpdatedByUserId: 'admin1' });

    expect((await dataLakeRepository.findById(created.id))?.lastUpdatedByUserId).toBe('admin1');
  });

  it('leaves lastUpdatedByUserId unset on a lake nobody has reconfigured', async () => {
    // Absent, not '': the reader of this field must be able to tell "never reconfigured" from
    // "reconfigured by a principal we could not name".
    const created = await dataLakeRepository.create(baseLake({ slug: 'never-touched' }));
    expect((await dataLakeRepository.findById(created.id))?.lastUpdatedByUserId ?? null).toBeNull();
  });

  // Phase-1 delete keys the restore to the stamp it records here. If the schema were missing the
  // field mongoose would drop it on write without complaint, and every restore would silently fall
  // back to reversing the whole lake - which a service-level mock cannot detect.
  it('round-trips the stamp as a Date', async () => {
    const stamp = new Date('2026-06-01T00:00:00.000Z');
    const created = await dataLakeRepository.create(baseLake({ slug: 'torn-down' }));

    await dataLakeRepository.update({ id: created.id, filesDeletedAt: stamp });

    const found = await dataLakeRepository.findById(created.id);
    expect(found?.filesDeletedAt).toBeInstanceOf(Date);
    expect(found?.filesDeletedAt?.getTime()).toBe(stamp.getTime());
  });

  it('clears a spent stamp back to null', async () => {
    const created = await dataLakeRepository.create(
      baseLake({ slug: 'restored', filesDeletedAt: new Date('2026-06-01T00:00:00.000Z') })
    );

    await dataLakeRepository.update({ id: created.id, filesDeletedAt: null });

    expect((await dataLakeRepository.findById(created.id))?.filesDeletedAt ?? null).toBeNull();
  });

  it('leaves the stamp unset on a lake that was never torn down', async () => {
    const created = await dataLakeRepository.create(baseLake({ slug: 'untouched' }));
    expect((await dataLakeRepository.findById(created.id))?.filesDeletedAt ?? null).toBeNull();
  });

  it('claims an unset stamp and echoes it back', async () => {
    const at = new Date('2026-06-01T00:00:00.000Z');
    const created = await dataLakeRepository.create(baseLake({ slug: 'claiming' }));

    expect((await dataLakeRepository.claimFilesDeletedAt(created.id, at))?.getTime()).toBe(at.getTime());
    expect((await dataLakeRepository.findById(created.id))?.filesDeletedAt?.getTime()).toBe(at.getTime());
  });

  it('refuses to overwrite a claimed stamp and hands back the holder', async () => {
    // The concurrency guard: the second teardown must sweep under the first one's stamp, or it
    // records a mark no row carries and the restore keyed to it reverses nothing.
    const first = new Date('2026-06-01T00:00:00.000Z');
    const second = new Date('2026-06-02T00:00:00.000Z');
    const created = await dataLakeRepository.create(baseLake({ slug: 'contended' }));
    await dataLakeRepository.claimFilesDeletedAt(created.id, first);

    expect((await dataLakeRepository.claimFilesDeletedAt(created.id, second))?.getTime()).toBe(first.getTime());
    expect((await dataLakeRepository.findById(created.id))?.filesDeletedAt?.getTime()).toBe(first.getTime());
  });

  it('claims again once a restore has cleared the stamp', async () => {
    const first = new Date('2026-06-01T00:00:00.000Z');
    const second = new Date('2026-06-02T00:00:00.000Z');
    const created = await dataLakeRepository.create(baseLake({ slug: 'recycled' }));
    await dataLakeRepository.claimFilesDeletedAt(created.id, first);
    await dataLakeRepository.update({ id: created.id, filesDeletedAt: null });

    expect((await dataLakeRepository.claimFilesDeletedAt(created.id, second))?.getTime()).toBe(second.getTime());
  });
});

// Mirrors the delete-axis teardown stamp above, on the archive axis - same set-if-unset
// concurrency guard, same round-trip contract, so restore can bound its archive-clear to the
// batch this lake's own archive wrote.
describe('DataLakeRepository archive stamp', () => {
  setupMongoTest();

  it('round-trips the stamp as a Date', async () => {
    const stamp = new Date('2026-05-01T00:00:00.000Z');
    const created = await dataLakeRepository.create(baseLake({ slug: 'archived-lake' }));

    await dataLakeRepository.update({ id: created.id, filesArchivedAt: stamp });

    const found = await dataLakeRepository.findById(created.id);
    expect(found?.filesArchivedAt).toBeInstanceOf(Date);
    expect(found?.filesArchivedAt?.getTime()).toBe(stamp.getTime());
  });

  it('clears a spent stamp back to null', async () => {
    const created = await dataLakeRepository.create(
      baseLake({ slug: 'unarchived', filesArchivedAt: new Date('2026-05-01T00:00:00.000Z') })
    );

    await dataLakeRepository.update({ id: created.id, filesArchivedAt: null });

    expect((await dataLakeRepository.findById(created.id))?.filesArchivedAt ?? null).toBeNull();
  });

  it('leaves the stamp unset on a lake that was never archived', async () => {
    const created = await dataLakeRepository.create(baseLake({ slug: 'untouched-archive' }));
    expect((await dataLakeRepository.findById(created.id))?.filesArchivedAt ?? null).toBeNull();
  });

  it('claims an unset stamp and echoes it back', async () => {
    const at = new Date('2026-05-01T00:00:00.000Z');
    const created = await dataLakeRepository.create(baseLake({ slug: 'claiming-archive' }));

    expect((await dataLakeRepository.claimFilesArchivedAt(created.id, at))?.getTime()).toBe(at.getTime());
    expect((await dataLakeRepository.findById(created.id))?.filesArchivedAt?.getTime()).toBe(at.getTime());
  });

  it('refuses to overwrite a claimed stamp and hands back the holder', async () => {
    const first = new Date('2026-05-01T00:00:00.000Z');
    const second = new Date('2026-05-02T00:00:00.000Z');
    const created = await dataLakeRepository.create(baseLake({ slug: 'contended-archive' }));
    await dataLakeRepository.claimFilesArchivedAt(created.id, first);

    expect((await dataLakeRepository.claimFilesArchivedAt(created.id, second))?.getTime()).toBe(first.getTime());
    expect((await dataLakeRepository.findById(created.id))?.filesArchivedAt?.getTime()).toBe(first.getTime());
  });

  it('claims again once an unarchive has cleared the stamp', async () => {
    const first = new Date('2026-05-01T00:00:00.000Z');
    const second = new Date('2026-05-02T00:00:00.000Z');
    const created = await dataLakeRepository.create(baseLake({ slug: 'recycled-archive' }));
    await dataLakeRepository.claimFilesArchivedAt(created.id, first);
    await dataLakeRepository.update({ id: created.id, filesArchivedAt: null });

    expect((await dataLakeRepository.claimFilesArchivedAt(created.id, second))?.getTime()).toBe(second.getTime());
  });
});

describe('tryAddEmbeddingSpend (lake and batch spend meters)', () => {
  setupMongoTest();

  const USD = 1_000_000; // micro-USD per USD

  it('reserves against a lake until the budget is exhausted, all-or-nothing', async () => {
    const lake = await dataLakeRepository.create(baseLake({ slug: 'spend-lake' }));

    expect(await dataLakeRepository.tryAddEmbeddingSpend(lake.id, 3 * USD, 5 * USD)).toBe(true);
    expect(await dataLakeRepository.tryAddEmbeddingSpend(lake.id, 2 * USD, 5 * USD)).toBe(true);
    // Budget now exactly consumed - the next reservation is denied and nothing is applied.
    expect(await dataLakeRepository.tryAddEmbeddingSpend(lake.id, 1, 5 * USD)).toBe(false);

    const after = await dataLakeRepository.findById(lake.id);
    expect(after?.embeddingSpendMicroUsd).toBe(5 * USD);
  });

  it('denies on limit 0 - the operator STOP value - even for a zero-cost call', async () => {
    const lake = await dataLakeRepository.create(baseLake({ slug: 'stopped-lake' }));
    expect(await dataLakeRepository.tryAddEmbeddingSpend(lake.id, 0, 0)).toBe(false);
    expect(await dataLakeRepository.tryAddEmbeddingSpend(lake.id, 1, 0)).toBe(false);
  });

  it('treats amount <= 0 as a no-op success when the budget is open (fully-cached run)', async () => {
    const lake = await dataLakeRepository.create(baseLake({ slug: 'cached-lake' }));
    expect(await dataLakeRepository.tryAddEmbeddingSpend(lake.id, 0, 5 * USD)).toBe(true);
    expect((await dataLakeRepository.findById(lake.id))?.embeddingSpendMicroUsd ?? 0).toBe(0);
  });

  it('meters a legacy lake document that predates the spend field', async () => {
    const lake = await dataLakeRepository.create(baseLake({ slug: 'legacy-lake' }));
    await DataLakeModel.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(lake.id) },
      { $unset: { embeddingSpendMicroUsd: '' } }
    );

    expect(await dataLakeRepository.tryAddEmbeddingSpend(lake.id, 2 * USD, 5 * USD)).toBe(true);
    expect((await dataLakeRepository.findById(lake.id))?.embeddingSpendMicroUsd).toBe(2 * USD);
    // A first reservation larger than the whole budget must not seed past the limit.
    await DataLakeModel.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(lake.id) },
      { $unset: { embeddingSpendMicroUsd: '' } }
    );
    expect(await dataLakeRepository.tryAddEmbeddingSpend(lake.id, 6 * USD, 5 * USD)).toBe(false);
  });

  it('never jointly breaches the budget under concurrent reservations', async () => {
    const lake = await dataLakeRepository.create(baseLake({ slug: 'race-lake' }));
    const results = await Promise.all(
      Array.from({ length: 10 }, () => dataLakeRepository.tryAddEmbeddingSpend(lake.id, 30, 100))
    );
    expect(results.filter(Boolean).length).toBe(3); // 4 x 30 would breach 100
    expect((await dataLakeRepository.findById(lake.id))?.embeddingSpendMicroUsd).toBe(90);
  });

  it('meters a batch with the same contract, even after the batch went terminal', async () => {
    const batch = await dataLakeBatchRepository.create({ dataLakeId: 'lake1', userId: 'u1' });

    expect(await dataLakeBatchRepository.tryAddEmbeddingSpend(batch.id, 40, 100)).toBe(true);

    // Unlike incrementCounters, spend metering must survive a reconciler-forced terminal
    // status: the money is about to be spent regardless, and losing it would undercount.
    await dataLakeBatchRepository.markTerminalIfActive(batch.id, 'completed_with_errors', 'reconciler');
    expect(await dataLakeBatchRepository.tryAddEmbeddingSpend(batch.id, 40, 100)).toBe(true);
    expect(await dataLakeBatchRepository.tryAddEmbeddingSpend(batch.id, 40, 100)).toBe(false);

    const after = await dataLakeBatchRepository.findById(batch.id);
    expect(after?.embeddingSpendMicroUsd).toBe(80);
  });
});

describe('tryAddEmbeddingSpendMetered (returns the post-reservation total)', () => {
  setupMongoTest();

  it('grants and returns the post-increment total', async () => {
    const lake = await dataLakeRepository.create(baseLake({ slug: 'metered-lake' }));

    const first = await dataLakeRepository.tryAddEmbeddingSpendMetered(lake.id, 30, 100);
    expect(first).toEqual({ granted: true, spendMicroUsd: 30 });

    const second = await dataLakeRepository.tryAddEmbeddingSpendMetered(lake.id, 40, 100);
    expect(second).toEqual({ granted: true, spendMicroUsd: 70 });
  });

  it('never jointly breaches the budget under concurrent reservations, same as the boolean form', async () => {
    const lake = await dataLakeRepository.create(baseLake({ slug: 'metered-race-lake' }));
    const results = await Promise.all(
      Array.from({ length: 10 }, () => dataLakeRepository.tryAddEmbeddingSpendMetered(lake.id, 30, 100))
    );
    expect(results.filter(r => r.granted).length).toBe(3);
    expect((await dataLakeRepository.findById(lake.id))?.embeddingSpendMicroUsd).toBe(90);
  });

  it('returns spendMicroUsd: null on denial (limit exhausted)', async () => {
    const lake = await dataLakeRepository.create(baseLake({ slug: 'metered-denied-lake' }));
    await dataLakeRepository.tryAddEmbeddingSpendMetered(lake.id, 100, 100);

    const denied = await dataLakeRepository.tryAddEmbeddingSpendMetered(lake.id, 1, 100);
    expect(denied).toEqual({ granted: false, spendMicroUsd: null });
  });

  it('returns spendMicroUsd: null for the amount<=0 no-op-success branch (fully-cached run)', async () => {
    const lake = await dataLakeRepository.create(baseLake({ slug: 'metered-cached-lake' }));
    const result = await dataLakeRepository.tryAddEmbeddingSpendMetered(lake.id, 0, 100);
    expect(result).toEqual({ granted: true, spendMicroUsd: null });
  });

  it('denies on limit 0 with spendMicroUsd: null, even for a zero-cost call', async () => {
    const lake = await dataLakeRepository.create(baseLake({ slug: 'metered-stopped-lake' }));
    expect(await dataLakeRepository.tryAddEmbeddingSpendMetered(lake.id, 0, 0)).toEqual({
      granted: false,
      spendMicroUsd: null,
    });
  });
});

describe('releaseEmbeddingSpend / resetEmbeddingSpend (provider-failure compensation)', () => {
  setupMongoTest();

  it('returns exactly one reservation to a lake meter', async () => {
    const lake = await dataLakeRepository.create(baseLake({ slug: 'release-lake' }));
    await dataLakeRepository.tryAddEmbeddingSpend(lake.id, 70, 100);

    expect(await dataLakeRepository.releaseEmbeddingSpend(lake.id, 30)).toBe(true);
    expect((await dataLakeRepository.findById(lake.id))?.embeddingSpendMicroUsd).toBe(40);
  });

  it('refuses a release larger than the meter instead of going negative (raced admin reset)', async () => {
    const lake = await dataLakeRepository.create(baseLake({ slug: 'race-release-lake' }));
    await dataLakeRepository.tryAddEmbeddingSpend(lake.id, 20, 100);

    expect(await dataLakeRepository.releaseEmbeddingSpend(lake.id, 30)).toBe(false);
    expect((await dataLakeRepository.findById(lake.id))?.embeddingSpendMicroUsd).toBe(20);
  });

  it('releases a batch reservation with the same contract', async () => {
    const batch = await dataLakeBatchRepository.create({ dataLakeId: 'lake1', userId: 'u1' });
    await dataLakeBatchRepository.tryAddEmbeddingSpend(batch.id, 70, 100);

    expect(await dataLakeBatchRepository.releaseEmbeddingSpend(batch.id, 70)).toBe(true);
    expect((await dataLakeBatchRepository.findById(batch.id))?.embeddingSpendMicroUsd).toBe(0);
    // The freed budget is reservable again - the retry-amplification case this exists for.
    expect(await dataLakeBatchRepository.tryAddEmbeddingSpend(batch.id, 100, 100)).toBe(true);
  });

  it('admin reset zeroes a poisoned lake meter', async () => {
    const lake = await dataLakeRepository.create(baseLake({ slug: 'reset-lake' }));
    await dataLakeRepository.tryAddEmbeddingSpend(lake.id, 100, 100);
    expect(await dataLakeRepository.tryAddEmbeddingSpend(lake.id, 1, 100)).toBe(false); // stuck

    expect(await dataLakeRepository.resetEmbeddingSpend(lake.id)).toBe(true);
    expect(await dataLakeRepository.tryAddEmbeddingSpend(lake.id, 1, 100)).toBe(true); // unstuck
  });
});

describe('DataLakeRepository.findByDatalakeTags', () => {
  setupMongoTest();

  it('returns one lake per matching tag and omits tags with no lake', async () => {
    await dataLakeRepository.create(baseLake({ slug: 'alpha' }));
    await dataLakeRepository.create(baseLake({ slug: 'beta' }));
    await dataLakeRepository.create(baseLake({ slug: 'gamma' }));

    // A static-registry lake has no document; the caller must key by datalakeTag rather than
    // by position, so a missing tag shortens the result instead of shifting it.
    const found = await dataLakeRepository.findByDatalakeTags([
      'datalake:alpha',
      'datalake:not-a-lake',
      'datalake:gamma',
    ]);

    expect(found.map(l => l.datalakeTag).sort()).toEqual(['datalake:alpha', 'datalake:gamma']);
    expect(found.find(l => l.datalakeTag === 'datalake:alpha')?.createdByUserId).toBe('admin');
  });

  it('agrees with findByDatalakeTag on the same lake', async () => {
    await dataLakeRepository.create(baseLake({ slug: 'solo', createdByUserId: 'owner-9' }));

    const [batched] = await dataLakeRepository.findByDatalakeTags(['datalake:solo']);
    const single = await dataLakeRepository.findByDatalakeTag('datalake:solo');

    expect(batched.id).toBe(single?.id);
    expect(batched.createdByUserId).toBe('owner-9');
    expect(batched.fileTagPrefix).toBe(single?.fileTagPrefix);
  });

  it('returns an empty array for no tags without querying', async () => {
    await dataLakeRepository.create(baseLake({ slug: 'unqueried' }));

    await expect(dataLakeRepository.findByDatalakeTags([])).resolves.toEqual([]);
  });

  it('orders a multi-lake match deterministically by _id, regardless of $in array order', async () => {
    // A caller that picks lakes[0] on ambiguity (notifySlackIndexingComplete.ts) needs a stable
    // result across reads - without a .sort(), Mongo's natural order for an $in query is
    // unspecified. Creation order gives ascending ObjectId order, so querying with the tags in the
    // REVERSE of creation order still must come back first-created-first.
    const first = await dataLakeRepository.create(baseLake({ slug: 'first-created' }));
    const second = await dataLakeRepository.create(baseLake({ slug: 'second-created' }));

    const found = await dataLakeRepository.findByDatalakeTags([second.datalakeTag, first.datalakeTag]);

    expect(found.map(l => l.id)).toEqual([first.id, second.id]);
  });
});

describe('DataLakeRepository - LIST_PROJECTION excludes inconsistencyReport', () => {
  setupMongoTest();

  // The exclusion first shipped on DataLakeBatchRepository's projections, where the field does not
  // exist on the schema at all - so Mongo accepted the token, dropped nothing, and every list read
  // still carried the report. Nothing failed. Every list method is asserted here BY NAME rather
  // than by a loop over the class, so adding a seventh list query without the projection is a
  // visible omission rather than a silently-passing suite.
  const REPORT = { findings: [], countsByKind: {}, sampled: true, truncated: false, memberCount: 3 };

  const seed = () =>
    dataLakeRepository.create(
      baseLake({
        slug: 'reported',
        isPublic: true,
        organizationId: 'orgA',
        createdByUserId: 'alice',
        inconsistencyReport: REPORT,
      } as never)
    );

  const ctx = { userId: 'alice', isAdmin: false, userTags: [], entitlementKeys: [], organizationIds: ['orgA'] };

  it('omits it from all six list queries and keeps it on the single-lake read', async () => {
    const created = await seed();

    expect((await dataLakeRepository.findByDatalakeTags(['datalake:reported']))[0].inconsistencyReport).toBeUndefined();
    expect((await dataLakeRepository.findActiveByUserTags([]))[0].inconsistencyReport).toBeUndefined();
    expect(
      (await dataLakeRepository.findActiveByUserTagsAndEntitlements([], [], ['orgA'], 'alice'))[0].inconsistencyReport
    ).toBeUndefined();
    expect((await dataLakeRepository.findByOrganizationId('orgA'))[0].inconsistencyReport).toBeUndefined();
    expect((await dataLakeRepository.findAccessible(ctx as never))[0].inconsistencyReport).toBeUndefined();
    expect((await dataLakeRepository.findPublicLakes(ctx as never)).lakes[0].inconsistencyReport).toBeUndefined();

    // The positive control, and the reason the exclusion is safe: the health and inconsistencies
    // routes both resolve a single lake by id or slug, and BOTH halves of that still carry the
    // report. `assertLakeAccess` tries findById then falls back to findBySlug, so pinning only the
    // id half would let a `.select(LIST_PROJECTION)` added to findBySlug later break the slug path
    // with a green suite.
    const byId = await dataLakeRepository.findById(created.id);
    expect(byId?.inconsistencyReport).toMatchObject({ memberCount: 3 });
    const bySlug = await dataLakeRepository.findBySlug('reported', ['orgA']);
    expect(bySlug?.inconsistencyReport).toMatchObject({ memberCount: 3 });
  });

  it('omits it from the INHERITED find, which is how every service outside this file reads lakes', async () => {
    // The named methods above are not the only door. `find` comes from BaseRepository, is published
    // on IDataLakeRepository, and seven services call it with no projection - one of them across the
    // whole draft+active collection. Excluding on the six left that path carrying the full report.
    await seed();
    expect((await dataLakeRepository.find({ slug: 'reported' }))[0].inconsistencyReport).toBeUndefined();
  });

  it('lets a caller-supplied projection win, since Mongo refuses to mix inclusion with exclusion', async () => {
    // The override must not merge its exclusion into an inclusion projection - the server rejects
    // the combination outright. No caller passes one today, so this pins the behaviour before one does.
    await seed();
    const [row] = await dataLakeRepository.find({ slug: 'reported' }, { slug: 1 });
    expect(row.slug).toBe('reported');
    expect(row.inconsistencyReport).toBeUndefined();
  });
});

describe('origin', () => {
  setupMongoTest();

  it('defaults to curated', async () => {
    const lake = await DataLakeModel.create({
      name: 'Acme Docs',
      slug: 'acme-docs',
      fileTagPrefix: 'acme:',
      datalakeTag: 'datalake:acme-docs',
      createdByUserId: 'user-1',
    });
    expect(lake.origin).toBe('curated');
  });

  it('accepts connector-fed', async () => {
    const lake = await DataLakeModel.create({
      name: 'Drive Docs',
      slug: 'drive-docs',
      fileTagPrefix: 'drive:',
      datalakeTag: 'datalake:drive-docs',
      createdByUserId: 'user-1',
      origin: 'connector-fed',
    });
    expect(lake.origin).toBe('connector-fed');
  });

  it('rejects an unknown origin', async () => {
    await expect(
      DataLakeModel.create({
        name: 'Bad',
        slug: 'bad-origin',
        fileTagPrefix: 'bad:',
        datalakeTag: 'datalake:bad-origin',
        createdByUserId: 'user-1',
        origin: 'machine-fed',
      })
    ).rejects.toThrow();
  });
});

describe('DataLakeRepository - pendingConnector', () => {
  setupMongoTest();

  it.each(['github', 'googleDrive'] as const)('round-trips %s', async connector => {
    const created = await dataLakeRepository.create(
      baseLake({ slug: `pending-${connector}`, pendingConnector: connector })
    );
    const found = await dataLakeRepository.findById(created.id);
    expect(found?.pendingConnector).toBe(connector);
  });

  it('rejects a value outside the connector enum', async () => {
    await expect(
      DataLakeModel.create({
        name: 'Bad',
        slug: 'bad-pending-connector',
        fileTagPrefix: 'bad:',
        datalakeTag: 'datalake:bad-pending-connector',
        createdByUserId: 'user-1',
        pendingConnector: 'dropbox',
      })
    ).rejects.toThrow();
  });

  it('reads back undefined on a lake created without it, and clearing it is a no-op', async () => {
    const created = await dataLakeRepository.create(baseLake({ slug: 'no-pending-connector' }));
    expect((await dataLakeRepository.findById(created.id))?.pendingConnector).toBeUndefined();

    await expect(dataLakeRepository.clearPendingConnector(created.id)).resolves.toBeUndefined();
    expect((await dataLakeRepository.findById(created.id))?.pendingConnector).toBeUndefined();
  });

  it('clearPendingConnector removes the key rather than writing null', async () => {
    const created = await dataLakeRepository.create(baseLake({ slug: 'clear-pending', pendingConnector: 'github' }));

    await dataLakeRepository.clearPendingConnector(created.id);

    const raw = await DataLakeModel.collection.findOne({ _id: new mongoose.Types.ObjectId(created.id) });
    expect(raw).not.toBeNull();
    expect(raw).not.toHaveProperty('pendingConnector');
  });
});

describe('DataLakeRepository - renameIfPlaceholderAndClearPending', () => {
  setupMongoTest();
  const PLACEHOLDER = 'Placeholder lake';

  it('renames a placeholder lake and clears its pending connector, leaving slug and tags alone', async () => {
    const created = await dataLakeRepository.create(
      baseLake({ slug: 'gh-placeholder', name: PLACEHOLDER, pendingConnector: 'github' })
    );

    const before = await dataLakeRepository.renameIfPlaceholderAndClearPending(created.id, PLACEHOLDER, 'acme/repo');

    expect(before?.name).toBe(PLACEHOLDER);
    const after = await DataLakeModel.findById(created.id).lean();
    expect(after?.name).toBe('acme/repo');
    expect(after).not.toHaveProperty('pendingConnector');
    expect(after?.slug).toBe(created.slug);
    expect(after?.datalakeTag).toBe(created.datalakeTag);
    expect(after?.fileTagPrefix).toBe(created.fileTagPrefix);
  });

  it('keeps a name the user already changed but still clears the pending connector', async () => {
    const created = await dataLakeRepository.create(
      baseLake({ slug: 'gh-renamed', name: 'My own name', pendingConnector: 'github' })
    );

    await expect(
      dataLakeRepository.renameIfPlaceholderAndClearPending(created.id, PLACEHOLDER, 'acme/repo')
    ).resolves.toBeNull();

    const after = await DataLakeModel.findById(created.id).lean();
    expect(after?.name).toBe('My own name');
    expect(after).not.toHaveProperty('pendingConnector');
  });
});
