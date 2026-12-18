import { MAX_DELEGATED_USER_SEND, type DelegatedSendResult } from '@bike4mind/common';
import {
  grantPackageRepository,
  packageInviterAssignmentRepository,
  registrationInviteRepository,
} from '@bike4mind/database';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
  parseOrBadRequest,
} from '@bike4mind/server-utils/utils/errors';
import { isGrantPackageExpired } from '@bike4mind/common';
import { outboundActionGate } from '@server/auth/assertOutboundActionAllowed';
import { countOutcomes, sendDelegatedInvites } from '@server/invites/delegatedInvites';
import { assertCanSendInvites, normalizeInviteEmails } from '@server/invites/inviteSenderChecks';
import { baseApi } from '@server/middlewares/baseApi';
import { reserveRecipientSendBudget } from '@server/utils/recipientSendLimits';
import { z } from 'zod';

const SendSchema = z
  .object({
    grantPackageId: z.string().min(1),
    emails: z.array(z.string().trim().email()).min(1).max(MAX_DELEGATED_USER_SEND),
    message: z.string().trim().max(500).optional(),
  })
  .strict();

const handler = baseApi({ auth: 'jwtOnly' })
  .use(rateLimit({ limit: 10, windowMs: 60 * 60 * 1000, bucket: 'POST /api/reg-invites/delegated/send' }))
  .post(outboundActionGate(), async (req, res) => {
    const { grantPackageId, emails: rawEmails, message } = parseOrBadRequest(SendSchema, req.body);
    const emails = normalizeInviteEmails(rawEmails);
    const user = req.user;

    const assignment = await packageInviterAssignmentRepository.findLive(user.id, grantPackageId);
    if (!assignment) throw new NotFoundError('You cannot send invites for this package');
    const pkg = await grantPackageRepository.findById(grantPackageId);
    if (!pkg || !pkg.active || isGrantPackageExpired(pkg)) throw new BadRequestError('This package is not available');
    if (pkg.inviterDefaultPendingCap == null) throw new ForbiddenError('This package is not open to delegated invites');
    assertCanSendInvites(user, emails, 'invites');

    // Every address spends budget before any outcome is decided, so a probe costs the same whatever it finds.
    const refuseAll = (): DelegatedSendResult[] => emails.map(email => ({ email, outcome: 'rate_limited' }));
    let results: DelegatedSendResult[];
    const recipientRefused = (await packageInviterAssignmentRepository.reserveAddresses(assignment.id, emails.length))
      ? await reserveRecipientSendBudget(emails)
      : { retryAfter: 0 };
    if (recipientRefused) {
      if (recipientRefused.retryAfter > 0) res.setHeader('Retry-After', recipientRefused.retryAfter);
      results = refuseAll();
    } else {
      results = await sendDelegatedInvites({ inviter: user, pkg, assignment, emails, message, logger: req.logger });
    }

    await recordAdminActionFromRequest(req, {
      action: 'user.delegated_invite.sent',
      target: { kind: 'settings', id: pkg.id, displayName: pkg.name },
      summary: `sent delegated invites for ${pkg.name}`,
      details: { grantPackageId: pkg.id, requested: emails.length, outcomes: countOutcomes(results) },
    });

    const pendingCount = await registrationInviteRepository.countPendingDelegated(user.id, pkg.id, new Date());
    res.status(200).json({ results, pendingCount, pendingCap: assignment.pendingCap });
  });

export default handler;
