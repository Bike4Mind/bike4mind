import { ACCOUNT_CAMPAIGN_AXES, type AccountCampaignGroup, type LinkRule, type LinkRuleFacts } from '@bike4mind/common';

/**
 * Deterministic link rules: account facts that decide a reversible graduated tier (Limit or Hold
 * signup grant) when the abuse model does not act. Pure; the facts are loaded by
 * packages/server-utils/src/security/autoContainment/linkRuleFacts.ts and the tier gates applied in
 * policy.ts. Thresholds and order are part of the versioned table (INTERVENTION_POLICY_VERSION).
 */

export type LinkRuleTier = 'limit' | 'holdGrant';

export type LinkRuleHit = { rule: LinkRule; tier: LinkRuleTier; why: string };

export type LinkRuleDecision = { tier: LinkRuleTier; userIds: string[]; rules: LinkRule[]; reason: string };

export const MIN_DOMAIN_CLUSTER_ACCOUNTS = 3;
export const MIN_DOMAIN_CLUSTER_SPENDERS = 2;
/** Equals the campaign engine's own floor (ACCOUNT_CAMPAIGN_MIN_DIRECT_MEMBERS) today; raise it to tighten the rule. */
export const MIN_CAMPAIGN_DIRECT_MEMBERS = 3;
/** Every campaign axis: the member's own evidence must link it on affiliation, client and behavior. */
export const MIN_CAMPAIGN_AXES = ACCOUNT_CAMPAIGN_AXES.length;
/**
 * The other rules read live facts; this one reads the stored group, so a group the hourly sweep stopped
 * refreshing is not acted on. Same bound as the model evidence (MAX_EVIDENCE_AGE_MS in policy.ts).
 */
export const MAX_CAMPAIGN_GROUP_AGE_MS = 24 * 60 * 60 * 1000;

/** Order of the rules within a tier; a limit rule always outranks a holdGrant one. */
export const LINK_RULE_PRECEDENCE: readonly LinkRule[] = [
  'bannedSameDevice',
  'sharedOwnedDomain',
  'campaignMember',
  'heldSignupDomain',
];

const TIER_RANK: Record<LinkRuleTier, number> = { limit: 0, holdGrant: 1 };

function firingRules(facts: LinkRuleFacts): LinkRuleHit[] {
  const hits: LinkRuleHit[] = [];
  const devices = facts.bannedSameDevice ?? 0;
  if (devices >= 1) {
    const spent = facts.creditsSpent > 0;
    hits.push({
      rule: 'bannedSameDevice',
      tier: spent ? 'limit' : 'holdGrant',
      why: `same device as ${devices} banned account(s), ${spent ? 'spent credits' : 'no spend yet'}`,
    });
  }
  const cluster = facts.ownedDomainCluster;
  if (cluster && cluster.accounts >= MIN_DOMAIN_CLUSTER_ACCOUNTS && cluster.spenders >= MIN_DOMAIN_CLUSTER_SPENDERS) {
    hits.push({
      rule: 'sharedOwnedDomain',
      tier: facts.creditsSpent > 0 ? 'limit' : 'holdGrant',
      why: `${cluster.accounts} accounts on ${cluster.domain}, ${cluster.spenders} spent credits`,
    });
  }
  const campaign = facts.campaign;
  // Unknown spend would pick the tier blind, so the rule does not fire then (as the device rule).
  if (
    campaign &&
    facts.spendKnown &&
    campaign.directMembers >= MIN_CAMPAIGN_DIRECT_MEMBERS &&
    campaign.axes >= MIN_CAMPAIGN_AXES
  ) {
    const spent = facts.creditsSpent > 0;
    hits.push({
      rule: 'campaignMember',
      tier: spent ? 'limit' : 'holdGrant',
      why: `direct member of a ${campaign.directMembers}-account campaign linked on ${campaign.axes} independent axes, ${spent ? 'spent credits' : 'no spend yet'}`,
    });
  }
  if (facts.adminHeldDomain !== null) {
    hits.push({
      rule: 'heldSignupDomain',
      tier: 'holdGrant',
      why: `signup domain ${facts.adminHeldDomain} blocked by an admin`,
    });
  }
  return hits;
}

/** Every rule that fires for one account, the one deciding its tier first; empty when the account is never touched. */
export function evaluateLinkRules(facts: LinkRuleFacts): LinkRuleHit[] {
  if (facts.paying || facts.partnerDomain) return [];
  return firingRules(facts).sort(
    (a, b) =>
      TIER_RANK[a.tier] - TIER_RANK[b.tier] ||
      LINK_RULE_PRECEDENCE.indexOf(a.rule) - LINK_RULE_PRECEDENCE.indexOf(b.rule)
  );
}

/**
 * One tier for a detection: the strongest any account earned, applied only to the accounts that earned it,
 * so no account gets a stronger scope than its own rules chose. Records every rule that fired for those
 * accounts, not only the deciding one. Null when no rule fires.
 */
export function decideLinkRules(facts: readonly LinkRuleFacts[]): LinkRuleDecision | null {
  const fired = facts.flatMap(account => {
    const hits = evaluateLinkRules(account);
    return hits.length > 0 ? [{ userId: account.userId, tier: hits[0].tier, hits }] : [];
  });
  if (fired.length === 0) return null;
  const tier: LinkRuleTier = fired.some(account => account.tier === 'limit') ? 'limit' : 'holdGrant';
  const earned = fired.filter(account => account.tier === tier);
  const hits = earned.flatMap(account => account.hits);
  return {
    tier,
    userIds: [...new Set(earned.map(({ userId }) => userId))],
    rules: LINK_RULE_PRECEDENCE.filter(rule => hits.some(hit => hit.rule === rule)),
    reason: [...new Set(hits.map(({ why }) => why))].join('; '),
  };
}

/**
 * The campaign fact for one account of a detection, from its stored group; null when the detection has no
 * group, the group is older than MAX_CAMPAIGN_GROUP_AGE_MS, or the account is not a listed direct member (a
 * transitive member is never a reason to act on it). An axis counts only from evidence that also names
 * another direct member, so a value shared only with transitive members does not add one.
 */
export function campaignFactFor(
  group: AccountCampaignGroup | null,
  userId: string,
  now: Date
): LinkRuleFacts['campaign'] {
  if (!group || now.getTime() - group.lastObservedAt.getTime() > MAX_CAMPAIGN_GROUP_AGE_MS) return null;
  const direct = new Set(group.members.filter(member => member.membership === 'direct').map(m => m.userId));
  if (!direct.has(userId)) return null;
  const axes = new Set(
    group.evidence
      .filter(entry => entry.userIds.includes(userId) && entry.userIds.some(id => id !== userId && direct.has(id)))
      .map(entry => entry.axis)
  );
  return { directMembers: group.totals.direct, axes: axes.size };
}
