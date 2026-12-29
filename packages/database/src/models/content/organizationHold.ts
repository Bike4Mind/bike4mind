import type { mongo } from 'mongoose';
import { Organization } from '../infra/admin/OrganizationModel';

/**
 * Write to the organization inside the caller's transaction, and return it, or null once it is deleted.
 *
 * The write is the point. Ending a membership, deleting the organization and every change to something it
 * owns all write here, so two of them running at the same time conflict: one retries and sees the other,
 * instead of committing on access that has just been taken away.
 */
export async function holdOrganization(organizationId: string, session: mongo.ClientSession) {
  return Organization.findOneAndUpdate(
    { _id: organizationId, deletedAt: null },
    { $set: { updatedAt: new Date() } },
    { session, returnDocument: 'after', runValidators: true }
  ).lean();
}
