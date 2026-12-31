import { ForbiddenError, isFullAdmin, partnerRuleFullAdminReason, type AdminIdentity } from '@bike4mind/common';
import { assertCanChangeManagedTags } from '@client/lib/entitlements/managedUserTags';
import { assertCanChangeLakeGateTags } from '@server/admin/lakeGateTags';

type PartnerRuleGrant = Parameters<typeof partnerRuleFullAdminReason>[0] & { tags?: string[] | null };

/**
 * An identity:manage delegate may save a partner signup rule only when the saved rule grants no entitlements,
 * credits, subscription, grant package or organization, and adds no managed or lake gate tag. `rule` is the rule
 * as it will be stored, so an edit is checked against the stored values it leaves in place too.
 */
export async function assertPartnerRuleWritable(
  actor: AdminIdentity | null | undefined,
  rule: PartnerRuleGrant
): Promise<void> {
  if (isFullAdmin(actor)) return;
  const reason = partnerRuleFullAdminReason(rule);
  if (reason) throw new ForbiddenError(reason);
  assertCanChangeManagedTags(actor, [], rule.tags);
  await assertCanChangeLakeGateTags(actor, rule.tags ?? undefined);
}
