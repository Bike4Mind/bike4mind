import type { IncomingHttpHeaders } from 'http';
import { BILLING_ACCOUNT_HEADER, PERSONAL_BILLING_ACCOUNT, type IUserDocument } from '@bike4mind/common';
import type { ILogger } from '@bike4mind/observability';
import { getRequestMembershipOrgIds, type MembershipRequest } from '../dataLakes/requestMembership';
import { resolveBillingOrgId } from '../utils/orgAccess';
import { isAuditRequest, recordAdminNonMemberBilling } from '../utils/orgBillingAudit';
import { resolveRequestBillingOrgId } from './resolveRequestBillingOrgId';
import { savedPayerOrgId } from './savedPayer';

type SelectingRequest = {
  user?: IUserDocument;
  apiKeyInfo?: Parameters<typeof resolveRequestBillingOrgId>[0]['apiKeyInfo'];
  headers?: IncomingHttpHeaders;
  logger?: Pick<ILogger, 'warn'>;
};

/** `headers` is required so a hand-built slice cannot lose the selection; work with no HTTP request passes `{}`. */
export type PayerRequest = SelectingRequest & { headers: IncomingHttpHeaders };

const resolvedSelections = new WeakMap<object, Promise<string | null>>();
const settledPayers = new WeakMap<object, { organizationId: string | undefined }>();

/**
 * The account a session caller selected in the web client (BILLING_ACCOUNT_HEADER): a validated
 * organization id, `null` for personal credits, `undefined` when the request names none. An organization
 * the caller does not belong to throws rather than falling back to another payer. Always `undefined` for an
 * API key, whose payer is fixed on the key.
 *
 * `audit: false` is for lookups that spend nothing: an organization the caller can no longer use reads as
 * no selection, so a list still loads while the client replaces it. Otherwise the answer is kept per
 * request, so the several checks of one paid call read the same payer and write at most one admin audit entry.
 */
export async function resolveSelectedBillingOrgId(
  req: SelectingRequest,
  { audit = true }: { audit?: boolean } = {}
): Promise<string | null | undefined> {
  if (req.apiKeyInfo || !req.user) return undefined;
  const header = req.headers?.[BILLING_ACCOUNT_HEADER.toLowerCase()];
  const selected = (Array.isArray(header) ? header.join(',') : header)?.trim();
  if (!selected) return undefined;
  if (selected === PERSONAL_BILLING_ACCOUNT) return null;
  if (!audit) return resolveOrgForLookup(req, selected);

  const known = resolvedSelections.get(req);
  if (known) return known;
  const resolving = resolveAuditedOrg(req, selected);
  resolvedSelections.set(req, resolving);
  return resolving;
}

async function resolveOrgForLookup(req: SelectingRequest, selected: string): Promise<string | null | undefined> {
  try {
    return await resolveBillingOrgId(req, selected);
  } catch (error) {
    // By name, as resolveBillingOrgId does: the error classes are not identity-equal across packages.
    const name = error instanceof Error ? error.name : undefined;
    if (name === 'ForbiddenError' || name === 'NotFoundError') return undefined;
    throw error;
  }
}

async function resolveAuditedOrg(req: SelectingRequest, selected: string): Promise<string | null> {
  const organizationId = await resolveBillingOrgId(req, selected);
  if (organizationId && req.user?.isAdmin) {
    if (!isAuditRequest(req)) {
      throw new Error('resolveSelectedBillingOrgId: an admin naming an organization needs the full request to audit');
    }
    await recordAdminNonMemberBilling(req, organizationId);
  }
  return organizationId;
}

/**
 * resolveRequestPayer without the web client's selected account: the key's payer, else the named account,
 * else the saved payer. For lookups that describe an account and spend nothing.
 */
export async function resolvePayerWithoutSelection(
  req: Pick<SelectingRequest, 'user' | 'apiKeyInfo'> & MembershipRequest,
  organizationId?: string | null
): Promise<string | undefined> {
  if (!req.apiKeyInfo && organizationId === undefined) {
    // Through the request's memo, so the payer and the access checks of one call read memberships once.
    return savedPayerOrgId(req.user, () => getRequestMembershipOrgIds(req));
  }
  return resolveRequestBillingOrgId(req, organizationId);
}

/**
 * The organization a request bills, or undefined when it bills the user: resolveRequestBillingOrgId with
 * the web client's selected account between the explicit `organizationId` and the user's saved payer, which
 * is checked against current membership (savedPayerOrgId). Every billing decision for one call (admission,
 * affordability, freeze, hold, queued payload) must use this answer.
 */
export async function resolveRequestPayer(
  req: PayerRequest,
  organizationId?: string | null
): Promise<string | undefined> {
  const chosen = organizationId === undefined ? await resolveSelectedBillingOrgId(req) : organizationId;
  const payer = await resolvePayerWithoutSelection(req, chosen);
  if (organizationId === undefined) settledPayers.set(req, { organizationId: payer });
  return payer;
}

/**
 * The payer an earlier resolveRequestPayer (or assertRequestCanAfford) settled on this same request object,
 * else the rule without a selection. Only for synchronous callers outside this repo; use resolveRequestPayer.
 */
export function settledRequestPayer(
  req: Parameters<typeof resolveRequestBillingOrgId>[0],
  organizationId?: string | null
): string | undefined {
  const settled = organizationId === undefined ? settledPayers.get(req) : undefined;
  return settled ? settled.organizationId : resolveRequestBillingOrgId(req, organizationId);
}
