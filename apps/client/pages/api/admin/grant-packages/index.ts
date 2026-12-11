import { adminApi } from '@server/middlewares/adminApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import {
  grantPackageRepository,
  partnerSignupRuleRepository,
  registrationInviteRepository,
  withTransaction,
} from '@bike4mind/database';
import {
  ApiKeyScope,
  createGrantPackageSchema,
  grantPackageUserTags,
  isGrantPackageExpired,
  requiresGrantReason,
} from '@bike4mind/common';
import { assertKnownEntitlements } from '@bike4mind/server-utils/entitlements/partnerRules';
import {
  loadCreditGrantPolicy,
  parseAdminActionReason,
  recordAdminActionFromRequest,
} from '@bike4mind/server-utils/utils/adminAudit';
import {
  assertCanEditAssignablePayout,
  assertCapsConsistent,
  assertInviterCapConsistent,
  splitReason,
  toBadRequest,
} from '@server/credits/grantPackageAdmin';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import { assertCanChangeManagedTags } from '@client/lib/entitlements/managedUserTags';
import { assertCanChangeLakeGateTagsBetween } from '@server/admin/lakeGateTags';
import { z } from 'zod';

const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  status: z.enum(['active', 'inactive', 'all']).default('all'),
  // A literal flag, not z.coerce.boolean(): that would read 'false' as true.
  usage: z.enum(['1']).optional(),
});

type ListedPackage = Awaited<ReturnType<typeof grantPackageRepository.listPackages>>['data'][number];

// Linked codes and partner domains per package; only the admin list asks, the package picker does not.
async function withUsage(rows: ListedPackage[]) {
  const ids = rows.map(row => row.id);
  const [codes, domains] = await Promise.all([
    registrationInviteRepository.usageByGrantPackage(ids),
    partnerSignupRuleRepository.countByGrantPackage(ids),
  ]);
  return rows.map(row => {
    const code = codes.get(row.id);
    const domain = domains.get(row.id);
    return {
      ...row,
      usage: {
        codes: code?.codes ?? 0,
        activeCodes: code?.activeCodes ?? 0,
        nextCodeExpiry: code?.nextExpiry ? code.nextExpiry.toISOString() : null,
        partnerDomains: domain?.domains ?? 0,
        enabledPartnerDomains: domain?.enabledDomains ?? 0,
      },
    };
  });
}

const handler = adminApi({
  adminPermissions: { GET: ['support:read', 'identity:manage'], POST: 'settings:manage' },
  auth: 'jwtOnly',
  requiredScopes: [ApiKeyScope.ADMIN],
})
  .get(
    asyncHandler(async (req, res) => {
      let query: z.infer<typeof listQuerySchema>;
      try {
        query = listQuerySchema.parse(req.query);
      } catch (error) {
        toBadRequest(error);
      }
      const { usage, ...page } = query;
      const [result, policy] = await Promise.all([grantPackageRepository.listPackages(page), loadCreditGrantPolicy()]);
      const data = usage === '1' ? await withUsage(result.data) : result.data;
      // The form mirrors the server's reason rule, so it needs the live thresholds.
      res.status(200).json({
        ...result,
        data,
        reasonPolicy: { singleGrantCredits: policy.singleGrantCredits, dailyTotalCredits: policy.dailyTotalCredits },
      });
    })
  )
  .post(
    asyncHandler(async (req, res) => {
      const { rawReason, fields } = splitReason(req.body);
      let data: z.infer<typeof createGrantPackageSchema>;
      try {
        data = createGrantPackageSchema.parse(fields);
      } catch (error) {
        toBadRequest(error);
      }
      assertCapsConsistent(data);
      assertInviterCapConsistent(data);
      assertCanEditAssignablePayout(req, null, data, Object.keys(data));
      // Editing a package may expire it immediately; creating one already expired is a mistake.
      if (isGrantPackageExpired(data)) throw new BadRequestError('expiresAt: must be in the future');
      if (data.entitlements) assertKnownEntitlements(data.entitlements);
      const grantedTags = grantPackageUserTags(data);
      assertCanChangeManagedTags(req.user, [], grantedTags);
      await assertCanChangeLakeGateTagsBetween(req.user, [], grantedTags);
      const reasonRequired = requiresGrantReason(data, await loadCreditGrantPolicy());
      const reason = reasonRequired ? parseAdminActionReason(rawReason) : undefined;

      const created = await withTransaction(async () => {
        const pkg = await grantPackageRepository.create({ ...data, createdBy: req.user.id, reason: reason ?? null });
        await recordAdminActionFromRequest(req, {
          action: 'credits.grant_package.created',
          target: { kind: 'settings', id: pkg.id, displayName: pkg.name },
          summary: `created grant package ${pkg.name}`,
          reason,
          details: {
            name: pkg.name,
            packageCredits: pkg.credits,
            storageMb: pkg.storageMb ?? null,
            tags: pkg.tags ?? [],
            entitlements: pkg.entitlements ?? [],
            totalCap: pkg.totalCap,
            dailyCap: pkg.dailyCap,
            active: pkg.active,
            expiresAt: pkg.expiresAt ?? null,
            landingPath: pkg.landingPath ?? null,
            inviterDefaultPendingCap: pkg.inviterDefaultPendingCap ?? null,
            reasonRequired,
          },
        });
        return pkg;
      });

      res.status(201).json(created);
    })
  );

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
