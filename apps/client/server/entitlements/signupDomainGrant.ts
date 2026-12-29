import '@bike4mind/server-utils/lib/settings/registerContributedSettings';
import {
  CreditHolderType,
  isGrantPackageExpired,
  isSignupGrantBlocked,
  type GrantPackageRefusalReason,
} from '@bike4mind/common';
import {
  adminSettingsRepository,
  creditLotRepository,
  creditTransactionRepository,
  grantPackageRepository,
  organizationRepository,
  userRepository,
} from '@bike4mind/database';
import type { Logger } from '@bike4mind/observability';
import { creditService, organizationService } from '@bike4mind/services';
import { notifyOrgEvent } from '@bike4mind/services/organizationService/orgEventObserver';
import { entitlementsForEmail, signupCreditsForKeys } from '@bike4mind/server-utils/lib/entitlements/registry';
import { partnerSignupGrantForEmail } from '@bike4mind/server-utils/entitlements/partnerRules';
import { grantIndividualAdminSubscription } from '@server/subscriptions/grantIndividualAdminSubscription';
import { runPartnerSignupHooks, type PartnerSignupRuleMatch } from '@server/entitlements/partnerSignupHooks';
import { pushEntitlementInvalidation, pushSubscriptionsInvalidation } from '@server/entitlements/invalidate';
import {
  notifyPartnerSignupBlockedAtCapacity,
  notifySeatCeilingRaised,
  type SeatCeilingRaiseTrigger,
} from '@server/organizations/notifySeatCeilingRaised';
import { applyOrgDomainMembership } from '@server/organizations/orgDomainClaims';
import { premiumPartnerSignupHooks } from '@server/premium-generated/premiumPartnerSignupHooks.generated';

export type SignupDomainGrantResult = {
  /** Domain signup credits added by this call; 0 when none applied or the grant failed. */
  creditsGranted: number;
  /** Balance after the grant; null when nothing was granted. */
  currentCredits: number | null;
  /** The partner org the user was just added to; null when no membership was added. */
  joinedOrganizationId: string | null;
  /** Partner-rule tags merged into the user's tags; empty when none applied or the write failed. */
  tagsApplied: string[];
  /** Plan credits added by the rule's subscription grant in this call; 0 when none. Not part of creditsGranted. */
  subscriptionCreditsGranted: number;
  /** Whether this call granted the rule's subscription; false when none applied, already active, or failed. */
  subscriptionGranted: boolean;
  /** Why the linked package withheld its credits (inactive, expired or capped); null when it did not. */
  packageRefusal: GrantPackageRefusalReason | null;
};

const NO_GRANT: SignupDomainGrantResult = {
  creditsGranted: 0,
  currentCredits: null,
  joinedOrganizationId: null,
  tagsApplied: [],
  subscriptionCreditsGranted: 0,
  subscriptionGranted: false,
  packageRefusal: null,
};

/**
 * Counts this signup against the rule's package caps. Null when a cap refused it (logged, and the
 * package records the cap hit for the admin). Otherwise the release that undoes only what this call
 * counted: a no-op with no package, or when this user already redeemed it (the stable credit
 * transactionId dedupes a re-verify).
 */
async function reservePackageRedemption(
  grantPackageId: string | null,
  userId: string,
  trigger: SeatCeilingRaiseTrigger,
  logger: Logger,
  onRefused: (reason: GrantPackageRefusalReason) => void
): Promise<(() => Promise<void>) | null> {
  if (!grantPackageId) return async () => {};
  const reservation = await grantPackageRepository.reserveRedemption(grantPackageId, userId);
  if (reservation.outcome !== 'refused') return reservation.release;
  onRefused(reservation.reason);
  logger.info(
    `Domain-grant signup credits withheld for user ${userId} (${trigger}): grant package ${grantPackageId} ` +
      `refused the redemption (${reservation.reason})`
  );
  return null;
}

/** Records which package paid for this signup. Best-effort: the credits are already granted, so a failed stamp must not undo them. */
async function stampGrantPackage(
  userId: string,
  grantPackageId: string,
  trigger: SeatCeilingRaiseTrigger,
  logger: Logger
): Promise<void> {
  try {
    await userRepository.update({ id: userId, grantPackageId });
  } catch (stampError) {
    logger.error(`Grant package ${grantPackageId} stamp failed for user ${userId} (${trigger})`, stampError);
  }
}

/**
 * Everything a newly proven email's domain confers at signup: the one-time domain signup credits,
 * partner-rule org membership (with the seat-ceiling / at-capacity alerts), partner-rule user tags,
 * the partner-rule individual subscription, and the entitlement cache wake-up. Shared by every path
 * that proves email ownership: the new-account branches of /api/otc/verify,
 * server/utils/auth/verifyCallback.ts and pages/api/auth/okta/callback.ts, and every path that
 * verifies an EXISTING account via server/auth/emailVerifiedGrants.ts.
 *
 * `email` must already be verified. Source precedence (issue #293): a DB PartnerSignupRule wins;
 * the env registry is the fallback for a domain not yet in the collection, and `matched` lets a rule
 * grant access with 0 bonus credits without falling through to the env amount.
 *
 * A matched DB rule then runs the overlay partner signup hooks (./partnerSignupHooks.ts), but only
 * when no core step failed. Signup is a one-time edge, so a skip is logged: only a re-verify (e.g. the
 * admin verify-email route) re-runs this function and reaches the hooks.
 *
 * The credits are part of the one free-credit grant allowed per canonical inbox, so they are
 * withheld when another account already claimed this user's inbox; everything else the
 * domain confers - entitlements, membership, tags, subscription - still applies.
 *
 * With no partner rule routing the domain into an org, a verified org domain claim set to auto-join
 * adds the user instead (`applyOrgDomainMembership`); a partner org rule always takes precedence.
 *
 * Never throws: each step logs and swallows its own failure so the caller's already-successful
 * verification or signup is never failed. The credit grant (stable `domain-grant-credits:${userId}`
 * transactionId), the membership write and the tag merge ($addToSet) are all idempotent, so a
 * re-run from another path or a retry cannot double-apply. The subscription grant skips when the
 * user already has any non-terminal individual subscription, and its deterministic row id makes a
 * repeat or concurrent grant a no-op.
 */
export async function applySignupDomainGrant(params: {
  userId: string;
  email: string;
  trigger: SeatCeilingRaiseTrigger;
  logger: Logger;
}): Promise<SignupDomainGrantResult> {
  const { userId, email, trigger, logger } = params;

  let domainGrantKeys: Set<string>;
  let signupCredits: number;
  // Only a DB rule can confer org membership, tags, a subscription or run partner hooks; the env
  // registry has none of these.
  let partnerRule: PartnerSignupRuleMatch | null;
  let partnerTags: string[];
  let partnerSubscription: PartnerRuleSubscription | null;
  let grantPackageId: string | null = null;
  try {
    const partnerGrant = await partnerSignupGrantForEmail(email, true);
    if (partnerGrant.matched) {
      domainGrantKeys = partnerGrant.entitlements;
      signupCredits = partnerGrant.signupCredits;
      partnerRule = {
        id: partnerGrant.ruleId,
        domain: partnerGrant.domain,
        organizationId: partnerGrant.organizationId,
      };
      partnerTags = partnerGrant.tags;
      partnerSubscription = partnerGrant.subscription;
      grantPackageId = partnerGrant.grantPackageId;
    } else {
      domainGrantKeys = entitlementsForEmail(email, true);
      signupCredits = signupCreditsForKeys(domainGrantKeys);
      partnerTags = [];
      partnerSubscription = null;
      partnerRule = null;
    }
  } catch (resolveError) {
    logger.error(`Signup domain grant could not be resolved for user ${userId} (${trigger})`, resolveError);
    return { ...NO_GRANT, tagsApplied: [] };
  }

  const result: SignupDomainGrantResult = { ...NO_GRANT, tagsApplied: [] };
  let coreStepFailed = false;
  // Kept apart from a partner join: the partner hooks below must only ever see the partner's own org.
  let orgDomainJoinedId: string | null = null;

  // A linked package replaces the rule's own credit amount; a missing, inactive or expired package
  // withholds the credits only, never the membership, tags or subscription.
  if (grantPackageId) {
    try {
      const grantPackage = await grantPackageRepository.findById(grantPackageId);
      const refusal = !grantPackage
        ? 'missing'
        : !grantPackage.active
          ? 'inactive'
          : isGrantPackageExpired(grantPackage)
            ? 'expired'
            : null;
      signupCredits = refusal || !grantPackage ? 0 : grantPackage.credits;
      if (refusal) {
        result.packageRefusal = refusal;
        logger.info(`Domain-grant signup credits withheld for user ${userId} (${trigger}): package ${refusal}`);
      }
    } catch (packageError) {
      logger.error(`Grant package ${grantPackageId} could not be read for user ${userId} (${trigger})`, packageError);
      signupCredits = 0;
      coreStepFailed = true;
    }
  }

  if (signupCredits > 0) {
    let releaseRedemption: (() => Promise<void>) | null = null;
    try {
      // Domain credits are not a second pot on top of the signup grant: one canonical inbox earns
      // one free-credit grant, so an alias of an inbox that already earned one is withheld here.
      // The claim is idempotent for the account that holds it, so a re-verify still grants once.
      // Checked before the claim, which is a write: a blocked account must not take the inbox's one grant either.
      if (isSignupGrantBlocked((await userRepository.findById(userId)) ?? {})) {
        logger.info(`Domain-grant signup credits withheld for user ${userId} (${trigger}): signup grants are blocked`);
      } else if (!(await userRepository.claimFreeCreditGrant(userId))) {
        logger.info(
          `Domain-grant signup credits withheld for user ${userId} (${trigger}): another account ` +
            `already holds the free-credit claim for this inbox`
        );
      } else {
        releaseRedemption = await reservePackageRedemption(grantPackageId, userId, trigger, logger, reason => {
          result.packageRefusal = reason;
        });
        // Null means a cap refused it: withheld on purpose, so not a failed core step.
        if (releaseRedemption) {
          const { creditHolder, creditsAdded } = await creditService.addCreditsWithLedgerRow(
            {
              ownerId: userId,
              ownerType: CreditHolderType.User,
              credits: signupCredits,
              type: 'generic_add',
              transactionId: `domain-grant-credits:${userId}`,
              reason: 'domain-grant signup credits',
              description: 'Signup credits from an email-domain grant',
            },
            {
              db: { creditTransactions: creditTransactionRepository, creditLots: creditLotRepository },
              creditHolderMethods: userRepository,
              balanceCap: 'enforce',
            }
          );
          // What landed: less than signupCredits when the balance cap clamped it.
          result.creditsGranted = creditsAdded;
          result.currentCredits = creditHolder?.currentCredits ?? null;
          if (grantPackageId) await stampGrantPackage(userId, grantPackageId, trigger, logger);
          logger.info(`Granted ${creditsAdded} one-time domain-grant signup credits to user ${userId} (${trigger})`);
        }
      }
    } catch (grantError) {
      logger.error(
        `Domain-grant signup-credit grant failed for user ${userId} (${trigger}); ` +
          `idempotent transactionId domain-grant-credits:${userId} makes a retry safe`,
        grantError
      );
      if (releaseRedemption) {
        await releaseRedemption().catch(releaseError =>
          logger.error(`Grant package ${grantPackageId} redemption release failed for user ${userId}`, releaseError)
        );
      }
      coreStepFailed = true;
    }
  }

  if (partnerRule?.organizationId) {
    const membership = await applyPartnerMembership(userId, partnerRule.organizationId, trigger, logger);
    if (membership.ok) {
      result.joinedOrganizationId = membership.joinedOrganizationId;
    } else {
      coreStepFailed = true;
    }
  } else {
    orgDomainJoinedId = await applyOrgDomainJoin(userId, email, trigger, logger);
    result.joinedOrganizationId = orgDomainJoinedId;
  }

  if (partnerTags.length > 0 && (await applyPartnerTags(userId, partnerTags, trigger, logger))) {
    result.tagsApplied = partnerTags;
  }

  if (partnerRule && partnerSubscription) {
    const granted = await applyPartnerSubscription(userId, partnerRule, partnerSubscription, trigger, logger);
    if (granted) {
      result.subscriptionGranted = true;
      result.subscriptionCreditsGranted = granted.credits;
      result.currentCredits = granted.currentCredits ?? result.currentCredits;
      await pushSubscriptionsInvalidation(userId, logger);
    }
  }

  // Before the invalidation push, so the wake-up also covers whatever state a hook wrote.
  if (partnerRule && coreStepFailed) {
    logger.warn(
      `Partner signup hooks skipped for user ${userId} (rule ${partnerRule.id}, ${trigger}): a core grant step failed`
    );
  } else if (partnerRule) {
    await runPartnerSignupHooks(premiumPartnerSignupHooks, {
      userId,
      rule: partnerRule,
      joinedOrganizationId: orgDomainJoinedId ? null : result.joinedOrganizationId,
      trigger,
      logger,
    });
  }

  // A tag can itself be an entitlement key (getUserEntitlements reads user.tags) and a subscription's
  // price can map to entitlement keys, and an organization can grant products, so they wake the cache too.
  if (
    domainGrantKeys.size > 0 ||
    result.tagsApplied.length > 0 ||
    result.subscriptionGranted ||
    result.joinedOrganizationId != null ||
    orgDomainJoinedId !== null
  ) {
    await pushEntitlementInvalidation(userId, logger);
  }

  return result;
}

/** Org-domain auto-join. Returns the joined org id, or null; logs and swallows every failure. */
async function applyOrgDomainJoin(
  userId: string,
  email: string,
  trigger: SeatCeilingRaiseTrigger,
  logger: Logger
): Promise<string | null> {
  try {
    const outcome = await applyOrgDomainMembership(userId, email);
    if (outcome.joined) {
      logger.info(`Org-domain join: added user ${userId} to org ${outcome.organizationId} (${trigger})`);
      return outcome.organizationId;
    }
    if (outcome.reason === 'at-capacity') {
      logger.info(
        `Org-domain join: org ${outcome.organizationId} is at capacity (seats ${outcome.seats}); ` +
          `user ${userId} not added (${trigger})`
      );
    }
  } catch (joinError) {
    logger.error(
      `Org-domain join failed for user ${userId} (${trigger}); membership is idempotent so a retry is safe`,
      joinError
    );
  }
  return null;
}

type PartnerMembershipOutcome = { ok: true; joinedOrganizationId: string | null } | { ok: false };

type PartnerRuleSubscription = { priceId: string; durationMonths: number };

/**
 * Grants a partner rule's individual subscription through the admin-grant path. Skips when the user
 * already has any non-terminal individual subscription (never stacks a plan on a Stripe subscriber), which
 * also makes a re-run from the signup and email-verify paths a no-op. Returns the credits and
 * post-grant balance when newly granted, null otherwise.
 */
async function applyPartnerSubscription(
  userId: string,
  { id: ruleId, domain }: PartnerSignupRuleMatch,
  subscription: PartnerRuleSubscription,
  trigger: SeatCeilingRaiseTrigger,
  logger: Logger
): Promise<{ credits: number; currentCredits: number | null } | null> {
  const { priceId, durationMonths } = subscription;
  try {
    const grant = await grantIndividualAdminSubscription({
      userId,
      priceId,
      durationMonths,
      grantedBy: `partner-rule:${ruleId}`,
      grantedReason: `partner signup rule ${domain}`,
      skipIfAnyActiveIndividual: true,
      // One grant per rule per user, ever: a re-verify after the plan lapses must not re-grant it.
      subscriptionId: `partner_grant_${ruleId}_${userId}`,
      onBalanceCapExceeded: 'clamp',
    });
    if (grant.status === 'granted') {
      logger.info(
        `Partner-rule subscription: granted ${priceId} for ${durationMonths} month(s) to user ${userId} (${trigger})`
      );
      return { credits: grant.credits, currentCredits: grant.currentCredits };
    }
    if (grant.status === 'already_active') {
      logger.info(
        `Partner-rule subscription: user ${userId} already has an active individual subscription (${trigger}); skipped`
      );
    } else if (grant.status === 'already_granted') {
      logger.info(`Partner-rule subscription: rule subscription already granted to user ${userId} (${trigger})`);
    } else {
      logger.warn(
        `Partner-rule subscription not granted to user ${userId} (rule ${ruleId}): unknown plan ${priceId}; ` +
          `the plan was likely removed after the rule was saved`
      );
    }
  } catch (subscriptionError) {
    logger.error(
      `Partner-rule subscription grant failed for user ${userId} (rule ${ruleId}, ${trigger}); not retried ` +
        `automatically - grant ${priceId} for ${durationMonths} month(s) by hand via admin grant-subscription`,
      subscriptionError
    );
  }
  return null;
}

/** Merges a partner rule's tags into the user's tags. Returns whether the write succeeded. */
async function applyPartnerTags(
  userId: string,
  tags: string[],
  trigger: SeatCeilingRaiseTrigger,
  logger: Logger
): Promise<boolean> {
  try {
    await userRepository.addTagsToUser(userId, tags);
    logger.info(`Partner-rule tags: applied [${tags.join(', ')}] to user ${userId} (${trigger})`);
    return true;
  } catch (tagError) {
    logger.error(
      `Partner-rule tag stamp failed for user ${userId} (${trigger}); not retried automatically - ` +
        `re-adding [${tags.join(', ')}] by hand is safe ($addToSet)`,
      tagError
    );
    return false;
  }
}

/**
 * Derive-on-write org membership for a partner rule. applyPartnerRuleMembership re-reads the
 * verified user, is idempotent, and never removes anyone. `joinedOrganizationId` is the org id when
 * the user was added; at-capacity and org-missing are handled outcomes, only a thrown write is not ok.
 */
async function applyPartnerMembership(
  userId: string,
  organizationId: string,
  trigger: SeatCeilingRaiseTrigger,
  logger: Logger
): Promise<PartnerMembershipOutcome> {
  try {
    const membership = await organizationService.applyPartnerRuleMembership(
      { userId, organizationId },
      {
        db: { users: userRepository, organizations: organizationRepository, adminSettings: adminSettingsRepository },
        logger,
      }
    );
    if (membership.added) {
      logger.info(`Partner-rule org membership: added user ${userId} to org ${organizationId} (${trigger})`);
      // Here rather than in the service, so the bulk backfill route re-running the rule stays quiet.
      await notifyOrgEvent({ type: 'member_joined', organizationId, userId });
      if (membership.reason === 'added-seat-raised') {
        // The join and raise already committed; the alert/audit is best-effort and never throws.
        await notifySeatCeilingRaised(
          {
            organizationId,
            userId,
            previousSeats: membership.previousSeats,
            newSeats: membership.newSeats,
            trigger,
          },
          logger
        );
      }
      return { ok: true, joinedOrganizationId: organizationId };
    }
    if (membership.reason === 'at-capacity') {
      // No auto-raise: a Stripe-billed org (ceiling not raised out of band) or a non-Stripe org
      // already at MAX_SEATS (#1424). Alert an admin to add seats and admit this stranded user.
      await notifyPartnerSignupBlockedAtCapacity({ organizationId, userId, seats: membership.seats, trigger }, logger);
      await notifyOrgEvent({ type: 'seat_limit', organizationId, seats: membership.seats });
    } else if (membership.reason === 'org-missing') {
      // Surfaces a misconfiguration (dangling org ref) without failing the signup.
      logger.warn(`Partner-rule org membership not applied for user ${userId} (org ${organizationId}): org-missing`);
    }
  } catch (membershipError) {
    logger.error(
      `Partner-rule org auto-add failed for user ${userId} (org ${organizationId}, ${trigger}); ` +
        `membership is idempotent so a retry is safe`,
      membershipError
    );
    return { ok: false };
  }
  return { ok: true, joinedOrganizationId: null };
}
