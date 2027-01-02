import { describe, it, expect } from 'vitest';
import { Permission, isOrgOwnerOrCurrentAdmin } from '@bike4mind/common';
import {
  canManageOrgConnectors,
  canManageOrgDomains,
  canManageOrgIntegrations,
  canManageOrgSettings,
  IntegrationSections,
  LEGACY_INTEGRATION_TABS,
  resolveIntegrationSection,
  visibleIntegrationSections,
  canViewOrgAnalysis,
  canViewOrgBilling,
  canViewOrgSpaces,
  canReadOrgPlan,
  canViewOrgUsage,
  OrganizationTabs,
  ORG_TAB_AUDIENCE,
  isOrgTabLocked,
  canOpenOrgGroups,
  canOpenOrgSettings,
  resolveAccessibleTab,
  resolveOrgTabView,
} from '../orgTabAccess';

/**
 * Tests the organization permission logic from /routes/organizations/$id.tsx.
 */
describe('Organization Permissions', () => {
  describe('canViewOrgAnalysis', () => {
    // The predicate $id.tsx runs, imported rather than re-declared: a copy here would pass whether
    // or not the page still agreed with it. Must match the feedback-report routes' server gate
    // (orgAccess.ts, verifyOrgPermission 'manageContent') - admin, org owner, or any manager.
    const org = {
      userId: 'owner123',
      adminUserIds: ['orgManager789'],
      users: [{ userId: 'orgManager789' }],
    };

    it('allows the org owner', () => {
      expect(canViewOrgAnalysis({ id: 'owner123' }, org)).toBe(true);
    });

    it('allows an org manager on the roster', () => {
      expect(canViewOrgAnalysis({ id: 'orgManager789' }, org)).toBe(true);
    });

    it('allows a platform admin who is neither owner nor manager', () => {
      expect(canViewOrgAnalysis({ id: 'someoneelse', isAdmin: true }, org)).toBe(true);
    });

    it('denies a plain member with manage permissions but no owner/manager role', () => {
      // A member can hold share/update (canManageOrg true) yet not be owner/manager;
      // verifyOrgPermission 'manageContent' would 404 them, so the tab must stay hidden.
      expect(canViewOrgAnalysis({ id: 'member456' }, { userId: 'owner123' })).toBe(false);
    });

    it('returns false when user or organization is missing', () => {
      expect(canViewOrgAnalysis(null, org)).toBe(false);
      expect(canViewOrgAnalysis({ id: 'owner123' }, null)).toBe(false);
    });
  });

  describe('canViewOrgUsage', () => {
    const org = { userId: 'owner', adminUserIds: ['manager', 'lapsed'], users: [{ userId: 'manager' }] };
    it('admits current managers to usage but not billing', () => {
      expect(canViewOrgUsage({ id: 'manager' }, org)).toBe(true);
      expect(canViewOrgBilling({ id: 'manager' }, org)).toBe(false);
    });
    it('admits a billing manager', () => {
      const withBilling = { ...org, billingManagerUserIds: ['billing'], users: [...org.users, { userId: 'billing' }] };
      expect(canViewOrgUsage({ id: 'billing' }, withBilling)).toBe(true);
    });
    it('denies former managers and unrelated users', () => {
      expect(canViewOrgUsage({ id: 'lapsed' }, org)).toBe(false);
      expect(canViewOrgUsage({ id: 'stranger' }, org)).toBe(false);
    });
  });

  describe.each([['canManageOrgIntegrations', canManageOrgIntegrations]])('%s', (_name, gate) => {
    const org = {
      userId: 'owner123',
      adminUserIds: ['orgManager789'],
      users: [{ userId: 'orgManager789' }],
    };

    it('allows the org owner', () => {
      expect(gate({ id: 'owner123' }, org)).toBe(true);
    });

    it('allows a platform admin who is not the owner', () => {
      expect(gate({ id: 'someoneelse', isAdmin: true }, org)).toBe(true);
    });

    it('denies an org manager', () => {
      expect(gate({ id: 'orgManager789' }, org)).toBe(false);
    });

    it('denies a stranger', () => {
      expect(gate({ id: 'stranger999' }, org)).toBe(false);
    });

    it('returns false when user or organization is missing', () => {
      expect(gate(null, org)).toBe(false);
      expect(gate({ id: 'owner123' }, null)).toBe(false);
    });
  });

  describe('canViewOrgBilling', () => {
    // The predicate $id.tsx runs, imported rather than re-declared. Gates the Billing tab, and must
    // match the three routes behind it - subscribe.ts, update-seats.ts and stripe/portal.ts - all
    // of which are owner-only.
    const org = { userId: 'owner123', adminUserIds: ['manager456'], users: [{ userId: 'manager456' }] };

    it('allows the billing owner', () => {
      expect(canViewOrgBilling({ id: 'owner123' }, org)).toBe(true);
    });

    // The case this gate exists for: member456 holds read+update, so canManageOrg is true for them,
    // and until the split they saw Subscribe, Manage Seats and Billing Portal - each of which the
    // server rejects.
    it('denies a member with manage permissions who is not the owner', () => {
      expect(canViewOrgBilling({ id: 'member456' }, org)).toBe(false);
    });

    it('denies the team manager, who may not buy or change seats', () => {
      expect(canViewOrgBilling({ id: 'manager456' }, org)).toBe(false);
    });

    // Every billing route gates on manageBilling, which a platform admin holds.
    it('allows a platform admin who is not the owner', () => {
      expect(canViewOrgBilling({ id: 'someoneelse', isAdmin: true }, org)).toBe(true);
    });

    it('denies a stranger', () => {
      expect(canViewOrgBilling({ id: 'stranger999' }, org)).toBe(false);
    });

    it('returns false when user or organization is missing', () => {
      expect(canViewOrgBilling(null, org)).toBe(false);
      expect(canViewOrgBilling({ id: 'owner123' }, null)).toBe(false);
    });
  });

  describe('canManageGroups Helper', () => {
    // $id.tsx gates the Groups tab on `!personal && isOrgOwnerOrCurrentAdmin`; this runs the real
    // predicate so the tab and assertCanManageOrgGroups cannot drift apart.
    const canManageGroups = (
      currentUser: { id: string; isAdmin?: boolean } | null,
      organization: {
        userId: string;
        personal?: boolean;
        adminUserIds?: string[];
        users?: Array<{ userId: string }>;
      } | null
    ): boolean => {
      if (!currentUser || !organization || organization.personal) return false;
      return isOrgOwnerOrCurrentAdmin(currentUser, organization);
    };

    const org = {
      userId: 'owner123',
      personal: false,
      adminUserIds: ['orgadmin456'],
      users: [{ userId: 'orgadmin456' }, { userId: 'member789' }],
    };

    it('allows the billing owner', () => {
      expect(canManageGroups({ id: 'owner123' }, org)).toBe(true);
    });

    it('allows a platform admin who is neither owner nor appointed', () => {
      expect(canManageGroups({ id: 'someoneelse', isAdmin: true }, org)).toBe(true);
    });

    it('allows an appointed org admin who is still a member', () => {
      expect(canManageGroups({ id: 'orgadmin456' }, org)).toBe(true);
    });

    // The membership conjunct. The server enforces it (groupMembership.test.ts: "forbids an
    // appointed org admin who is no longer a member of the org"), so the tab must hide too -
    // otherwise a stale adminUserIds entry gets a surface whose every write 403s.
    it('denies an appointed org admin who is no longer a member', () => {
      expect(canManageGroups({ id: 'orgadmin456' }, { ...org, users: [{ userId: 'member789' }] })).toBe(false);
    });

    it('denies a plain member', () => {
      expect(canManageGroups({ id: 'member789' }, org)).toBe(false);
    });

    it('denies a stranger', () => {
      expect(canManageGroups({ id: 'stranger999' }, org)).toBe(false);
    });

    it('denies everyone on a personal organization, including its owner', () => {
      expect(canManageGroups({ id: 'owner123' }, { ...org, personal: true })).toBe(false);
      expect(canManageGroups({ id: 'someoneelse', isAdmin: true }, { ...org, personal: true })).toBe(false);
    });

    it('returns false when user or organization is missing', () => {
      expect(canManageGroups(null, org)).toBe(false);
      expect(canManageGroups({ id: 'owner123' }, null)).toBe(false);
    });
  });

  describe('canSetAdmins Helper', () => {
    // Mirrors the canSetAdmins memo in $id.tsx and the PUT /organizations/:id/admins route: only
    // the billing owner or a platform admin may appoint org admins. An appointed org admin
    // deliberately cannot appoint others - that is the escalation the authz matrix forbids.
    const canSetAdmins = (
      currentUser: { id: string; isAdmin?: boolean } | null,
      organization: { userId: string; adminUserIds?: string[] } | null
    ): boolean => {
      if (!currentUser || !organization) return false;
      return Boolean(currentUser.isAdmin) || currentUser.id === organization.userId;
    };

    const org = { userId: 'owner123', adminUserIds: ['orgadmin456'] };

    it('allows the billing owner', () => {
      expect(canSetAdmins({ id: 'owner123' }, org)).toBe(true);
    });

    it('allows a platform admin', () => {
      expect(canSetAdmins({ id: 'someoneelse', isAdmin: true }, org)).toBe(true);
    });

    it('denies an appointed org admin - no self-service escalation', () => {
      expect(canSetAdmins({ id: 'orgadmin456' }, org)).toBe(false);
    });

    it('denies a stranger', () => {
      expect(canSetAdmins({ id: 'stranger999' }, org)).toBe(false);
    });
  });
});

describe('tabs opened by either of two permissions', () => {
  const holding = (permission: 'exportData' | 'managePolicies' | 'manageRoles' | 'manageMembers' | 'viewUsage') => ({
    userId: 'owner',
    users: [{ userId: 'u' }],
    customRoles: [{ id: 'r', name: 'R', permissions: [permission], memberUserIds: ['u'] }],
  });

  it.each([
    ['exportData', true],
    ['managePolicies', true],
    ['viewUsage', false],
  ] as const)('opens Settings for %s: %s', (permission, opens) => {
    expect(canOpenOrgSettings({ id: 'u' }, holding(permission))).toBe(opens);
  });

  it.each([
    ['manageRoles', true],
    ['manageMembers', true],
    ['viewUsage', false],
  ] as const)('opens Groups for %s: %s', (permission, opens) => {
    expect(canOpenOrgGroups({ id: 'u' }, holding(permission))).toBe(opens);
    expect(canOpenOrgGroups({ id: 'u' }, { ...holding(permission), personal: true })).toBe(false);
  });
});

describe('resolveAccessibleTab', () => {
  // The redirect the org page runs on every render. A ?tab= deep link is the only path that can
  // select a tab the TabList never rendered, so these cases are the gate, not a formality.
  const all = {
    canManageOrg: true,
    canViewUsage: true,
    canViewAnalysis: true,
    canManageIntegrations: true,
    canManageGroups: true,
    canViewBilling: true,
    canManageConnectors: true,
    canManageApiKeys: true,
    canManageDomains: true,
  };

  it('leaves a tab the caller may see alone', () => {
    expect(resolveAccessibleTab(OrganizationTabs.Analysis, all)).toBe(OrganizationTabs.Analysis);
    expect(resolveAccessibleTab(OrganizationTabs.Usage, all)).toBe(OrganizationTabs.Usage);
  });

  it('bounces a deep link to Analysis for someone who may not view it', () => {
    expect(resolveAccessibleTab(OrganizationTabs.Analysis, { ...all, canViewAnalysis: false })).toBe(
      OrganizationTabs.Overview
    );
  });

  it('keeps Usage and Analysis but bounces Billing for a manager', () => {
    const manager = { ...all, canViewUsage: true, canManageIntegrations: false, canViewBilling: false };
    expect(resolveAccessibleTab(OrganizationTabs.Usage, manager)).toBe(OrganizationTabs.Usage);
    expect(resolveAccessibleTab(OrganizationTabs.Billing, manager)).toBe(OrganizationTabs.Overview);
    expect(resolveAccessibleTab(OrganizationTabs.Analysis, manager)).toBe(OrganizationTabs.Analysis);
  });

  it('keeps Analysis reachable for someone who may view it but not manage the org', () => {
    expect(resolveAccessibleTab(OrganizationTabs.Analysis, { ...all, canManageOrg: false })).toBe(
      OrganizationTabs.Analysis
    );
  });

  // canManageOrg is deliberately NOT enough for Billing: a member holding share/update satisfies it
  // while every action on the tab is owner-only.
  it('bounces Billing for a caller who may manage the org but is not its owner', () => {
    expect(resolveAccessibleTab(OrganizationTabs.Billing, { ...all, canViewBilling: false })).toBe(
      OrganizationTabs.Overview
    );
  });

  // GitHub, Slack and Webhooks need manageIntegrations, which a manager does not hold; Connectors
  // needs managePolicies, which a manager does. The Integrations tab stands while any one of its sections does.
  it('bounces Integrations only when the caller may see none of its sections', () => {
    const none = { ...all, canManageIntegrations: false, canManageConnectors: false };
    expect(resolveAccessibleTab(OrganizationTabs.Integrations, none)).toBe(OrganizationTabs.Overview);
    expect(resolveAccessibleTab(OrganizationTabs.Integrations, { ...none, canManageConnectors: true })).toBe(
      OrganizationTabs.Integrations
    );
    expect(resolveAccessibleTab(OrganizationTabs.Integrations, { ...none, canManageIntegrations: true })).toBe(
      OrganizationTabs.Integrations
    );
  });

  it('keeps Integrations reachable for the owner whether or not canManageOrg holds', () => {
    expect(resolveAccessibleTab(OrganizationTabs.Integrations, { ...all, canManageOrg: false })).toBe(
      OrganizationTabs.Integrations
    );
  });

  it('keeps Settings reachable for that same caller', () => {
    const managing = { ...all, canViewBilling: false, canManageIntegrations: false };
    expect(resolveAccessibleTab(OrganizationTabs.Settings, managing)).toBe(OrganizationTabs.Settings);
  });

  it('still bounces the manage-pinned tabs and Groups', () => {
    expect(resolveAccessibleTab(OrganizationTabs.Settings, { ...all, canManageOrg: false })).toBe(
      OrganizationTabs.Overview
    );
    expect(resolveAccessibleTab(OrganizationTabs.Groups, { ...all, canManageGroups: false })).toBe(
      OrganizationTabs.Overview
    );
  });

  it('opens the API Keys tab only with manageKeys', () => {
    expect(resolveAccessibleTab(OrganizationTabs.ApiKeys, all)).toBe(OrganizationTabs.ApiKeys);
    expect(resolveAccessibleTab(OrganizationTabs.ApiKeys, { ...all, canManageApiKeys: false })).toBe(
      OrganizationTabs.Overview
    );
  });

  it('never bounces the tabs every member may see', () => {
    const none = {
      canManageOrg: false,
      canViewUsage: false,
      canViewAnalysis: false,
      canManageIntegrations: false,
      canManageDomains: false,
      canManageConnectors: false,
      canManageGroups: false,
      canViewBilling: false,
    };
    expect(resolveAccessibleTab(OrganizationTabs.Overview, none)).toBe(OrganizationTabs.Overview);
    expect(resolveAccessibleTab(OrganizationTabs.Members, none)).toBe(OrganizationTabs.Members);
  });
});

describe('canManageOrgConnectors', () => {
  // The Connectors tab fronts organizations/[id]/custom-mcp/*, which verifyOrgPermission 'managePolicies' gates to the
  // owner, a current manager or a platform admin.
  const org = {
    userId: 'owner1',
    adminUserIds: ['manager1', 'lapsed1'],
    users: [
      { userId: 'manager1', permissions: [Permission.read] },
      { userId: 'member1', permissions: [Permission.read, Permission.update] },
    ],
  };

  it('admits the owner, a current manager and a platform admin', () => {
    expect(canManageOrgConnectors({ id: 'owner1' }, org)).toBe(true);
    expect(canManageOrgConnectors({ id: 'manager1' }, org)).toBe(true);
    expect(canManageOrgConnectors({ id: 'stranger', isAdmin: true }, org)).toBe(true);
  });

  it('refuses a member with update permission, a manager no longer on the roster, and a stranger', () => {
    expect(canManageOrgConnectors({ id: 'member1' }, org)).toBe(false);
    expect(canManageOrgConnectors({ id: 'lapsed1' }, org)).toBe(false);
    expect(canManageOrgConnectors({ id: 'stranger' }, org)).toBe(false);
  });

  it('fails closed while the user or org is loading', () => {
    expect(canManageOrgConnectors(null, org)).toBe(false);
    expect(canManageOrgConnectors({ id: 'owner1' }, undefined)).toBe(false);
  });

  it('offers the Connectors section to a manager and the owner-only sections to the owner', () => {
    expect(visibleIntegrationSections({ canManageIntegrations: false, canManageConnectors: true })).toEqual([
      IntegrationSections.Connectors,
    ]);
    expect(visibleIntegrationSections({ canManageIntegrations: true, canManageConnectors: true })).toEqual([
      IntegrationSections.Slack,
      IntegrationSections.GitHub,
      IntegrationSections.Webhooks,
      IntegrationSections.Connectors,
    ]);
  });
});

describe('resolveIntegrationSection', () => {
  const owner = { canManageIntegrations: true, canManageConnectors: true };
  const manager = { canManageIntegrations: false, canManageConnectors: true };

  it('honours a requested section the caller may see', () => {
    expect(resolveIntegrationSection('webhooks', owner)).toBe(IntegrationSections.Webhooks);
  });

  it('falls back to the first visible section for a missing, unknown or hidden one', () => {
    expect(resolveIntegrationSection(undefined, owner)).toBe(IntegrationSections.Slack);
    expect(resolveIntegrationSection('nope', owner)).toBe(IntegrationSections.Slack);
    expect(resolveIntegrationSection('github', manager)).toBe(IntegrationSections.Connectors);
  });

  it('resolves to nothing when no section is visible', () => {
    expect(resolveIntegrationSection('github', { canManageIntegrations: false, canManageConnectors: false })).toBe(
      undefined
    );
  });
});

describe('LEGACY_INTEGRATION_TABS', () => {
  it('maps every pre-merge integration tab onto its section', () => {
    expect(LEGACY_INTEGRATION_TABS).toEqual({
      github: IntegrationSections.GitHub,
      webhooks: IntegrationSections.Webhooks,
      connectors: IntegrationSections.Connectors,
    });
  });
});

describe('canManageOrgSettings', () => {
  // Mirrors organizationService.update: owner, current manager or platform admin. A sharing-ACL
  // row never opens it.
  const org = {
    userId: 'owner1',
    adminUserIds: ['manager1', 'gone1'],
    users: [
      { userId: 'manager1', permissions: [Permission.read] },
      { userId: 'editor1', permissions: [Permission.read, Permission.update, Permission.share] },
      { userId: 'reader1', permissions: [Permission.read] },
    ],
  };

  it('admits the owner, a current manager and a platform admin', () => {
    expect(canManageOrgSettings({ id: 'owner1' }, org)).toBe(true);
    expect(canManageOrgSettings({ id: 'manager1' }, org)).toBe(true);
    expect(canManageOrgSettings({ id: 'admin9', isAdmin: true }, org)).toBe(true);
  });

  it('refuses a member holding update or share on the ACL row', () => {
    expect(canManageOrgSettings({ id: 'editor1' }, org)).toBe(false);
  });

  it('refuses a read-only member, a stale manager, a stranger, and a caller while loading', () => {
    expect(canManageOrgSettings({ id: 'reader1' }, org)).toBe(false);
    expect(canManageOrgSettings({ id: 'gone1' }, org)).toBe(false);
    expect(canManageOrgSettings({ id: 'stranger' }, org)).toBe(false);
    expect(canManageOrgSettings(null, org)).toBe(false);
    expect(canManageOrgSettings({ id: 'owner1' }, undefined)).toBe(false);
  });
});

describe('canManageOrgDomains', () => {
  // The Domains tab fronts organizations/[id]/domains/*, gated by canAdministerOrganization.
  const org = {
    userId: 'owner1',
    adminUserIds: ['manager1', 'lapsed1'],
    users: [
      { userId: 'manager1', permissions: [Permission.read] },
      { userId: 'member1', permissions: [Permission.read, Permission.update] },
    ],
  };

  it('admits the owner, a current manager and a platform admin', () => {
    expect(canManageOrgDomains({ id: 'owner1' }, org)).toBe(true);
    expect(canManageOrgDomains({ id: 'manager1' }, org)).toBe(true);
    expect(canManageOrgDomains({ id: 'stranger', isAdmin: true }, org)).toBe(true);
  });

  it('refuses a plain member, a manager no longer on the roster, a stranger, and a still-loading page', () => {
    expect(canManageOrgDomains({ id: 'member1' }, org)).toBe(false);
    expect(canManageOrgDomains({ id: 'lapsed1' }, org)).toBe(false);
    expect(canManageOrgDomains({ id: 'stranger' }, org)).toBe(false);
    expect(canManageOrgDomains(null, org)).toBe(false);
    expect(canManageOrgDomains({ id: 'owner1' }, undefined)).toBe(false);
  });

  it('refuses an orgs:manage delegate, as loadOrgForDomainAdmin does', () => {
    expect(canManageOrgDomains({ id: 'stranger', adminPermissions: ['orgs:manage'] }, org)).toBe(false);
  });

  it('hides the tab on a personal organization, even for its owner or a platform admin', () => {
    const personal = { ...org, personal: true };
    expect(canManageOrgDomains({ id: 'owner1' }, personal)).toBe(false);
    expect(canManageOrgDomains({ id: 'stranger', isAdmin: true }, personal)).toBe(false);
    expect(canManageOrgDomains({ id: 'owner1' }, { ...org, personal: false })).toBe(true);
  });

  it('bounces a ?tab=domains deep link to Overview for a caller who may not manage domains', () => {
    const access = {
      canManageOrg: true,
      canViewUsage: false,
      canViewAnalysis: true,
      canManageIntegrations: false,
      canManageGroups: false,
      canViewBilling: false,
      canManageConnectors: false,
      canManageDomains: false,
    };
    expect(resolveAccessibleTab(OrganizationTabs.Domains, access)).toBe(OrganizationTabs.Overview);
    expect(resolveAccessibleTab(OrganizationTabs.Domains, { ...access, canManageDomains: true })).toBe(
      OrganizationTabs.Domains
    );
  });
});

describe('resolveOrgTabView', () => {
  const manager = {
    canManageOrg: true,
    canViewUsage: true,
    canViewAnalysis: true,
    canManageIntegrations: false,
    canManageGroups: true,
    canViewBilling: false,
    canManageConnectors: true,
    canManageDomains: true,
    canViewAudit: true,
    seesLockedTabs: true,
  };
  const member = {
    ...manager,
    canViewUsage: false,
    canViewAnalysis: false,
    canManageGroups: false,
    canManageConnectors: false,
    canManageDomains: false,
    canViewAudit: false,
    seesLockedTabs: false,
  };

  it('keeps Billing selected but locked for a manager', () => {
    expect(resolveOrgTabView(OrganizationTabs.Billing, manager)).toEqual({
      tab: OrganizationTabs.Billing,
      locked: true,
    });
  });

  it('opens Billing unlocked for the owner', () => {
    expect(resolveOrgTabView(OrganizationTabs.Billing, { ...manager, canViewBilling: true })).toEqual({
      tab: OrganizationTabs.Billing,
      locked: false,
    });
  });

  it('reports the refused tab for a plain member, who gets no locked entries', () => {
    expect(resolveOrgTabView(OrganizationTabs.Billing, member)).toEqual({
      tab: OrganizationTabs.Overview,
      locked: false,
      denied: OrganizationTabs.Billing,
    });
    expect(resolveOrgTabView(OrganizationTabs.Usage, member).denied).toBe(OrganizationTabs.Usage);
  });

  it('reports nothing for a tab the caller may open', () => {
    expect(resolveOrgTabView(OrganizationTabs.Members, member)).toEqual({
      tab: OrganizationTabs.Members,
      locked: false,
    });
  });
});

describe('ORG_TAB_AUDIENCE', () => {
  it('pins the audience of every gated tab and leaves the open tabs out', () => {
    expect(ORG_TAB_AUDIENCE).toEqual({
      [OrganizationTabs.Roles]: 'owner',
      [OrganizationTabs.Groups]: 'managers',
      [OrganizationTabs.Usage]: 'managers',
      [OrganizationTabs.Analysis]: 'managers',
      [OrganizationTabs.Integrations]: 'managers',
      [OrganizationTabs.Domains]: 'managers',
      [OrganizationTabs.Spaces]: 'managers',
      [OrganizationTabs.ApiKeys]: 'managers',
      [OrganizationTabs.Audit]: 'managers',
      [OrganizationTabs.Settings]: 'managers',
      [OrganizationTabs.Billing]: 'owner',
    });
    for (const open of [OrganizationTabs.Overview, OrganizationTabs.Library, OrganizationTabs.Members]) {
      expect(ORG_TAB_AUDIENCE[open]).toBeUndefined();
    }
  });
});

describe('isOrgTabLocked for a platform admin who is not the owner', () => {
  const org = { userId: 'owner1', adminUserIds: [] as string[] };
  const staff = { id: 'staff1', isAdmin: true };

  // Built the way $id.tsx builds it.
  const access = {
    canManageOrg: true,
    canViewUsage: true,
    canViewAnalysis: true,
    canManageIntegrations: false,
    canManageGroups: true,
    canViewBilling: canViewOrgBilling(staff, org),
    canManageConnectors: true,
    canManageDomains: true,
    canViewAudit: true,
    seesLockedTabs: isOrgOwnerOrCurrentAdmin(staff, org),
  };

  it('shows the real Billing tab, not a locked entry', () => {
    expect(access.canViewBilling).toBe(true);
    expect(isOrgTabLocked(OrganizationTabs.Billing, access)).toBe(false);
  });
});

describe('canViewOrgSpaces', () => {
  const org = {
    userId: 'owner1',
    adminUserIds: ['manager1'],
    users: [
      { userId: 'manager1', permissions: [Permission.read] },
      { userId: 'member1', permissions: [Permission.read, Permission.update] },
    ],
  };

  it('admits the owner, a current manager and a platform admin', () => {
    expect(canViewOrgSpaces({ id: 'owner1' }, org)).toBe(true);
    expect(canViewOrgSpaces({ id: 'manager1' }, org)).toBe(true);
    expect(canViewOrgSpaces({ id: 'stranger', isAdmin: true }, org)).toBe(true);
  });

  it('admits an orgs:manage delegate, as loadOrgForSpacesAdmin does', () => {
    expect(canViewOrgSpaces({ id: 'stranger', adminPermissions: ['orgs:manage'] }, org)).toBe(true);
  });

  it('refuses a plain member, a stranger, a personal org and a still-loading page', () => {
    expect(canViewOrgSpaces({ id: 'member1' }, org)).toBe(false);
    expect(canViewOrgSpaces({ id: 'stranger' }, org)).toBe(false);
    expect(canViewOrgSpaces({ id: 'owner1' }, { ...org, personal: true })).toBe(false);
    expect(canViewOrgSpaces(null, org)).toBe(false);
  });

  it('redirects a deep link to Overview unless the page granted canViewSpaces', () => {
    const base = {
      canManageOrg: true,
      canViewUsage: true,
      canViewAnalysis: true,
      canManageIntegrations: true,
      canManageGroups: true,
      canViewBilling: true,
      canManageConnectors: true,
      canManageApiKeys: true,
      canManageDomains: true,
    };
    expect(resolveAccessibleTab(OrganizationTabs.Spaces, base)).toBe(OrganizationTabs.Overview);
    expect(resolveAccessibleTab(OrganizationTabs.Spaces, { ...base, canViewSpaces: true })).toBe(
      OrganizationTabs.Spaces
    );
    expect(ORG_TAB_AUDIENCE[OrganizationTabs.Spaces]).toBe('managers');
  });
});

describe('canReadOrgPlan', () => {
  // Mirrors verifyOrgMemberOrManager, the gate on subscriptions/organization/<id>.
  const org = {
    userId: 'owner1',
    adminUserIds: ['manager1'],
    users: [
      { userId: 'manager1', permissions: [Permission.read] },
      { userId: 'member1', permissions: [Permission.read, Permission.update] },
    ],
  };

  it('admits the owner, a member, a manager and a platform admin', () => {
    expect(canReadOrgPlan({ id: 'owner1' }, org)).toBe(true);
    expect(canReadOrgPlan({ id: 'member1' }, org)).toBe(true);
    expect(canReadOrgPlan({ id: 'manager1' }, org)).toBe(true);
    expect(canReadOrgPlan({ id: 'stranger', isAdmin: true }, org)).toBe(true);
  });

  it('refuses an orgs:manage delegate off the roster, a stranger and a still-loading page', () => {
    expect(canReadOrgPlan({ id: 'stranger', adminPermissions: ['orgs:manage'] }, org)).toBe(false);
    expect(canReadOrgPlan({ id: 'stranger' }, org)).toBe(false);
    expect(canReadOrgPlan(null, org)).toBe(false);
    expect(canReadOrgPlan({ id: 'owner1' }, undefined)).toBe(false);
  });
});
