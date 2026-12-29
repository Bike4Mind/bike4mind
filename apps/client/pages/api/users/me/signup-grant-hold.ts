import type { SignupGrantHoldResponse } from '@bike4mind/common';
import { userRepository } from '@bike4mind/database';
import { userService } from '@bike4mind/services';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import {
  heldGrantUnlocksAfterPayment,
  loadRiskReviewAutoApprovalRules,
} from '@bike4mind/server-utils/security/riskReviewAutoApproval';
import { baseApi } from '@server/middlewares/baseApi';

const RATE_LIMIT = 60;
const ONE_MINUTE_MS = 60 * 1000;

/**
 * GET /api/users/me/signup-grant-hold - whether the caller's signup credits are held, whether a settled
 * payment unlocks them, and whether paid credits work meanwhile (SignupGrantHoldResponse). First-party only, always about `req.user`. It never says why:
 * the user's own payload strips the grant assessment, so the client cannot derive this itself.
 */
const handler = baseApi({ auth: 'jwtOnly' })
  .use(rateLimit({ limit: RATE_LIMIT, windowMs: ONE_MINUTE_MS, bucket: 'signup-grant-hold' }))
  .get(async (req, res) => {
    const user = await userRepository.findById(req.user.id);
    const held = !!user && userService.isSignupGrantHeldForReview(user);
    const body: SignupGrantHoldResponse = {
      hold: held
        ? {
            unlocksAfterPayment: heldGrantUnlocksAfterPayment(user, await loadRiskReviewAutoApprovalRules()),
            paidCredits: userService.heldGrantPaidCreditsState(user),
          }
        : null,
    };
    res.setHeader('Cache-Control', 'private, no-store');
    return res.status(200).json(body);
  });

export const config = { api: { externalResolver: true } };

export default handler;
