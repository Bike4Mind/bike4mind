import { beforeEach, describe, expect, it, vi } from 'vitest';

const { findMembershipOrgIds, findWorkspace } = vi.hoisted(() => ({
  findMembershipOrgIds: vi.fn(),
  findWorkspace: vi.fn(),
}));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: { findMembershipOrgIds },
}));
vi.mock('@bike4mind/database/infra', () => ({ orgSlackWorkspaceRepository: { findById: findWorkspace } }));

import { resolveSlackOrganizations } from './slackOrganizations';

describe('resolveSlackOrganizations', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    findMembershipOrgIds.mockResolvedValue(['org-a', 'org-b']);
    findWorkspace.mockResolvedValue(null);
  });

  it("uses the workspace organization's settings while the saved payer pays", async () => {
    findWorkspace.mockResolvedValue({ organizationId: 'org-a' });
    await expect(resolveSlackOrganizations({ id: 'u', organizationId: 'org-b' }, 'ws')).resolves.toEqual({
      payerOrgId: 'org-b',
      settingsOrgId: 'org-a',
    });
    await expect(resolveSlackOrganizations({ id: 'u', organizationId: null }, 'ws')).resolves.toEqual({
      payerOrgId: undefined,
      settingsOrgId: 'org-a',
    });
  });

  it('gives personal defaults, not another organization, to someone who left the workspace organization', async () => {
    findWorkspace.mockResolvedValue({ organizationId: 'org-left' });
    await expect(resolveSlackOrganizations({ id: 'u', organizationId: 'org-b' }, 'ws')).resolves.toEqual({
      payerOrgId: 'org-b',
      settingsOrgId: undefined,
    });
  });

  it('uses the saved payer for a workspace no organization connected', async () => {
    await expect(resolveSlackOrganizations({ id: 'u', organizationId: 'org-b' }, 'dev-ws')).resolves.toEqual({
      payerOrgId: 'org-b',
      settingsOrgId: 'org-b',
    });
  });

  it('then the only organization, which does not become the payer', async () => {
    findMembershipOrgIds.mockResolvedValue(['org-a']);
    await expect(resolveSlackOrganizations({ id: 'u', organizationId: null }, undefined)).resolves.toEqual({
      payerOrgId: undefined,
      settingsOrgId: 'org-a',
    });
  });

  it('then personal defaults with several organizations and none implied', async () => {
    await expect(resolveSlackOrganizations({ id: 'u', organizationId: null }, undefined)).resolves.toEqual({
      payerOrgId: undefined,
      settingsOrgId: undefined,
    });
  });

  it('neither bills nor reads the settings of a saved organization the user left', async () => {
    await expect(resolveSlackOrganizations({ id: 'u', organizationId: 'org-left' }, undefined)).resolves.toEqual({
      payerOrgId: undefined,
      settingsOrgId: undefined,
    });
  });
});
