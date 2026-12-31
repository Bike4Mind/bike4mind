import type { IOrganizationDocument, IUserDocument } from '@bike4mind/common';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';

type PayerOwner = Pick<IUserDocument, 'id'> & { organizationId?: unknown };

/**
 * The organization a user's saved payer (`user.organizationId`) names, or undefined for personal credits.
 * It pays for work that names no account. Checked against current membership on every read, platform
 * admins included, so read the payer here and never from `user.organizationId`.
 */
export async function savedPayerOrgId(
  user: PayerOwner | null | undefined,
  readMemberOrgIds: (userId: string) => Promise<string[]> = userId =>
    organizationRepository.findMembershipOrgIds(userId)
): Promise<string | undefined> {
  const saved = user?.organizationId ? String(user.organizationId) : undefined;
  if (!user || !saved) return undefined;
  const memberOrgIds = await readMemberOrgIds(user.id);
  return memberOrgIds.includes(saved) ? saved : undefined;
}

/** savedPayerOrgId as the organization document, or null when the user pays. */
export async function savedPayerOrg(user: PayerOwner | null | undefined): Promise<IOrganizationDocument | null> {
  const organizationId = await savedPayerOrgId(user);
  return organizationId ? organizationRepository.findById(organizationId) : null;
}
