import type { IOrganizationDocument } from '@bike4mind/common';
import { verifyOrgPermission } from '@bike4mind/server-utils/utils/orgAccess';
import { BadRequestError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { z } from 'zod';

export const ORG_SPACES_LIMIT = 500;

export const ORG_SPACES_RATE_LIMIT = { limit: 120, windowMs: 60_000, bucket: 'organizations/spaces' } as const;

const objectIdSchema = z.string().regex(/^[a-f0-9]{24}$/i);

export const orgSpacesPathId = (value: unknown, label: string): string => {
  const parsed = objectIdSchema.safeParse(value);
  if (!parsed.success) throw new BadRequestError(`Invalid ${label}`);
  return parsed.data;
};

/** `manageMembers`, as the Domains routes require. A missing, unauthorized or personal org all answer NotFound. */
export async function loadOrgForSpacesAdmin(
  actor: { id: string; isAdmin: boolean },
  organizationId: string
): Promise<IOrganizationDocument> {
  const organization = await verifyOrgPermission(actor, organizationId, 'manageMembers');
  if (organization.personal) throw new NotFoundError('Organization not found');
  return organization;
}

/** The roster the Members tab shows: the owner plus every `users[]` row. */
export const orgMemberIdSet = (organization: Pick<IOrganizationDocument, 'userId' | 'users'>): Set<string> =>
  new Set([organization.userId, ...organization.users.map(member => member.userId)]);
