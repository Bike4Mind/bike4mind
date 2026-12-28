import { z } from 'zod';
import { OrgSlugSchema, isFullAdmin, isReservedOrgSlug } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { PublishedArtifact, organizationRepository, withTransaction } from '@bike4mind/database';
import { invalidateOfficialPostsCdn } from '@bike4mind/server-utils/services/publish/invalidateOfficialPostsCdn';
import { parseAdminActionReason, recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';

const bodySchema = z.discriminatedUnion('enabled', [
  z.object({ enabled: z.literal(true), slug: OrgSlugSchema }),
  z.object({ enabled: z.literal(false) }),
]);

const isDuplicateKeyError = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 11000;

const SLUG_TAKEN_MESSAGE = 'That address is already used by another organization.';

/**
 * GET /api/admin/organizations/[id]/official-publishing - needs orgs:manage. How many live official posts the
 * organization has, for the turn-off confirmation.
 *
 * PUT /api/admin/organizations/[id]/official-publishing - needs orgs:manage.
 * Turns official publishing on (with the feed address) or off. Off keeps the address and the
 * publisher list, so turning it on again restores them. The write and its audit entry commit together.
 */
const handler = adminApi({ auth: 'jwtOnly', adminPermissions: { GET: 'orgs:manage', PUT: 'orgs:manage' } })
  .get(
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      const organizationId = req.query.id;
      if (!organizationId) throw new BadRequestError('Organization id is required');
      const postCount = await PublishedArtifact.countDocuments({
        tier: 'organization',
        scopeId: organizationId.toLowerCase(), // stored lowercase; the path may not be
        publishedAs: 'organization',
        deletedAt: null,
      });
      res.status(200).json({ postCount });
    })
  )
  .put(
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      const organizationId = req.query.id;
      if (!organizationId) throw new BadRequestError('Organization id is required');

      const parsedBody = bodySchema.safeParse(req.body);
      if (!parsedBody.success) {
        throw new BadRequestError(parsedBody.error.issues[0]?.message ?? 'Invalid request body');
      }
      const body = parsedBody.data;
      const reason = parseAdminActionReason((req.body as { reason?: unknown } | undefined)?.reason);

      const result = await withTransaction(async () => {
        const organization = await organizationRepository.findById(organizationId);
        if (!organization) throw new NotFoundError('Organization not found');
        if (organization.personal) {
          throw new BadRequestError('Official publishing is for teams, not personal accounts.');
        }

        const wasEnabled = organization.officialPublishing?.enabled === true;
        const verifiedAt = organization.officialPublishing?.verifiedAt ?? null;
        const unchanged = { slug: organization.slug, officialPublishing: organization.officialPublishing };

        if (!body.enabled) {
          // Nothing to turn off for an org that never had it, or already has it off: no write, no audit.
          if (!wasEnabled || !organization.slug) return unchanged;
          await organizationRepository.setOfficialPublishing(organizationId, {
            enabled: false,
            slug: organization.slug,
            verifiedAt,
          });
          await recordAdminActionFromRequest(req, {
            action: 'org.official_publishing.changed',
            target: { kind: 'organization', id: organizationId, displayName: organization.name ?? organizationId },
            summary: 'turned off official publishing',
            reason,
            changes: [{ field: 'officialPublishing.enabled', before: true, after: false }],
          });
          return { slug: organization.slug, officialPublishing: { enabled: false, verifiedAt } };
        }

        if (wasEnabled) {
          if (organization.slug === body.slug) return unchanged;
          throw new BadRequestError('Turn off official publishing to change the address.');
        }

        // Reserved words are a full-admin call: an orgs:manage delegate must not hand out the platform's own names.
        // An org re-enabling the address it already holds is not a new grant.
        if (isReservedOrgSlug(body.slug) && organization.slug !== body.slug && !isFullAdmin(req.user)) {
          throw new ForbiddenError('That address is reserved.');
        }
        const holders = await organizationRepository.find({ slug: body.slug });
        if (holders.some(holder => holder.id !== organizationId)) throw new ConflictError(SLUG_TAKEN_MESSAGE);

        const verifiedNow = new Date();
        try {
          await organizationRepository.setOfficialPublishing(organizationId, {
            enabled: true,
            slug: body.slug,
            verifiedAt: verifiedNow,
          });
        } catch (error) {
          // Two orgs claimed the address between the check above and the write; the unique index decides.
          if (isDuplicateKeyError(error)) throw new ConflictError(SLUG_TAKEN_MESSAGE);
          throw error;
        }
        await recordAdminActionFromRequest(req, {
          action: 'org.official_publishing.changed',
          target: { kind: 'organization', id: organizationId, displayName: organization.name ?? organizationId },
          summary: `turned on official publishing at /o/${body.slug}`,
          reason,
          changes: [
            { field: 'officialPublishing.enabled', before: false, after: true },
            ...(organization.slug === body.slug
              ? []
              : [{ field: 'slug', before: organization.slug ?? null, after: body.slug }]),
          ],
        });
        return { slug: body.slug, officialPublishing: { enabled: true, verifiedAt: verifiedNow } };
      });

      // Also on a repeated "off", so a purge that failed the first time can be retried.
      if (!body.enabled) await invalidateOfficialPostsCdn(organizationId, req.logger);

      res.status(200).json(result);
    })
  );

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
