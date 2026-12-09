import { baseApi } from '@server/middlewares/baseApi';
import { creditTransactionRepository } from '@bike4mind/database';
import {
  ApiKeyScope,
  CreditHolderType,
  ANALYTICS_PAGE_READ,
  meetsAdminPermissionRequirement,
  COMPLETION_SOURCES,
  CREDIT_ADD_TRANSACTION_TYPES,
  CREDIT_DEDUCT_TRANSACTION_TYPES,
  type CreditTransactionType,
  type IAdminLedgerResponse,
  type ILedgerRow,
} from '@bike4mind/common';
import { ForbiddenError } from '@bike4mind/server-utils/utils/errors';
import { verifyOrgPermission } from '@bike4mind/server-utils/utils/orgAccess';
import { resolveUserNames } from '@server/utils/resolveUserNames';
import { z } from 'zod';

const TRANSACTION_TYPES = [...CREDIT_ADD_TRANSACTION_TYPES, ...CREDIT_DEDUCT_TRANSACTION_TYPES] as [
  CreditTransactionType,
  ...CreditTransactionType[],
];

/**
 * A repeated (`type=a&type=b`) or comma-joined (`type=a,b`) param, validated
 * against the known transaction types so a bogus value 422s (parity with
 * `source`) rather than silently matching nothing.
 */
const typeParam = z
  .union([z.string(), z.array(z.string())])
  .optional()
  .transform(v => (v === undefined ? [] : (Array.isArray(v) ? v : v.split(',')).map(s => s.trim()).filter(Boolean)))
  .pipe(z.array(z.enum(TRANSACTION_TYPES)));

const QuerySchema = z.object({
  organizationId: z.string().min(1),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  days: z.coerce.number().int().min(1).max(365).optional(),
  type: typeParam,
  source: z.enum(COMPLETION_SOURCES).optional(),
  model: z.string().min(1).optional(),
});

/**
 * One organization's credit-transaction ledger, paginated and filterable (date
 * / type / source / model). Owner-scoped to the org's pool, newest first. Reads
 * CreditTransactionModel (the signed ledger) so totals reconcile with the org's
 * currentCredits.
 *
 * The acting member is surfaced only where the write path recorded it
 * (metadata.actingUserId - API/CLI org-billed rows); web org-billed usage does
 * not carry it, so those rows have no member.
 *
 * Access: admins with `support:read` or `analytics:read` (cross-org) plus `viewUsage` holders (owner, manager, billing
 * manager), via `verifyOrgPermission` - which pins everyone else to their org and 404s the rest.
 * This endpoint only reads the ledger.
 *
 * requiredScopes gates the API-key path only: apiKeyAuth 403s an under-scoped key
 * before req.user is set, so a key issued for a narrow integration can't read an
 * org's ledger just because its owner is an admin. JWT/browser callers (admin or
 * org role holder) skip that check and still go through `verifyOrgPermission` below.
 * ApiKeyScope.ADMIN has no mint path (excluded from every key-creation UI and
 * rejected server-side), so this closes the API-key path entirely for a
 * non-admin org owner - only a JWT/browser session still works for them.
 */
const handler = baseApi({ requiredScopes: [ApiKeyScope.ADMIN] }).get(async (req, res) => {
  if (!req.user) {
    throw new ForbiddenError('Authentication required');
  }

  const { organizationId, page = 1, limit = 25, days, type, source, model } = QuerySchema.parse(req.query);
  await verifyOrgPermission(
    {
      id: req.user.id,
      isAdmin: meetsAdminPermissionRequirement(req.user, ANALYTICS_PAGE_READ),
    },
    organizationId,
    'viewUsage'
  );

  const { data, total } = await creditTransactionRepository.queryLedgerPage(
    organizationId,
    CreditHolderType.Organization,
    { days, transactionTypes: type, source, model, limit, skip: (page - 1) * limit }
  );

  // Resolve the acting-member ids that some rows carry to display names.
  const actingIds = data
    .map(t => (t.metadata as { actingUserId?: string } | undefined)?.actingUserId)
    .filter((id): id is string => !!id);
  const nameById = await resolveUserNames(actingIds);

  const rows: ILedgerRow[] = data.map(t => {
    const actingUserId = (t.metadata as { actingUserId?: string } | undefined)?.actingUserId;
    // model/questId/sessionId/apiKeyId live only on the usage variants of the
    // discriminated union; read them through an optional view rather than narrow per type.
    const usage = t as Partial<{ model: string; questId: string; sessionId: string; apiKeyId: string }>;
    return {
      id: String(t.id),
      createdAt: t.createdAt.toISOString(),
      type: t.type,
      credits: t.credits,
      source: t.source,
      model: usage.model,
      questId: usage.questId,
      sessionId: usage.sessionId,
      apiKeyId: usage.apiKeyId,
      description: t.description,
      actingUserId,
      actingUserName: actingUserId ? nameById.get(actingUserId) : undefined,
    };
  });

  const response: IAdminLedgerResponse = {
    organizationId,
    page,
    limit,
    total,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    rows,
  };

  return res.json(response);
});

export default handler;
