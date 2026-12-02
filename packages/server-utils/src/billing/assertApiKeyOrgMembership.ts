import { isOrgServiceAccountOf, type IOrganizationDocument, type IUserDocument } from '@bike4mind/common';
import { isCurrentOrgMember } from '@bike4mind/services/organizationService/orgAuthority';
import { BadRequestError } from '../utils/errors';
import { persistedIsAdmin } from '../auth/apiKeyAdminScope';

export const API_KEY_DEPARTED_HOLDER_MESSAGE =
  'This API key bills an organization you are no longer a member of. Re-mint the key to continue.';

/** The key holder fields the rule reads. Pass all of them: a missing service-account field fails closed. */
export type ApiKeyHolder = Pick<IUserDocument, 'id' | 'isAdmin'> &
  Partial<Pick<IUserDocument, 'isSystem' | 'serviceAccountOrganizationId'>>;

type ApiKeyOrgMembershipInput = {
  billingOrg: IOrganizationDocument | null;
  billingUser: ApiKeyHolder;
  isApiKeyCaller: boolean;
};

/** The predicate behind assertApiKeyOrgMembership, for callers that report the failure as a value. */
export function isApiKeyOrgMembershipStale({
  billingOrg,
  billingUser,
  isApiKeyCaller,
}: ApiKeyOrgMembershipInput): boolean {
  return (
    !!billingOrg &&
    isApiKeyCaller &&
    !persistedIsAdmin(billingUser) &&
    !isOrgServiceAccountOf(billingUser, billingOrg.id) &&
    !isCurrentOrgMember(billingOrg, billingUser.id)
  );
}

/**
 * Fail closed when an org-billed API key's holder is no longer on the org it bills.
 *
 * Mint-time trust is not use-time trust: an org-billed key carries its billing target stamped on it
 * and never revisited, so a key whose minting user has since left the org would keep drawing on that
 * org's shared pool. Scoped to the API-key path only: that caller asked for org billing explicitly,
 * whereas the implicit JWT own-org fallback must degrade rather than refuse a caller on a stale
 * pointer. executeCompletion (b4m-core/services/src/cliCompletions.ts) applies the same rule on the
 * completions path but throws a plain Error, so keep the two rules in step when either changes.
 *
 * A platform admin mints org-billed keys on a customer org's behalf (user-api-keys/index.ts admits
 * them explicitly) and is never on that org's roster, so the authority arm is checked here rather
 * than inside isCurrentOrgMember, which reports roster attachment only. The org's own service account
 * (an org-owned key's holder) is never on the roster either, and is admitted the same way.
 */
export function assertApiKeyOrgMembership(input: ApiKeyOrgMembershipInput): void {
  if (isApiKeyOrgMembershipStale(input)) {
    throw new BadRequestError(API_KEY_DEPARTED_HOLDER_MESSAGE);
  }
}
