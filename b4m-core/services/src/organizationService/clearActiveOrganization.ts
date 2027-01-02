import { z } from 'zod';
import { IUserDocument, IUserRepository, secureParameters, ForbiddenError } from '@bike4mind/common';

const clearActiveOrganizationSchema = z.object({
  userId: z.string().min(1),
});

type ClearActiveOrganizationParameters = z.infer<typeof clearActiveOrganizationSchema>;

interface ClearActiveOrganizationAdapters {
  db: {
    users: Pick<IUserRepository, 'resetPayer'>;
  };
}

/**
 * Clears a user's saved payer (`user.organizationId`), returning them to personal credits as if they
 * had never chosen, so the next organization they join can pay for them. Changes no membership, group
 * or ownership, and no team access: that follows membership, not the payer.
 *
 * authz: the user themselves, or a platform admin clearing another user's saved payer.
 */
export const clearActiveOrganization = async (
  actingUser: IUserDocument,
  parameters: ClearActiveOrganizationParameters,
  adapters: ClearActiveOrganizationAdapters
): Promise<void> => {
  const { userId } = secureParameters(parameters, clearActiveOrganizationSchema);

  if (actingUser.id !== userId && !actingUser.isAdmin) {
    throw new ForbiddenError("Not authorized to clear this user's active organization");
  }

  await adapters.db.users.resetPayer(userId);
};
