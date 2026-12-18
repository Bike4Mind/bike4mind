import { adminApi } from '@server/middlewares/adminApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import { NotFoundError } from '@bike4mind/utils';
import { ConflictError } from '@bike4mind/common';
import { grantPackageRepository, withTransaction } from '@bike4mind/database';
import {
  ApiKeyScope,
  grantPackageUserTags,
  updateGrantPackageSchema,
  updateRequiresGrantReason,
  type AuditChange,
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
import { assertCanChangeManagedTags } from '@client/lib/entitlements/managedUserTags';
import { assertCanChangeLakeGateTagsBetween } from '@server/admin/lakeGateTags';
import { z } from 'zod';

// Documents written before an array field existed read back without it; that is not a change from [].
const ARRAY_FIELDS: ReadonlySet<string> = new Set(['tags', 'entitlements']);
const auditValue = (field: string, value: unknown): unknown => value ?? (ARRAY_FIELDS.has(field) ? [] : null);

const IN_USE_LABELS = {
  redemptions: 'redemptions',
  invites: 'invites',
  partnerRules: 'partner rules',
  assignments: 'inviter assignments',
  users: 'users',
} as const;

const handler = adminApi({
  adminPermissions: { PATCH: 'settings:manage', DELETE: 'settings:manage' },
  fullAdminMethods: ['DELETE'],
  auth: 'jwtOnly',
  requiredScopes: [ApiKeyScope.ADMIN],
})
  .patch(
    asyncHandler(async (req, res) => {
      const { id } = req.query as { id?: string };
      if (!id) throw new BadRequestError('Package id required');

      const { rawReason, fields } = splitReason(req.body);
      let data: z.infer<typeof updateGrantPackageSchema>;
      try {
        data = updateGrantPackageSchema.parse(fields);
      } catch (error) {
        toBadRequest(error);
      }
      const stored = await grantPackageRepository.findById(id);
      if (!stored) throw new NotFoundError('Grant package not found');
      // Only added keys are checked, so a key later retired from the registry does not block every save.
      if (data.entitlements) {
        const held = new Set(stored.entitlements ?? []);
        assertKnownEntitlements(data.entitlements.filter(key => !held.has(key)));
      }
      // Judged on the package as it will be after the edit, so a removed cap or raised amount counts.
      // Not atomic with the write: two concurrent admin edits are each judged against the pre-edit package.
      const after = { ...stored, ...data };
      if ('totalCap' in data || 'dailyCap' in data) assertCapsConsistent(after);
      assertInviterCapConsistent(after);
      const reasonRequired = updateRequiresGrantReason(stored, after, await loadCreditGrantPolicy());
      const reason = reasonRequired ? parseAdminActionReason(rawReason) : undefined;

      const changedFields = (Object.keys(data) as (keyof typeof data)[]).filter(
        field => JSON.stringify(auditValue(field, stored[field])) !== JSON.stringify(auditValue(field, data[field]))
      );

      assertCanEditAssignablePayout(req, stored, after, changedFields);

      // Nothing changed: no write and no audit entry.
      if (changedFields.length === 0) {
        res.status(200).json(stored);
        return;
      }

      const updated = await withTransaction(async () => {
        // Read in the transaction, so a concurrent edit conflicts instead of being judged against a stale package.
        if ('tags' in data || 'entitlements' in data) {
          const current = await grantPackageRepository.findById(id);
          const before = grantPackageUserTags({ tags: current?.tags, entitlements: current?.entitlements });
          const next = grantPackageUserTags({ ...current, ...data });
          assertCanChangeManagedTags(req.user, before, next);
          await assertCanChangeLakeGateTagsBetween(req.user, before, next);
        }
        const pkg = await grantPackageRepository.updatePackage(id, reason ? { ...data, reason } : data);
        if (!pkg) throw new NotFoundError('Grant package not found');
        const changes: AuditChange[] = changedFields.map(field => ({
          field,
          before: auditValue(field, stored[field]),
          after: pkg[field] ?? null,
        }));
        await recordAdminActionFromRequest(req, {
          action: 'credits.grant_package.updated',
          target: { kind: 'settings', id: pkg.id, displayName: pkg.name },
          summary: `updated grant package ${pkg.name}`,
          reason,
          changes,
          details: { reasonRequired },
        });
        return pkg;
      });

      res.status(200).json(updated);
    })
  )
  .delete(
    asyncHandler(async (req, res) => {
      const { id } = req.query as { id?: string };
      if (!id) throw new BadRequestError('Package id required');
      const reason = parseAdminActionReason((req.body as { reason?: unknown } | undefined)?.reason);

      await withTransaction(async () => {
        const pkg = await grantPackageRepository.findById(id);
        if (!pkg) throw new NotFoundError('Grant package not found');
        if (pkg.active) {
          throw new ConflictError('Deactivate this package before deleting it.', { code: 'GRANT_PACKAGE_ACTIVE' });
        }
        const counts = await grantPackageRepository.referenceCounts(id);
        if (Object.values(counts).some(count => count > 0)) {
          const held = Object.entries(counts)
            .filter(([, count]) => count > 0)
            .map(([kind, count]) => `${count} ${IN_USE_LABELS[kind as keyof typeof counts]}`)
            .join(', ');
          throw new ConflictError(`This package is still referenced (${held}) and cannot be deleted.`, {
            code: 'GRANT_PACKAGE_IN_USE',
            counts,
          });
        }
        if (!(await grantPackageRepository.deletePackage(id))) throw new NotFoundError('Grant package not found');
        await recordAdminActionFromRequest(req, {
          action: 'credits.grant_package.deleted',
          target: { kind: 'settings', id: pkg.id, displayName: pkg.name },
          summary: `deleted grant package ${pkg.name}`,
          reason,
          details: { package: pkg },
        });
      });

      res.status(200).json({ id });
    })
  );

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
