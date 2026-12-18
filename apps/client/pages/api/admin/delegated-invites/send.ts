import {
  ApiKeyScope,
  MAX_DELEGATED_ADMIN_SEND,
  assertCanActOnAdminTarget,
  grantPackageUserTags,
  sanitizeLandingPath,
} from '@bike4mind/common';
import { referService } from '@bike4mind/services';
import { grantPackageRepository, packageInviterAssignmentRepository, userRepository } from '@bike4mind/database';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { BadRequestError, NotFoundError, parseOrBadRequest } from '@bike4mind/server-utils/utils/errors';
import { assertCanSeedAccount } from '@server/admin/assertCanSeedAccount';
import { countOutcomes, sendDelegatedInvites } from '@server/invites/delegatedInvites';
import { assertNoOwnAlias, normalizeInviteEmails } from '@server/invites/inviteSenderChecks';
import { adminApi } from '@server/middlewares/adminApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { z } from 'zod';

const sendSchema = z
  .object({
    grantPackageId: z.string().min(1),
    emails: z.array(z.string().trim().email()).min(1).max(MAX_DELEGATED_ADMIN_SEND),
    onBehalfOfUserId: z.string().min(1).optional(),
    landingPath: z
      .string()
      .trim()
      .optional()
      .refine(value => value === undefined || sanitizeLandingPath(value) !== null, {
        message: 'landingPath: must be a same-origin path starting with a single /',
      }),
  })
  .strict();

const handler = adminApi({
  adminPermissions: { POST: 'settings:manage' },
  fullAdminMethods: ['POST'],
  auth: 'jwtOnly',
  requiredScopes: [ApiKeyScope.ADMIN],
}).post(
  asyncHandler(async (req, res) => {
    const body = parseOrBadRequest(sendSchema, req.body);
    const pkg = await referService.requireActiveGrantPackage(body.grantPackageId, grantPackageRepository);
    await assertCanSeedAccount(req, { credits: pkg.credits, tags: grantPackageUserTags(pkg) });

    let inviter: { id: string; email?: string | null; name?: string | null; username?: string | null } = req.user;
    let sentByAdminId: string | undefined;
    if (body.onBehalfOfUserId) {
      const target = await userRepository.findById(body.onBehalfOfUserId);
      if (!target) throw new NotFoundError('User not found');
      assertCanActOnAdminTarget(req.user, target, 'send invites on behalf of');
      if (!(await packageInviterAssignmentRepository.findLive(target.id, pkg.id))) {
        throw new BadRequestError('This user holds no live assignment for the package');
      }
      inviter = target;
      sentByAdminId = req.user.id;
    }

    const emails = normalizeInviteEmails(body.emails);
    assertNoOwnAlias(inviter, emails);
    const results = await sendDelegatedInvites({
      inviter,
      sentByAdminId,
      pkg,
      assignment: null,
      emails,
      landingPath: body.landingPath,
      logger: req.logger,
    });

    await recordAdminActionFromRequest(req, {
      action: 'user.delegated_invite.admin_sent',
      target: { kind: 'settings', id: pkg.id, displayName: pkg.name },
      summary: `sent delegated invites for ${pkg.name}${sentByAdminId ? ' on behalf of a user' : ''}`,
      details: {
        grantPackageId: pkg.id,
        requested: emails.length,
        onBehalfOfUserId: body.onBehalfOfUserId ?? null,
        outcomes: countOutcomes(results),
      },
    });

    res.status(200).json({ results });
  })
);

export const config = { api: { externalResolver: true } };

export default handler;
