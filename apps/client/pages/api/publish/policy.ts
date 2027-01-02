import { z } from 'zod';
import { baseApi } from '@server/middlewares/baseApi';
import { artifactRepository, sessionRepository, organizationRepository } from '@bike4mind/database';
import {
  NotFoundError,
  organizationSharingPolicy,
  PUBLIC_SHARING_BLOCKED,
  EXTERNAL_SHARING_BLOCKED,
  type OrganizationSharingPolicy,
} from '@bike4mind/common';
import { getRequestMembershipOrgIds } from '@bike4mind/server-utils/dataLakes/requestMembership';

const QuerySchema = z.object({
  artifactId: z.string().optional(),
  sessionId: z.string().optional(),
  organizationId: z
    .string()
    .regex(/^[a-f0-9]{24}$/)
    .optional(),
});

function blockedReason(org: { sharingPolicy?: OrganizationSharingPolicy }): string | null {
  const policy = organizationSharingPolicy(org);
  if (!policy.allowPublicLinks) return PUBLIC_SHARING_BLOCKED;
  return policy.allowExternalSharing ? null : EXTERNAL_SHARING_BLOCKED;
}

async function readBlockedReason(organizationId: string): Promise<string | null> {
  const org = await organizationRepository.findById(organizationId);
  if (!org) throw new NotFoundError('Organization not found');
  return blockedReason(org);
}

/**
 * Whether public links are allowed for the caller's own content (`artifactId` or `sessionId`), with the
 * organization it belongs to, or for pages of an organization they are in (`organizationId` alone).
 */
export default baseApi({ auth: 'jwtOnly' }).get(async (req, res) => {
  const { artifactId, sessionId, organizationId } = QuerySchema.parse(req.query);
  if (organizationId) {
    const memberOrgIds = await getRequestMembershipOrgIds(req);
    if (!memberOrgIds.includes(organizationId)) throw new NotFoundError('Organization not found');
    return res.json({ publicLinkBlockedReason: await readBlockedReason(organizationId) });
  }
  const content = artifactId
    ? await artifactRepository.findOne({ id: artifactId, userId: req.user.id, deletedAt: null })
    : sessionId
      ? await sessionRepository.findByIdAndUserId(sessionId, req.user.id)
      : null;
  if (!content) throw new NotFoundError('Content not found');
  const contentOrganizationId = content.organizationId ? String(content.organizationId) : null;
  return res.json({
    publicLinkBlockedReason: contentOrganizationId ? await readBlockedReason(contentOrganizationId) : null,
    contentOrganizationId,
  });
});

export const config = { api: { externalResolver: true } };
