import { workingOrganizationId, type IUserDocument } from '@bike4mind/common';
import { orgSlackWorkspaceRepository } from '@bike4mind/database/infra';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';

export type SlackOrganizations = {
  /** The saved payer's organization; undefined bills personal credits. */
  payerOrgId?: string;
  /** The organization whose model settings and team prompt apply; undefined uses personal defaults. */
  settingsOrgId?: string;
};

/**
 * Who pays for a Slack request and whose settings it uses. The workspace's own organization decides the
 * settings, for its current members only; the saved payer pays in every case.
 *
 * `installationId` is the id of the dev or organization workspace row that the verified request resolved to.
 */
export async function resolveSlackOrganizations(
  user: Pick<IUserDocument, 'id'> & { organizationId?: unknown },
  installationId: string | undefined
): Promise<SlackOrganizations> {
  const [memberOrgIds, orgWorkspace] = await Promise.all([
    organizationRepository.findMembershipOrgIds(user.id),
    installationId ? orgSlackWorkspaceRepository.findById(installationId) : null,
  ]);
  const saved = user.organizationId ? String(user.organizationId) : undefined;
  const payerOrgId = saved && memberOrgIds.includes(saved) ? saved : undefined;
  return {
    payerOrgId,
    settingsOrgId: workingOrganizationId({
      owningOrgId: orgWorkspace?.organizationId,
      selectedOrgId: payerOrgId,
      memberOrgIds,
    }),
  };
}
