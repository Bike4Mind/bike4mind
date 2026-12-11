import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import { recordAdminActionFromRequest, type ActorIdentity, type AuditRequest } from './adminAudit';

/** The transport fields an audit entry stamps (ip, user agent, route, request id), for callers that resolve the user themselves. */
export type BillingAuditTransport = Pick<AuditRequest, 'headers' | 'url' | 'socket' | 'ip' | 'requestId' | 'logger'>;

/** The request an audit entry is written against when the caller loaded the user and key itself rather than through auth middleware. */
export const auditRequestFor = (
  transport: BillingAuditTransport,
  user: ActorIdentity,
  apiKeyInfo?: { keyId: string }
): AuditRequest => Object.assign(Object.create(transport), { user, apiKeyInfo }) as AuditRequest;

/**
 * True when `req` carries the transport fields an audit entry stamps (headers, url). Billing
 * resolvers accept narrower request shapes, so they check this before auditing.
 */
export const isAuditRequest = (req: object): req is AuditRequest => 'headers' in req && 'url' in req;

/**
 * Records a platform admin naming an organization they do not belong to as the payer of a request
 * (`org.billing.admin_non_member`), awaited before the spend: the catalogue entry is strict, so a failed
 * write fails the request. It is written when the payer is resolved, so a request refused afterwards
 * (insufficient credits, a spend freeze) still has its entry: it marks that the admin named the org, not
 * that a charge landed. Call it with an org id `resolveActiveOrg` has already validated.
 *
 * Membership is `findMembershipOrgIds` (owner or a read/write ACL row), the same set the staff read
 * audit uses (`recordOrganizationRead`), so an admin who reaches an org only through a group is still
 * recorded, erring toward over-auditing. Who paid how much is already on the UsageEvent rows
 * (`userId`, `ownerId`); this entry marks that the payer was not the admin's own.
 *
 * Keyed on the request user's own `isAdmin`: a caller the route already treats as a non-admin (a key
 * without `admin:*`, see resolveCompletionBillingOrgId) is membership-checked upstream and never reaches here.
 */
export async function recordAdminNonMemberBilling(req: AuditRequest, organizationId: string): Promise<void> {
  const admin = req.user;
  if (!admin?.isAdmin) return;

  const memberOrgIds = await organizationRepository.findMembershipOrgIds(admin.id);
  if (memberOrgIds.includes(organizationId)) return;

  const organization = await organizationRepository.findById(organizationId);
  const name = organization?.name || organizationId;
  await recordAdminActionFromRequest(req, {
    action: 'org.billing.admin_non_member',
    target: { kind: 'organization', id: organizationId, displayName: name },
    organizationId,
    summary: `named organization ${name} as payer as a non-member admin`,
  });
}
