import { ForbiddenError, isFullAdmin, partnerRuleFullAdminReason, type AdminIdentity } from '@bike4mind/common';

type PartnerRuleGrant = Parameters<typeof partnerRuleFullAdminReason>[0];

/**
 * An identity:manage delegate may save a partner signup rule only when the saved rule grants no credits,
 * subscription, grant package or organization. `rule` is the rule as it will be stored, so an edit is
 * checked against the stored values it leaves in place too.
 */
export function assertPartnerRuleWritable(actor: AdminIdentity | null | undefined, rule: PartnerRuleGrant): void {
  if (isFullAdmin(actor)) return;
  const reason = partnerRuleFullAdminReason(rule);
  if (reason) throw new ForbiddenError(reason);
}
