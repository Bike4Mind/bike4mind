import {
  adminGearClaimsSchema,
  BadRequestError,
  CREDITS_PAGE_READ,
  ForbiddenError,
  NotFoundError,
} from '@bike4mind/common';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import { signupGrantActorBlock } from '@server/credits/signupGrantAdminAction';
import { adminApi } from '@server/middlewares/adminApi';
import { listGearClaims } from '@server/services/gears/claimReset';
import { respond } from '@server/utils/respond';

/** GET /api/admin/users/[userId]/gear-claims: the user's gear reward and campaign bonus claims, for the Credits tab. */
const handler = adminApi({
  auth: 'jwtOnly',
  adminPermissions: { GET: [...CREDITS_PAGE_READ, 'gears:reset_claims'] },
}).get(async (req, res) => {
  const { userId } = req.query;
  if (typeof userId !== 'string' || !userId) throw new BadRequestError('Invalid user ID');
  if (!req.user) throw new ForbiddenError('Authentication required');
  const account = await userRepository.findById(userId);
  if (!account) throw new NotFoundError('User not found');

  const claims = await listGearClaims(account.id, {
    balance: account.currentCredits ?? 0,
    actorBlock: signupGrantActorBlock(req.user, account, 'reset gear claims of'),
  });
  return respond(res, adminGearClaimsSchema, claims);
});

export const config = { api: { externalResolver: true } };
export default handler;
