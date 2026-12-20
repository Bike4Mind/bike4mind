import { describe, it, expect, vi } from 'vitest';
import type { IGroupDocument, IUserDocument } from '@bike4mind/common';
import { resolveGroupTypesForUser } from './resolveGroupTypesForUser';

// Besides the self-serve team type the real catalog holds one type, so these tests use a generic
// two-type catalog to exercise priority ordering and multi-type diffs.
vi.mock('@bike4mind/common', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/common')>();
  const TEST_CATALOG: Record<string, { key: string; label: string; description: string; priority: number }> = {
    sales: { key: 'sales', label: 'Sales', description: '', priority: 10 },
    support: { key: 'support', label: 'Support', description: '', priority: 20 },
  };
  return {
    ...actual,
    getGroupType: (key: string) => TEST_CATALOG[key],
    isKnownGroupType: (key: string) => key in TEST_CATALOG,
    unknownGroupTypeKeys: (keys: readonly string[]) => keys.filter(k => !(k in TEST_CATALOG)),
  };
});

const ORG = 'org-1';

// Minimal live-group shape as findByOrganization returns it (plain objects with the `id` virtual).
const group = (id: string, type: string, organizationId = ORG): IGroupDocument =>
  ({ id, type, organizationId, name: type, description: '' }) as unknown as IGroupDocument;

const user = (groups: string[] | null): Pick<IUserDocument, 'groups'> => ({ groups });
const admin = (groups: string[] | null): Pick<IUserDocument, 'groups'> & { isAdmin: boolean } => ({
  groups,
  isAdmin: true,
});

function makeAdapters(orgGroups: IGroupDocument[]) {
  const findByOrganization = vi.fn().mockResolvedValue(orgGroups);
  return { adapters: { db: { groups: { findByOrganization } } }, findByOrganization };
}

describe('resolveGroupTypesForUser (#1235)', () => {
  it('returns [] and never queries when the user has no groups', async () => {
    const { adapters, findByOrganization } = makeAdapters([]);
    await expect(resolveGroupTypesForUser({ user: user([]), organizationId: ORG }, adapters)).resolves.toEqual([]);
    await expect(resolveGroupTypesForUser({ user: user(null), organizationId: ORG }, adapters)).resolves.toEqual([]);
    expect(findByOrganization).not.toHaveBeenCalled();
  });

  it("maps the user's group ids to the catalog type keys of the org's live groups", async () => {
    const { adapters } = makeAdapters([group('g-sales', 'sales'), group('g-support', 'support')]);
    await expect(
      resolveGroupTypesForUser({ user: user(['g-sales', 'g-support']), organizationId: ORG }, adapters)
    ).resolves.toEqual(['sales', 'support']);
  });

  it('sorts by catalog priority (lower first), not membership order', async () => {
    // support=20, sales=10 -> sales must come first regardless of the order held.
    const { adapters } = makeAdapters([group('g-support', 'support'), group('g-sales', 'sales')]);
    await expect(
      resolveGroupTypesForUser({ user: user(['g-support', 'g-sales']), organizationId: ORG }, adapters)
    ).resolves.toEqual(['sales', 'support']);
  });

  it('excludes group ids the user holds that do not belong to this org (cross-tenant / stale)', async () => {
    // The org only has the sales group; the user also carries a foreign id not returned by this org.
    const { adapters } = makeAdapters([group('g-sales', 'sales')]);
    await expect(
      resolveGroupTypesForUser({ user: user(['g-sales', 'g-other-org']), organizationId: ORG }, adapters)
    ).resolves.toEqual(['sales']);
  });

  it('drops a group whose type is not in the catalog (e.g. a retired type)', async () => {
    const { adapters } = makeAdapters([group('g-sales', 'sales'), group('g-legacy', 'retired:type')]);
    await expect(
      resolveGroupTypesForUser({ user: user(['g-sales', 'g-legacy']), organizationId: ORG }, adapters)
    ).resolves.toEqual(['sales']);
  });

  it('returns membership only for groups the user is actually in', async () => {
    // Org has both types, but the user is only in support.
    const { adapters } = makeAdapters([group('g-sales', 'sales'), group('g-support', 'support')]);
    await expect(
      resolveGroupTypesForUser({ user: user(['g-support']), organizationId: ORG }, adapters)
    ).resolves.toEqual(['support']);
  });

  describe('platform-admin override (#1236)', () => {
    it('resolves AS the override types without a membership read when an admin overrides their own target org', async () => {
      // Admin holds no groups; the override alone confers the types, and priority sort still applies.
      const { adapters, findByOrganization } = makeAdapters([]);
      await expect(
        resolveGroupTypesForUser(
          {
            user: admin([]),
            organizationId: ORG,
            override: { organizationId: ORG, groupTypes: ['support', 'sales'] },
          },
          adapters
        )
      ).resolves.toEqual(['sales', 'support']);
      expect(findByOrganization).not.toHaveBeenCalled();
    });

    it('drops unknown override keys and de-duplicates', async () => {
      const { adapters } = makeAdapters([]);
      await expect(
        resolveGroupTypesForUser(
          {
            user: admin([]),
            organizationId: ORG,
            override: { organizationId: ORG, groupTypes: ['sales', 'sales', 'not-a-real-type'] },
          },
          adapters
        )
      ).resolves.toEqual(['sales']);
    });

    it('ignores the override for a non-admin, falling back to real membership', async () => {
      const { adapters } = makeAdapters([group('g-support', 'support')]);
      await expect(
        resolveGroupTypesForUser(
          { user: user(['g-support']), organizationId: ORG, override: { organizationId: ORG, groupTypes: ['sales'] } },
          adapters
        )
      ).resolves.toEqual(['support']);
    });

    it('logs the applied override, naming the org and the resolved types', async () => {
      // The return type is a bare string[], so the log line is the only downstream evidence that a
      // resolution came from an override rather than from real membership.
      const { adapters } = makeAdapters([]);
      const info = vi.fn();
      await resolveGroupTypesForUser(
        { user: admin([]), organizationId: ORG, override: { organizationId: ORG, groupTypes: ['sales'] } },
        { ...adapters, logger: { info } }
      );
      expect(info).toHaveBeenCalledTimes(1);
      expect(info.mock.calls[0][0]).toContain(ORG);
      expect(info.mock.calls[0][0]).toContain('[sales]');
    });

    it('names dropped unknown keys in the log line so a typo is not silent', async () => {
      const { adapters } = makeAdapters([]);
      const info = vi.fn();
      await expect(
        resolveGroupTypesForUser(
          { user: admin([]), organizationId: ORG, override: { organizationId: ORG, groupTypes: ['saels'] } },
          { ...adapters, logger: { info } }
        )
      ).resolves.toEqual([]);
      expect(info.mock.calls[0][0]).toContain('saels');
    });

    it('logs nothing when the override is ignored', async () => {
      const { adapters } = makeAdapters([group('g-support', 'support')]);
      const info = vi.fn();
      await resolveGroupTypesForUser(
        { user: user(['g-support']), organizationId: ORG, override: { organizationId: ORG, groupTypes: ['sales'] } },
        { ...adapters, logger: { info } }
      );
      expect(info).not.toHaveBeenCalled();
    });

    it('ignores an override scoped to a different org, falling back to real membership', async () => {
      const { adapters } = makeAdapters([group('g-support', 'support')]);
      await expect(
        resolveGroupTypesForUser(
          {
            user: admin(['g-support']),
            organizationId: ORG,
            override: { organizationId: 'org-other', groupTypes: ['sales'] },
          },
          adapters
        )
      ).resolves.toEqual(['support']);
    });
  });
});
