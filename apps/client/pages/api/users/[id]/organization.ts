import { IOrganizationDocument, orgViewerOf, toSafeOrganization } from '@bike4mind/common';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { organizationRepository, User, userRepository } from '@bike4mind/database';
import { organizationService } from '@bike4mind/services';
import { ForbiddenError } from '@bike4mind/server-utils/utils/errors';
import { accessibleHomeOrg } from '@bike4mind/server-utils/utils/homeOrgPointer';
import { resolveActiveOrg } from '@bike4mind/server-utils/utils/resolveActiveOrg';
import { z } from 'zod';

const savePayerSchema = z.object({ organizationId: z.string().min(1).nullable() });

/**
 * A user's saved payer (user.organizationId), which pays for requests that name no account: read it
 * (GET), save the account selector's choice (PUT) or reset it (DELETE).
 */
const handler = baseApi()
  .get(
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      const userId = req.query.id;

      // The organization document carries billing and member data, so only the
      // user themselves or an admin may read their org via this route.
      if (userId !== req.user.id && !req.user.isAdmin) {
        throw new ForbiddenError('Not authorized to view this organization');
      }

      const user = await User.findById(userId)
        .populate({
          path: 'organizationId',
          populate: {
            path: 'logo',
          },
        })
        .select('organizationId groups isAdmin');
      const organization = await accessibleHomeOrg(
        user,
        user?.organizationId as unknown as IOrganizationDocument | null | undefined
      );

      // The caller may be a member (not owner) of their primary org, so strip billing
      // identifiers unless they own it or are an admin.
      return res.json(toSafeOrganization(organization, orgViewerOf(req.user)));
    })
  )
  // The user's own choice only: no admin acting for them, and no API key, whose payer is fixed on the key.
  .put(
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      if (req.query.id !== req.user.id || req.apiKeyInfo) {
        throw new ForbiddenError('Only a signed-in user can choose their own account');
      }
      const { organizationId } = savePayerSchema.parse(req.body);
      const requested = await resolveActiveOrg(req, organizationId);
      // resolveActiveOrg lets a platform admin name any organization; a saved payer needs membership.
      const payer = requested
        ? (await organizationRepository.findMembershipOrgIds(req.user.id)).find(id => id === requested.toLowerCase())
        : null;
      if (payer === undefined) throw new ForbiddenError('You are not a member of the selected organization.');
      await userRepository.savePayerChoice(req.user.id, payer);
      return res.status(204).end();
    })
  )
  // authz (self or admin) is enforced in the service.
  .delete(
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      const userId = req.query.id ?? '';
      await organizationService.clearActiveOrganization(req.user, { userId }, { db: { users: userRepository } });
      return res.status(204).end();
    })
  );

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
