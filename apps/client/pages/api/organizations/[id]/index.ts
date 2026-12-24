import { ApiKeyScope } from '@bike4mind/common';
import { refuseExchangeKey } from '@server/auth/refuseExchangeKey';
import { assertApiKeyScope } from '@bike4mind/server-utils/middlewares/apiKeyScopeGate';
import { z } from 'zod';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import { orgSlackWorkspaceRepository } from '@bike4mind/database/models/infra/integrations/OrgSlackWorkspaceModel';
import { slackChannelConfigRepository } from '@bike4mind/database/models/infra/integrations/SlackChannelConfigModel';
import { SlackFeedbackChannel } from '@bike4mind/database/models/infra/integrations/SlackFeedbackModel';
import { creditLotRepository } from '@bike4mind/database/models/billing/CreditLotModel';
import { creditTransactionRepository } from '@bike4mind/database/models/billing/CreditTransactionModel';
import { dataLakeAccessGrantRepository } from '@bike4mind/database/models/ai/DataLakeAccessGrantModel';
import { dataLakeRepository } from '@bike4mind/database/models/ai/DataLakeModel';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import { orgDomainClaimRepository } from '@bike4mind/database/models/infra/admin/OrgDomainClaimModel';
import { withTransaction } from '@bike4mind/db-core';
import { groupRepository } from '@bike4mind/database/models/social/GroupModel';
import { userApiKeyRepository } from '@bike4mind/database/models/auth/UserApiKeyModel';
import { dataLakeGrantOfferRepository } from '@bike4mind/database/models/ai/DataLakeGrantOfferModel';
import { lakeConfigAuditDb } from '@bike4mind/server-utils/dataLakes/lakeConfigAuditDb';
import { lakeConfigAuditPrincipal } from '@server/dataLakes/lakeConfigAuditPrincipal';
import { assertDataLakeShareScope, DATA_LAKE_SHARE_SCOPES } from '@bike4mind/server-utils/dataLakes/dataLakeScopes';
import { clearDeletedOrganizationReferences } from '@bike4mind/server-utils/organizations/clearDeletedOrganizationReferences';
import { attachOrganizationLogos } from '@server/organizations/attachOrganizationLogos';
import { recordOrganizationRead } from '@server/utils/orgReadAudit';
import { endKeyRealtimeConnections } from '@server/utils/adminApiKeyActions';
import * as creditService from '@bike4mind/services/creditService';
import { get as getOrganization } from '@bike4mind/services/organizationService/get';
import { update as updateOrganization } from '@bike4mind/services/organizationService/update';
import { deleteOrganization } from '@bike4mind/services/organizationService/delete';
import { belongsToOrganization } from '@server/admin/creditGrants/delegateTargets';
import { isHeldSelfGrant } from '@server/admin/creditGrants/selfGrant';
import {
  canAdministerOrganization,
  CreditHolderType,
  isOrgMember,
  MAX_STORAGE_LIMIT_MB,
  resolveOrganizationStorageLimit,
  toSafeOrganization,
  orgViewerOf,
  OrganizationSharingPolicySchema,
  orgDomainPathIdSchema,
} from '@bike4mind/common';
import { BadRequestError, ForbiddenError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import {
  auditBalanceCapRefusal,
  parseAdminActionReason,
  recordAdminActionFromRequest,
} from '@bike4mind/server-utils/utils/adminAudit';
import { Request } from 'express';
import { subscriptionRepository } from '@bike4mind/server-utils/models/Subscription';
import { recordOrganizationAuditEvent } from '@bike4mind/server-utils/utils/organizationAudit';
import { fenceOrgSlackWorkspace } from '@bike4mind/server-utils/integrations/slack/fenceOrgSlackWorkspace';
import { SubscriptionOwnerType } from '@bike4mind/server-utils/lib/subscriptions/types';

const updateOrgBodySchema = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  billingContact: z.string().optional(),
  // No bare coerce: it reads null (what JSON makes of NaN) and '' as 0, which would wipe the balance.
  currentCredits: z
    .union([z.number(), z.string().trim().min(1)])
    .pipe(z.coerce.number<string | number>().int().min(0))
    .optional(),
  systemPrompt: z.string().max(10000).optional(),
  redactPushContent: z.boolean().optional(),
  sharingPolicy: OrganizationSharingPolicySchema.optional(),
  maxCreditsPerMember: z.number().int().positive().nullable().optional(),
  storageLimit: z.number().min(0).max(MAX_STORAGE_LIMIT_MB).nullable().optional(),
  loopsGreenCiMergeDisabled: z.boolean().optional(),
});

/**
 * A platform admin's edit of the org balance, applied as a ledger row plus a strict audit
 * entry. Must run inside the caller's transaction, so no admin balance change lands without
 * either (or without the profile update). The profile update never writes currentCredits itself.
 */
const applyAdminCreditEdit = async (req: Request, orgId: string, requestedBalance: number) => {
  const creditAdapters = {
    db: { creditTransactions: creditTransactionRepository, creditLots: creditLotRepository },
    creditHolderMethods: organizationRepository,
    balanceCap: 'enforce' as const,
    onBalanceCapExceeded: 'refuse' as const,
  };

  // Read the balance inside the transaction so a retry after a write conflict recomputes the delta.
  const organization = await organizationRepository.findById(orgId);
  if (!organization) throw new NotFoundError('Organization not found');

  const previousBalance = organization.currentCredits ?? 0;
  const credits = requestedBalance - previousBalance;
  if (credits === 0) return;
  const selfGrant = belongsToOrganization(req.user!, organization);
  // Top up holds the same grant for a second admin (selfGrant.ts); this edit applies at once, so it refuses one.
  if (credits > 0 && isHeldSelfGrant(req.user!, selfGrant)) {
    throw new ForbiddenError(
      'Add credits to an organization you belong to with Top up, so another admin can approve the grant.'
    );
  }

  const reason = parseAdminActionReason((req.body as { creditReason?: unknown } | undefined)?.creditReason);
  const metadata = { adminUserId: req.user!.id, reason, previousBalance, source: 'admin_org_edit' };
  const ledgerEntry = {
    ownerId: organization.id,
    ownerType: CreditHolderType.Organization,
    credits: Math.abs(credits),
    reason: 'admin_adjustment',
    description: reason,
    metadata,
  } as const;

  const { creditTransactionId } =
    credits > 0
      ? await creditService.addCreditsWithLedgerRow({ ...ledgerEntry, type: 'generic_add' }, creditAdapters)
      : await creditService.subtractCreditsWithLedgerRow({ ...ledgerEntry, type: 'generic_deduct' }, creditAdapters);
  await recordAdminActionFromRequest(req, {
    action: 'org.credits.adjusted',
    target: { kind: 'organization', id: organization.id, displayName: organization.name },
    summary: `${credits > 0 ? 'granted' : 'deducted'} ${Math.abs(credits)} credits`,
    reason,
    changes: [{ field: 'currentCredits', before: previousBalance, after: requestedBalance }],
    details: { credits, ownerId: organization.userId, selfGrant },
    related: creditTransactionId ? { creditTransactionId } : undefined,
  });
};

const AUDITED_SETTINGS_FIELDS = [
  'name',
  'description',
  'billingContact',
  'systemPrompt',
  'redactPushContent',
  'maxCreditsPerMember',
  'loopsGreenCiMergeDisabled',
] as const;

// The system prompt can run to 10,000 characters, so the entry records its length, not its text.
const settingsAuditValue = (field: (typeof AUDITED_SETTINGS_FIELDS)[number], value: unknown) =>
  field === 'systemPrompt' ? { characters: typeof value === 'string' ? value.length : 0 } : (value ?? null);

const resolvedStorageOverride = (organization: Parameters<typeof resolveOrganizationStorageLimit>[0]) => {
  const resolved = resolveOrganizationStorageLimit(organization);
  return resolved.source === 'override' ? resolved.limitMb : null;
};

const handler = baseApi({
  requiredScopes: [ApiKeyScope.ME_READ, ...DATA_LAKE_SHARE_SCOPES, ApiKeyScope.ADMIN],
  grandfatherLegacyKeys: true,
})
  .get(
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      if (refuseExchangeKey(req, res)) return;
      assertApiKeyScope(
        req,
        [ApiKeyScope.ME_READ, ApiKeyScope.ADMIN],
        'This API key cannot read organizations; me:read is required',
        {
          grandfatherLegacyKeys: true,
        }
      );
      const orgId = req.query.id!;

      const organization = await getOrganization(
        req.user!,
        { id: orgId },
        {
          db: {
            organizations: organizationRepository,
          },
        }
      );
      await recordOrganizationRead(req, [organization], { view: 'detail' });

      const [safeOrganization] = await attachOrganizationLogos([
        toSafeOrganization(organization, orgViewerOf(req.user!)),
      ]);
      return res.status(200).json(safeOrganization);
    })
  )
  .put(
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      if (refuseExchangeKey(req, res)) return;
      assertApiKeyScope(req, [ApiKeyScope.ADMIN], 'This API key cannot update organizations; admin:* is required', {
        grandfatherLegacyKeys: true,
      });
      const orgId = req.query.id;
      if (typeof orgId !== 'string' || !orgId) {
        throw new BadRequestError('Invalid organization id');
      }

      const { currentCredits, loopsGreenCiMergeDisabled, ...profile } = updateOrgBodySchema.parse(req.body);
      // Org admins only, checked here: organizationService.update admits write-ACL members and 404s
      // appointed admins (see findUpdateAccessById).
      if (loopsGreenCiMergeDisabled !== undefined) {
        const org = await organizationRepository.findById(orgId);
        // A non-member gets the same 404 as for a missing org.
        if (!org || !isOrgMember(req.user!, org)) throw new NotFoundError('Organization not found');
        if (!canAdministerOrganization(req.user!, org)) {
          throw new ForbiddenError('Only an organization admin can change its loop merge setting');
        }
      }
      // Non-admins cannot move credits here; their value is ignored, as before.
      const updateProfile = () =>
        updateOrganization(
          req.user!,
          { ...profile, id: orgId },
          {
            db: {
              organizations: organizationRepository,
            },
          }
        );

      const sent = { ...profile, loopsGreenCiMergeDisabled };
      const auditedFields = AUDITED_SETTINGS_FIELDS.filter(field => sent[field] !== undefined);
      const auditsStorageOverride = req.user!.isAdmin && profile.storageLimit !== undefined;
      const before =
        auditedFields.length > 0 || auditsStorageOverride ? await organizationRepository.findById(orgId) : null;

      const mergeSent = loopsGreenCiMergeDisabled !== undefined;
      const profileSent =
        !mergeSent || currentCredits !== undefined || Object.values(profile).some(value => value !== undefined);
      // The merge setting is not a profile field, so it is written beside the profile update, in its transaction.
      const writeMergeSetting = async () => {
        await organizationRepository.update({ id: orgId, loopsGreenCiMergeDisabled });
        return organizationRepository.findById(orgId);
      };
      const updatedOrganization = !profileSent
        ? await writeMergeSetting()
        : profile.sharingPolicy !== undefined || (req.user!.isAdmin && currentCredits !== undefined) || mergeSent
          ? await withTransaction(async () => {
              if (req.user!.isAdmin && currentCredits !== undefined)
                await applyAdminCreditEdit(req, orgId, currentCredits);
              const updated = await updateProfile();
              if (profile.sharingPolicy !== undefined) {
                await recordOrganizationAuditEvent({
                  organizationId: updated.id,
                  actorUserId: req.user!.impersonatedBy ?? req.user!.id,
                  action: 'policy.updated',
                });
              }
              return mergeSent ? writeMergeSetting() : updated;
            }).catch(async (error: unknown) => {
              await auditBalanceCapRefusal(req, error, 'org.credits.adjusted');
              throw error;
            })
          : await updateProfile();
      if (!updatedOrganization) throw new NotFoundError('Organization not found');

      const changes: { field: string; before: unknown; after: unknown }[] = before
        ? auditedFields
            .filter(field => (before[field] ?? null) !== (updatedOrganization[field] ?? null))
            .map(field => ({
              field,
              before: settingsAuditValue(field, before[field]),
              after: settingsAuditValue(field, updatedOrganization[field]),
            }))
        : [];
      if (before && auditsStorageOverride) {
        // storageLimit mirrors the effective limit, so the override itself is what gets audited.
        const overrideBefore = resolvedStorageOverride(before);
        const overrideAfter = resolvedStorageOverride(updatedOrganization);
        if (overrideBefore !== overrideAfter) {
          changes.push({ field: 'storageLimitOverride', before: overrideBefore, after: overrideAfter });
        }
      }
      if (changes.length > 0) {
        await recordAdminActionFromRequest(req, {
          action: 'org.settings.updated',
          actorScope: 'organization',
          target: { kind: 'organization', id: updatedOrganization.id, displayName: updatedOrganization.name },
          summary: `updated team settings (${changes.map(change => change.field).join(', ')})`,
          changes,
        });
      }

      // Stripe mails invoices, receipts and payment-failure notices to the customer's email, so a changed
      // billing contact is mirrored there. Best-effort, as in transfer-ownership.ts: the update has committed.
      // A cleared contact leaves the Stripe email as it was, so those notices keep a recipient.
      const { stripeCustomerId, billingContact } = updatedOrganization;
      if (before && stripeCustomerId && billingContact && billingContact !== before.billingContact) {
        try {
          const { stripe } = await import('@bike4mind/server-utils/integrations/stripe/stripe');
          await stripe.customers.update(stripeCustomerId, { email: billingContact });
        } catch (error) {
          req.logger.warn(`Could not mirror the billing contact to Stripe for organization ${orgId}`, {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      const [safeOrganization] = await attachOrganizationLogos([
        toSafeOrganization(updatedOrganization, orgViewerOf(req.user!)),
      ]);
      return res.json(safeOrganization);
    })
  )
  .delete<Request<unknown, unknown, unknown, { id: string }>>(async (req, res) => {
    if (refuseExchangeKey(req, res)) return;
    // In-handler so GET and PUT keep their scope behaviour: deleting the org lapses members' lake
    // grants and can hand lakes to the billing owner. No-ops for a session caller.
    assertDataLakeShareScope(req);

    const parsedId = orgDomainPathIdSchema.safeParse(req.query.id);
    if (!parsedId.success) throw new BadRequestError('Invalid organization id');
    const id = parsedId.data;

    // Wrapped in withTransaction (org-groups #1172/#1219): the member purge, the group
    // soft-deletes, the members' lake-grant lapse, the user organizationId reset, and the org delete
    // must commit together, or a partial failure leaves dangling group or lake access or an org that
    // never actually deletes.
    // Repositories join the session automatically via transactionAsyncLocalStorage.
    const { revokedApiKeyIds } = await withTransaction(async session => {
      const organization = await organizationRepository.findById(id);
      const result = await deleteOrganization(
        req.user!,
        { id },
        {
          db: {
            organizations: organizationRepository,
            groups: groupRepository,
            users: userRepository,
            userApiKeys: userApiKeyRepository,
            dataLakes: dataLakeRepository,
            dataLakeAccessGrants: dataLakeAccessGrantRepository,
            grantOffers: dataLakeGrantOfferRepository,
            ...lakeConfigAuditDb,
          },
          auditPrincipal: lakeConfigAuditPrincipal(req.user!, req.apiKeyInfo),
          logger: req.logger,
          validation: {
            canDeleteOrganization: async organization => {
              const subscriptions = await subscriptionRepository.findActiveSubscriptionsByOwner(
                SubscriptionOwnerType.Organization,
                organization.id
              );
              return {
                canDelete: subscriptions.length === 0,
                reason: subscriptions.length > 0 ? 'Organization has active subscriptions' : undefined,
              };
            },
          },
        }
      );
      await orgDomainClaimRepository.deleteByOrganization(id);

      // The linked Slack workspace and the opt-ins granted through it end with the org, as on disconnect.
      const slackWorkspace = await orgSlackWorkspaceRepository.findByOrganizationId(id);
      if (slackWorkspace) {
        await fenceOrgSlackWorkspace(slackWorkspace, session);
        await SlackFeedbackChannel.updateMany(
          { workspaceId: slackWorkspace.id },
          { $set: { enabled: false } },
          { runValidators: true }
        );
        await slackChannelConfigRepository.clearApiPostingBySlackTeamId(slackWorkspace.slackTeamId);
        await slackChannelConfigRepository.clearAppReadBySlackTeamId(slackWorkspace.slackTeamId);
        await orgSlackWorkspaceRepository.delete(slackWorkspace.id);
      }
      await recordAdminActionFromRequest(req, {
        action: 'org.deleted',
        actorScope: 'organization',
        target: { kind: 'organization', id, displayName: organization?.name ?? id },
        summary: 'deleted the team',
        details: { revokedApiKeyCount: result.revokedApiKeyIds.length },
      });
      return result;
    });

    await clearDeletedOrganizationReferences(id, req.logger);
    // The delete has committed, so a failed teardown is logged rather than turned into an error response.
    const teardowns = await Promise.allSettled(
      revokedApiKeyIds.map(keyId => endKeyRealtimeConnections(keyId, req.logger))
    );
    teardowns.forEach((outcome, i) => {
      if (outcome.status === 'rejected') {
        req.logger.warn(
          `Failed to end realtime connections for revoked key ${revokedApiKeyIds[i]}: ${String(outcome.reason)}`
        );
      }
    });

    return res.json({ id });
  });

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
