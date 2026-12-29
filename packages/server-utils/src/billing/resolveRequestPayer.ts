import type { IncomingHttpHeaders } from 'http';
import { BILLING_ACCOUNT_HEADER, PERSONAL_BILLING_ACCOUNT, type IUserDocument } from '@bike4mind/common';
import type { ILogger } from '@bike4mind/observability';
import { resolveBillingOrgId } from '../utils/orgAccess';
import { isAuditRequest, recordAdminNonMemberBilling } from '../utils/orgBillingAudit';
import { resolveRequestBillingOrgId } from './resolveRequestBillingOrgId';

type SelectingRequest = {
  user?: IUserDocument;
  apiKeyInfo?: Parameters<typeof resolveRequestBillingOrgId>[0]['apiKeyInfo'];
  headers?: IncomingHttpHeaders;
  logger?: Pick<ILogger, 'warn'>;
};

/** `headers` is required so a hand-built slice cannot lose the selection; work with no HTTP request passes `{}`. */
export type PayerRequest = SelectingRequest & { headers: IncomingHttpHeaders };

const resolvedSelections = new WeakMap<object, Promise<string | null>>();

/**
 * The account a session caller selected in the web client (BILLING_ACCOUNT_HEADER): a validated
 * organization id, `null` for personal credits, `undefined` when the request names none. An organization
 * the caller does not belong to throws rather than falling back to another payer. Always `undefined` for an
 * API key, whose payer is fixed on the key.
 *
 * `audit: false` is for lookups that spend nothing. Otherwise the answer is kept per request, so the
 * several checks of one paid call read the same payer and write at most one admin audit entry.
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
  if (!audit) return resolveBillingOrgId(req, selected);

  const known = resolvedSelections.get(req);
  if (known) return known;
  const resolving = resolveAuditedOrg(req, selected);
  resolvedSelections.set(req, resolving);
  return resolving;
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
 * The organization a request bills, or undefined when it bills the user: resolveRequestBillingOrgId with
 * the web client's selected account between the explicit `organizationId` and the home org. Every billing
 * decision for one call (admission, affordability, freeze, hold, queued payload) must use this answer.
 */
export async function resolveRequestPayer(
  req: PayerRequest,
  organizationId?: string | null
): Promise<string | undefined> {
  const chosen = organizationId === undefined ? await resolveSelectedBillingOrgId(req) : organizationId;
  return resolveRequestBillingOrgId(req, chosen);
}
