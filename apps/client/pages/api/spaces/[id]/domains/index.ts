// GET/POST /api/spaces/:id/domains - list and add the Space's domain claims. Owner and Space admins only.

import { addOrgDomainSchema } from '@bike4mind/common';
import { orgDomainClaimRepository } from '@bike4mind/database';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import {
  addSpaceDomainClaim,
  inheritedDomainJoinOrganizationName,
  toOrgDomainClaimView,
} from '@server/organizations/orgDomainClaims';
import { loadManagedSpace } from '@server/spaces/spaceAccess';

const handler = baseApi({ auth: 'jwtOnly' })
  .use(requireFeatureEnabled('EnableSpaces'))
  .get(
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      const space = await loadManagedSpace(req.user!, req.query.id);
      const claims = await orgDomainClaimRepository.listBySpace(space.id);
      res.setHeader('Cache-Control', 'private, no-store');
      const organizationName = await inheritedDomainJoinOrganizationName(space);
      res.status(200).json({
        claims: claims.map(toOrgDomainClaimView),
        inheritedFrom: organizationName ? { organizationName } : null,
      });
    })
  )
  .post(
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      const space = await loadManagedSpace(req.user!, req.query.id);
      const parsed = addOrgDomainSchema.safeParse(req.body ?? {});
      if (!parsed.success) throw new BadRequestError(parsed.error.issues[0]?.message || 'Enter a valid domain');
      const { domain } = parsed.data;
      const claim = await addSpaceDomainClaim(space.id, req.user!.id, domain);
      req.logger.info(`[SPACE_DOMAIN] space.domain.added space=${space.id} domain=${claim.domain}`);
      res.status(201).json({ claim: toOrgDomainClaimView(claim) });
    })
  );

export default handler;
