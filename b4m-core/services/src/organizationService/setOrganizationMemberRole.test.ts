import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setOrganizationMemberRole } from './setOrganizationMemberRole';
import {
  type OrgPermission,
  type OrgRoleRef,
  IOrganizationDocument,
  IUserDocument,
  Permission,
} from '@bike4mind/common';
import { BadRequestError, ForbiddenError, NotFoundError } from '@bike4mind/utils';

describe('organizationService - setOrganizationMemberRole', () => {
  const owner = { id: 'owner1', isAdmin: false } as IUserDocument;
  const coOwner = { id: 'co1', isAdmin: false } as IUserDocument;
  const manager = { id: 'admin1', isAdmin: false } as IUserDocument;
  const billingManager = { id: 'billing1', isAdmin: false } as IUserDocument;
  const plainMember = { id: 'user2', isAdmin: false } as IUserDocument;
  const platformAdmin = { id: 'staff1', isAdmin: true } as IUserDocument;

  const builtIn = (role: string) => ({ ref: role, name: role });
  const customRole = (id: string, name: string, permissions: OrgPermission[], memberUserIds: string[]) => ({
    id,
    name,
    description: '',
    permissions,
    memberUserIds,
  });

  const freshOrg = (over: Partial<IOrganizationDocument> = {}) =>
    ({
      id: 'org1',
      name: 'Team',
      userId: 'owner1',
      personal: false,
      users: [
        { userId: 'co1', permissions: [Permission.read] },
        { userId: 'co2', permissions: [Permission.read] },
        { userId: 'admin1', permissions: [Permission.read] },
        { userId: 'billing1', permissions: [Permission.read] },
        { userId: 'user2', permissions: [Permission.read] },
        { userId: 'user3', permissions: [Permission.read] },
        { userId: 'norights', permissions: [] },
      ],
      coOwnerUserIds: ['co1', 'co2'],
      adminUserIds: ['admin1'],
      billingManagerUserIds: ['billing1'],
      ...over,
    }) as IOrganizationDocument;

  let org: IOrganizationDocument;

  const buildAdapters = () => ({
    db: {
      organizations: {
        findById: vi.fn(async (): Promise<IOrganizationDocument | null> => org),
        setMemberRole: vi.fn(async (_orgId: string, userId: string, role: OrgRoleRef) => {
          const without = (ids: string[] = []) => ids.filter(id => id !== userId);
          org = {
            ...org,
            coOwnerUserIds: role === 'coOwner' ? [...without(org.coOwnerUserIds), userId] : without(org.coOwnerUserIds),
            adminUserIds: role === 'manager' ? [...without(org.adminUserIds), userId] : without(org.adminUserIds),
            billingManagerUserIds:
              role === 'billingManager'
                ? [...without(org.billingManagerUserIds), userId]
                : without(org.billingManagerUserIds),
            customRoles: org.customRoles?.map(custom => ({
              ...custom,
              memberUserIds:
                custom.id === role ? [...without(custom.memberUserIds), userId] : without(custom.memberUserIds),
            })),
          } as IOrganizationDocument;
          return true;
        }),
      },
    },
  });
  let adapters: ReturnType<typeof buildAdapters>;

  beforeEach(() => {
    org = freshOrg();
    adapters = buildAdapters();
  });

  const run = (actor: IUserDocument, userId: string, role: OrgRoleRef) =>
    setOrganizationMemberRole(actor, { organizationId: 'org1', userId, role }, adapters);

  it('lets the owner make a member a billing manager', async () => {
    const change = await run(owner, 'user2', 'billingManager');

    expect(adapters.db.organizations.setMemberRole).toHaveBeenCalledWith('org1', 'user2', 'billingManager');
    expect(change).toMatchObject({ previousRole: builtIn('member'), role: builtIn('billingManager'), changed: true });
    expect(change.organization.billingManagerUserIds).toEqual(['billing1', 'user2']);
  });

  it('lets the owner move a manager to member', async () => {
    const change = await run(owner, 'admin1', 'member');

    expect(change).toMatchObject({ previousRole: builtIn('manager'), role: builtIn('member'), changed: true });
    expect(change.organization.adminUserIds).toEqual([]);
  });

  it('lets a platform admin who is not on the roster assign a role', async () => {
    await expect(run(platformAdmin, 'user2', 'manager')).resolves.toMatchObject({ changed: true });
  });

  it('lets a manager make a member a manager', async () => {
    await expect(run(manager, 'user2', 'manager')).resolves.toMatchObject({ role: builtIn('manager'), changed: true });
  });

  it.each([
    ['a billing manager role', 'user2', 'billingManager'],
    ['a demotion of a billing manager', 'billing1', 'member'],
  ] as const)('refuses a manager %s without writing', async (_label, target, role) => {
    await expect(run(manager, target, role)).rejects.toThrow(ForbiddenError);
    expect(adapters.db.organizations.setMemberRole).not.toHaveBeenCalled();
  });

  it.each([
    ['a billing manager', billingManager],
    ['a plain member', plainMember],
  ])('answers %s like a missing org', async (_label, actor) => {
    await expect(run(actor, 'user3', 'manager')).rejects.toThrow(NotFoundError);
    expect(adapters.db.organizations.setMemberRole).not.toHaveBeenCalled();
  });

  it.each([
    ['user2', 'coOwner'],
    ['user2', 'manager'],
    ['user2', 'billingManager'],
    ['admin1', 'coOwner'],
    ['admin1', 'member'],
    ['billing1', 'manager'],
  ] as const)('lets a co-owner give %s the role %s', async (target, role) => {
    await expect(run(coOwner, target, role)).resolves.toMatchObject({ role: builtIn(role), changed: true });
  });

  it.each(['manager', 'member', 'coOwner'] as const)(
    'refuses a co-owner changing another co-owner to %s',
    async role => {
      await expect(run(coOwner, 'co2', role)).rejects.toThrow(ForbiddenError);
      expect(adapters.db.organizations.setMemberRole).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['the owner', owner],
    ['a platform admin', platformAdmin],
  ])('lets %s remove the co-owner role', async (_label, actor) => {
    await expect(run(actor, 'co2', 'member')).resolves.toMatchObject({
      previousRole: builtIn('coOwner'),
      changed: true,
    });
  });

  it('refuses a manager making anyone a co-owner', async () => {
    await expect(run(manager, 'user2', 'coOwner')).rejects.toThrow(ForbiddenError);
  });

  it('gives a former co-owner who is off the roster nothing', async () => {
    org = freshOrg({ users: freshOrg().users.filter(row => row.userId !== 'co1') });
    await expect(run(coOwner, 'user2', 'manager')).rejects.toThrow(NotFoundError);
    await expect(run(coOwner, 'co1', 'member')).rejects.toThrow(NotFoundError);
  });

  it.each([
    ['co-owner', coOwner, 'coOwner'],
    ['manager', manager, 'manager'],
    ['billing manager', billingManager, 'billingManager'],
  ] as const)('lets a %s step down to member, and nothing more', async (_label, actor, previousRole) => {
    await expect(run(actor, actor.id, 'member')).resolves.toMatchObject({
      previousRole: builtIn(previousRole),
      role: builtIn('member'),
      changed: true,
    });
    // Now a plain member, so the way back needs someone who manages roles.
    await expect(run(actor, actor.id, previousRole)).rejects.toThrow(NotFoundError);
  });

  it('does not let the owner step down', async () => {
    await expect(run(owner, owner.id, 'member')).rejects.toThrow(BadRequestError);
    expect(adapters.db.organizations.setMemberRole).not.toHaveBeenCalled();
  });

  it("refuses to change the owner's role", async () => {
    await expect(run(owner, 'owner1', 'member')).rejects.toThrow(BadRequestError);
  });

  it('refuses someone off the roster', async () => {
    await expect(run(owner, 'outsider', 'manager')).rejects.toThrow(BadRequestError);
  });

  it('refuses a role for a row that confers no membership, but allows member', async () => {
    await expect(run(owner, 'norights', 'manager')).rejects.toThrow(BadRequestError);
    await expect(run(owner, 'norights', 'member')).resolves.toMatchObject({ changed: false });
  });

  it('refuses a personal organization', async () => {
    org = freshOrg({ personal: true });
    await expect(run(owner, 'user2', 'manager')).rejects.toThrow(BadRequestError);
  });

  it('reports a no-op without writing', async () => {
    const change = await run(owner, 'admin1', 'manager');

    expect(change.changed).toBe(false);
    expect(adapters.db.organizations.setMemberRole).not.toHaveBeenCalled();
  });

  it('refuses when the member was removed between the read and the write', async () => {
    adapters.db.organizations.setMemberRole.mockResolvedValueOnce(false);
    await expect(run(owner, 'user2', 'manager')).rejects.toThrow(BadRequestError);
  });

  it('answers a missing org with NotFoundError', async () => {
    adapters.db.organizations.findById.mockResolvedValueOnce(null);
    await expect(run(owner, 'user2', 'manager')).rejects.toThrow(NotFoundError);
  });

  describe('custom roles', () => {
    const lead = { id: 'lead1', isAdmin: false } as IUserDocument;
    const row = (userId: string) => ({ userId, permissions: [Permission.read] });

    beforeEach(() => {
      const base = freshOrg();
      org = freshOrg({
        users: [...base.users, row('lead1'), row('billingLead1'), row('auditor1')],
        customRoles: [
          customRole('r-lead', 'Team lead', ['manageMembers', 'manageRoles', 'viewUsage'], ['lead1', 'former1']),
          customRole('r-billing', 'Billing lead', ['manageBilling', 'manageRoles'], ['billingLead1']),
          customRole('r-audit', 'Auditor', ['viewAudit'], ['auditor1']),
          customRole('r-usage', 'Usage reader', ['viewUsage'], []),
        ],
      });
    });

    it('gives a custom role in place of the previous one, and names both', async () => {
      const change = await run(owner, 'admin1', 'r-audit');
      expect(change).toMatchObject({
        previousRole: builtIn('manager'),
        role: { ref: 'r-audit', name: 'Auditor' },
        changed: true,
      });
      expect(change.organization.adminUserIds).toEqual([]);
      const next = await run(owner, 'admin1', 'r-usage');
      expect(next.previousRole).toEqual({ ref: 'r-audit', name: 'Auditor' });
    });

    it('treats the same custom role as a no-op, and another custom role as a change', async () => {
      await expect(run(owner, 'auditor1', 'r-audit')).resolves.toMatchObject({ changed: false });
      await expect(run(owner, 'auditor1', 'r-usage')).resolves.toMatchObject({ changed: true });
    });

    it('lets a manager give a member a role whose permissions they hold', async () => {
      await expect(run(manager, 'user2', 'r-usage')).resolves.toMatchObject({ changed: true });
    });

    it.each([
      ['a manager', manager, 'user2', 'r-billing'],
      ['a manager on another role holder', manager, 'auditor1', 'r-usage'],
      ['a custom role holder', lead, 'user2', 'r-billing'],
      ['a custom role holder', lead, 'user2', 'manager'],
      ['a custom role holder', lead, 'user2', 'coOwner'],
      ['a holder on someone with a permission they lack', lead, 'auditor1', 'member'],
      ['a holder on someone with a permission they lack', lead, 'billingLead1', 'r-usage'],
      ['a holder on a co-owner', lead, 'co1', 'member'],
    ] as const)('refuses %s giving %s the role %s', async (_label, actor, target, role) => {
      await expect(run(actor, target, role)).rejects.toThrow(ForbiddenError);
      expect(adapters.db.organizations.setMemberRole).not.toHaveBeenCalled();
    });

    it('refuses a role that does not exist', async () => {
      await expect(run(owner, 'user2', 'r-gone')).rejects.toThrow('That role no longer exists');
      await expect(run(owner, 'user2', 'owner')).rejects.toThrow(BadRequestError);
    });

    it.each([
      ['a holder without manageMembers or manageRoles', { id: 'auditor1' }],
      ['a former member still on the holder list', { id: 'former1' }],
    ])('answers %s like a missing org', async (_label, actor) => {
      await expect(run(actor as IUserDocument, 'user2', 'r-usage')).rejects.toThrow(NotFoundError);
    });

    it('lets any custom role holder step down', async () => {
      const auditor = { id: 'auditor1', isAdmin: false } as IUserDocument;
      await expect(run(auditor, 'auditor1', 'member')).resolves.toMatchObject({
        previousRole: { ref: 'r-audit', name: 'Auditor' },
        role: builtIn('member'),
      });
    });
  });
});
