import { IInviteDocument, IInviteRepository, IUserDocument } from '@bike4mind/common';
import { z } from 'zod';

// Ceiling matches what the service actually accepts (and what the GET /api/invites
// route validates): the caller's full pending set, up to 1000 per page.
export const listOwnPendingInvitesSchema = z.object({
  limit: z.number().min(1).max(1000).prefault(1000),
  page: z.number().min(1).prefault(1),
});

interface ListOwnPendingInvitesAdapters {
  db: {
    invites: IInviteRepository;
  };
}

export const listOwnPendingInvites = async (
  user: IUserDocument,
  params: z.infer<typeof listOwnPendingInvitesSchema>,
  { db }: ListOwnPendingInvitesAdapters
): Promise<{ data: IInviteDocument[]; total: number }> => {
  // Matching is by the user's stored email (resolved inside the repository), so
  // the email argument is no longer passed.
  const [total, data] = await Promise.all([
    db.invites.countPendingByUserId(user.id),
    db.invites.findAllByPendingUserIdOrEmail(user.id, { limit: params.limit, page: params.page }),
  ]);

  return { data, total };
};
