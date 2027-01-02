import { userRepository } from '@bike4mind/database';
import { BadRequestError, NotFoundError } from '@bike4mind/utils';
import { adminApi } from '@server/middlewares/adminApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { getActiveSubscriptionsForUser } from '@bike4mind/server-utils/entitlements/activeSubscriptions';
import { getEntitlingPlanByPriceId } from '@bike4mind/server-utils/lib/userSubscriptions/utils';
import {
  DOMAIN_GRANTS,
  IMPLIED_ENTITLEMENTS,
  PRICE_ENTITLEMENTS,
  allKnownEntitlementKeys,
  applyImpliedEntitlements,
  entitlementsForTags,
  grantTagForEntitlement,
  isBypassExemptEntitlement,
  normalizeTag,
} from '@bike4mind/server-utils/lib/entitlements/registry';
import { getOrganizationProductsForUser } from '@bike4mind/server-utils/entitlements/organizationProducts';
import { partnerEntitlementsForEmail } from '@bike4mind/server-utils/entitlements/partnerRules';
import { entitlementsForPaidSubscription } from '@bike4mind/server-utils/entitlements/paidStanding';
import { ApiKeyScope, hasDeveloperUserTag, CREDITS_PAGE_READ } from '@bike4mind/common';
import type { EntitlementKey } from '@bike4mind/server-utils/lib/entitlements/types';

type EntitlementSourceType =
  'tag' | 'domain' | 'subscription' | 'organization' | 'implied' | 'admin-bypass' | 'developer-bypass';

interface EntitlementSource {
  type: EntitlementSourceType;
  detail: string;
}

interface EntitlementRow {
  key: EntitlementKey;
  held: boolean;
  /** The comp tag that grants this key via the admin panel's tag toggle, if one exists. */
  grantTag?: string;
  sources: EntitlementSource[];
}

/**
 * Admin-only "why does this user have (or lack) product access" resolver -
 * the fix for phantom-access visibility (admin-roles-product-access-redesign M2+M4). Unlike
 * `getUserEntitlements` (which returns only the held key set for gating),
 * this walks EVERY known product key and records every contributing source
 * -tag / domain / subscription / organization / implied / admin bypass / developer-tag bypass - so an
 * admin can see and revoke a phantom grant instead of guessing at it. The two
 * bypass sources are suppressed for bypass-exempt keys (see
 * `isBypassExemptEntitlement`), whose enforcement honors neither bypass, so the
 * report matches the gate for them. Note this reports on the VIEWED user; a
 * feature gated on a different principal (e.g. an org-billed embed key resolves
 * the org billing owner) matches only when that principal is the viewed user.
 */
const handler = adminApi({ requiredScopes: [ApiKeyScope.ADMIN], adminPermissions: { GET: CREDITS_PAGE_READ } }).get(
  asyncHandler(async (req, res) => {
    const { userId } = req.query as { userId: string };
    if (typeof userId !== 'string') {
      throw new BadRequestError('Invalid user ID');
    }

    const user = await userRepository.findById(userId);
    if (!user) {
      throw new NotFoundError('User not found');
    }

    const tags = user.tags ?? [];
    const emailVerified = user.emailVerified === true;
    const emailDomain = (() => {
      if (!emailVerified || !user.email) return null;
      const at = user.email.lastIndexOf('@');
      if (at < 0) return null;
      return normalizeTag(user.email.slice(at + 1));
    })();

    const [activeSubscriptions, partnerKeys, organizationProducts] = await Promise.all([
      getActiveSubscriptionsForUser(userId),
      partnerEntitlementsForEmail(user.email, user.emailVerified),
      getOrganizationProductsForUser(userId),
    ]);

    const isDeveloper = hasDeveloperUserTag(tags);

    // The catalog (`allKnownEntitlementKeys`) deliberately excludes pattern-matched families
    // like `datalake:<slug>` (see registry.ts) - there is no fixed row to list. Widen the
    // reported key set to also cover any partner- or organization-granted key outside the catalog, so a
    // `datalake:` grant still gets a row (with its real sources, bypass included) instead of
    // being invisible to this "why does this user have access" report.
    const knownKeys = allKnownEntitlementKeys();
    const grantedKeys = [...partnerKeys, ...organizationProducts.flatMap(grant => grant.keys)];
    const reportedKeys = [...new Set([...knownKeys, ...grantedKeys])];

    const paidSubscriptionKeys = new Set<string>(entitlementsForPaidSubscription(activeSubscriptions));

    const literalSources = new Map<EntitlementKey, EntitlementSource[]>();
    for (const key of reportedKeys) {
      const sources: EntitlementSource[] = [];

      // Same tag->key rule as the panel's live axis (`entitlementsForTags`): 1:1 by the
      // tag's own name, or through a TAG_GRANTS remap.
      for (const tag of tags) {
        if (entitlementsForTags([tag]).has(key)) {
          sources.push({ type: 'tag', detail: tag });
        }
      }

      if (emailDomain && DOMAIN_GRANTS.get(emailDomain)?.includes(key)) {
        sources.push({ type: 'domain', detail: emailDomain });
      }
      if (partnerKeys.has(key)) {
        sources.push({ type: 'domain', detail: `${emailDomain ?? 'unknown domain'} (partner rule)` });
      }

      for (const subscription of activeSubscriptions) {
        if (PRICE_ENTITLEMENTS.get(subscription.priceId)?.includes(key)) {
          const planName = getEntitlingPlanByPriceId(subscription.priceId)?.name ?? subscription.priceId;
          sources.push({ type: 'subscription', detail: planName });
        }
      }
      if (paidSubscriptionKeys.has(key)) {
        sources.push({ type: 'subscription', detail: 'Active paid subscription' });
      }
      for (const { keys, organizationName } of organizationProducts) {
        if (keys.includes(key)) sources.push({ type: 'organization', detail: organizationName });
      }
      literalSources.set(key, sources);
    }

    // Implications are expanded from LITERAL grants only (never a bypass), through the same
    // `applyImpliedEntitlements` that `getUserEntitlements` runs, so this report and the
    // enforced key set agree. The detail names the implying key.
    const literallyHeld = reportedKeys.filter(key => (literalSources.get(key) ?? []).length > 0);
    const heldWithImplied = new Set(applyImpliedEntitlements(literallyHeld));

    const rows: EntitlementRow[] = reportedKeys.map(key => {
      const sources = [...(literalSources.get(key) ?? [])];
      for (const [ifHeld, alsoGrant] of IMPLIED_ENTITLEMENTS) {
        if (alsoGrant.includes(key) && heldWithImplied.has(ifHeld)) {
          sources.push({ type: 'implied', detail: ifHeld });
        }
      }

      // Bypass-exempt keys (e.g. embed white-label) are enforced against the
      // owner's literal grant and honor NEITHER bypass - reporting a bypass
      // source for them would claim access the gate won't confer. Suppress both
      // so held/sources match `getUserEntitlements` (the enforcement resolver).
      if (!isBypassExemptEntitlement(key)) {
        if (user.isAdmin) {
          sources.push({ type: 'admin-bypass', detail: 'Super Admin' });
        }
        if (isDeveloper) {
          sources.push({ type: 'developer-bypass', detail: 'Developer tag' });
        }
      }

      return {
        key,
        held: sources.length > 0,
        grantTag: grantTagForEntitlement(key),
        sources,
      };
    });

    return res.status(200).json({ entitlements: rows });
  })
);

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
