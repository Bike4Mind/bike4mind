import { RegInviteSource, isGrantPackageExpired, type IRegInviteDocument } from '@bike4mind/common';
import {
  grantPackageRepository,
  packageInviterAssignmentRepository,
  registrationInviteRepository,
} from '@bike4mind/database';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
  TooManyRequestsError,
} from '@bike4mind/server-utils/utils/errors';
import { outboundActionGate } from '@server/auth/assertOutboundActionAllowed';
import { isLiveInvite, resendDelegatedInvite } from '@server/invites/delegatedInvites';
import { assertCanSendInvites } from '@server/invites/inviteSenderChecks';
import { baseApi } from '@server/middlewares/baseApi';
import { reserveRecipientSendBudget } from '@server/utils/recipientSendLimits';

const handler = baseApi({ auth: 'jwtOnly' })
  .use(rateLimit({ limit: 10, windowMs: 60 * 60 * 1000, bucket: 'POST /api/reg-invites/delegated/[id]/resend' }))
  .post(outboundActionGate(), async (req, res) => {
    const { id } = req.query as { id?: string };
    if (!id) throw new BadRequestError('Invite id required');

    const invite = (await registrationInviteRepository.findById(id)) as IRegInviteDocument | null;
    if (!invite || invite.userId !== req.user.id || invite.source !== RegInviteSource.delegated) {
      throw new NotFoundError('Invite not found');
    }
    if (!isLiveInvite(invite, new Date())) throw new BadRequestError('This invite is no longer open');
    if (!invite.email) throw new BadRequestError('This invite has no address to send to');
    assertCanSendInvites(req.user, [invite.email], 'invites');

    let fallbackLanding: string | null | undefined;
    if (invite.grantPackageId) {
      const assignment = await packageInviterAssignmentRepository.findLive(req.user.id, invite.grantPackageId);
      if (!assignment) throw new NotFoundError('Invite not found');
      const pkg = await grantPackageRepository.findById(invite.grantPackageId);
      if (!pkg || !pkg.active || isGrantPackageExpired(pkg)) throw new BadRequestError('This package is not available');
      if (pkg.inviterDefaultPendingCap == null)
        throw new ForbiddenError('This package is not open to delegated invites');
      fallbackLanding = pkg.landingPath;
      if (!(await packageInviterAssignmentRepository.reserveAddresses(assignment.id, 1))) {
        throw new TooManyRequestsError('Daily invite address limit reached. Try again tomorrow.');
      }
    }
    const recipientRefused = await reserveRecipientSendBudget([invite.email]);
    if (recipientRefused) {
      res.setHeader('Retry-After', recipientRefused.retryAfter);
      throw new TooManyRequestsError(`Rate limit exceeded. Try again in ${recipientRefused.retryAfter} seconds.`);
    }

    await resendDelegatedInvite({ invite, sender: req.user, fallbackLanding, logger: req.logger });
    res.status(200).json({ id: invite.id, outcome: 'resent' });
  });

export default handler;
