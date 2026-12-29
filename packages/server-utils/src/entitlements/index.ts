/**
 * Generic entitlement resolver (ACCESS_MODEL.md §3.1) - derive-on-read.
 *
 * Entitlements are computed at check time from (a) the user's ACTIVE
 * subscriptions (priceId -> key via the registry) and (b) the user's tags
 * (1:1 passthrough + comp-tag remap). Nothing is materialized, so revocation
 * is automatic when a subscription lapses and admin-granted Subscription rows
 * (`source: 'admin_grant'`, real priceId) grant with no extra code.
 *
 * Status policy (deliberate v1 product decision): only `status === 'active'`
 * grants - `past_due` (no dunning grace) and `trialing` deny. Changing that
 * means a status-allowlist query in `getActiveSubscriptionsForUser`, not
 * widening the repository methods.
 *
 * Owner scope: the user's own subscriptions plus those of every org they are a
 * member of (`getActiveSubscriptionsForUser`) - an org seat confers the org
 * plan's price-derived keys exactly as an owned subscription would. The same
 * row set feeds the rate tier and `/api/v1/me`. Those same orgs also give their members the products a
 * platform admin granted the org (`organizationProducts.ts`), which confer keys only: no plan, seat or credits.
 *
 * Note the webhook invalidation fan-out for seats is still separate work: the Stripe handler
 * (`apps/workers/src/events/stripe/customerSubscriptionUpdated.ts`) skips org owners, so the
 * client's cached entitlements can lag a seat change until its next refetch.
 */
import {
  applyImpliedEntitlements,
  resolveEntitlements,
  normalizeTag,
  BASE_ENTITLEMENT_KEY,
} from '../lib/entitlements/registry';
import type { EntitlementKey } from '../lib/entitlements/types';
import {
  getActiveSubscriptionsForOrganization,
  getActiveSubscriptionsForUser,
  getRequestActiveSubscriptions,
  type ActiveSubscriptionsRequest,
} from './activeSubscriptions';
import { getOrganizationProductKeys, getOrganizationProductsForUser } from './organizationProducts';
import { partnerEntitlementsForEmail } from './partnerRules';
import { resolvePaidStanding } from './paidStanding';
import { PAID_PLAN_ENTITLEMENT_KEY, hasDeveloperUserTag, type IUserDocument } from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';

/**
 * Minimal structural request shape for the entitlement helpers. Using a plain
 * interface instead of Express.Request<...> keeps this module compilable from
 * cross-package contexts (e.g. the premium overlay) where @types/passport
 * augments req.user as optional - the TS2345/TS18048 conflict with global.d.ts
 * never surfaces because express types are not imported here at all. Any
 * Express.Request (or Next.js request) is structurally assignable to this.
 */
export interface EntitlementRequest extends ActiveSubscriptionsRequest {
  entitlements?: EntitlementKey[];
  /** Attached by `baseApi()` early in the middleware chain; optional so a bare test double still fits. */
  logger?: Logger;
}

export interface EntitlementUser {
  id: string;
  tags?: string[] | null;
  isAdmin?: boolean;
  /** Granting a domain entitlement requires BOTH (verified-email gate). */
  email?: string | null;
  emailVerified?: boolean | null;
  /** Set by a credit purchase, never by an admin grant alone; unlocks `plan:paid` (see paidStanding.ts). */
  lastCreditsPurchasedAt?: Date | null;
  /** Set on an org's service account: its plan is the organization's (see activeSubscriptions.ts). */
  serviceAccountOrganizationId?: string | null;
}

/** Projects an authenticated `IUserDocument` onto the fields `getUserEntitlements` reads. */
export function toEntitlementUser(user: IUserDocument): EntitlementUser {
  return {
    id: user.id,
    tags: user.tags,
    isAdmin: user.isAdmin,
    email: user.email,
    emailVerified: user.emailVerified,
    lastCreditsPurchasedAt: user.lastCreditsPurchasedAt,
    serviceAccountOrganizationId: user.serviceAccountOrganizationId,
  };
}

/**
 * All entitlement keys the user currently holds (subscription- and
 * tag-derived). Does NOT apply the admin bypass - that is a gate concern
 * (`userHasEntitlement`), and the raw list is what `/api/entitlements`
 * returns to the client.
 *
 * Quest 3 (route-gating) note: when this lands on every libonc API request,
 * memoize per request (`req.entitlements`, following the `req.ability`
 * pattern) at the call site.
 */
export async function getUserEntitlements(
  user: EntitlementUser,
  /**
   * The user's active subscriptions (from `getActiveSubscriptionsForUser`), when the
   * caller has already loaded them - it is the same read this function would run. `/api/v1/me` passes them so `tier`
   * and `entitlements` in one response are derived from one read, and therefore
   * are derived from one snapshot read, not two reads that could race apart.
   */
  preloadedActiveSubscriptions?: readonly { priceId: string }[],
  options?: { requireComplete?: boolean }
): Promise<EntitlementKey[]> {
  // An org service account holds its organization's plan (the same rule as getRequestActiveSubscriptions,
  // strict on failure) and no partner grants: its address is a synthetic one, not a person's.
  const serviceAccountOrgId = user.serviceAccountOrganizationId;
  // The reads are independent - run them together to avoid serializing round-trips.
  const [activeSubscriptions, partnerKeys, organizationKeys] = await Promise.all([
    preloadedActiveSubscriptions ??
      (serviceAccountOrgId
        ? getActiveSubscriptionsForOrganization(serviceAccountOrgId)
        : options?.requireComplete
          ? getActiveSubscriptionsForUser(user.id, { strict: true })
          : getActiveSubscriptionsForUser(user.id)),
    serviceAccountOrgId
      ? []
      : options?.requireComplete
        ? partnerEntitlementsForEmail(user.email, user.emailVerified, { strict: true })
        : partnerEntitlementsForEmail(user.email, user.emailVerified),
    serviceAccountOrgId
      ? getOrganizationProductKeys(serviceAccountOrgId)
      : getOrganizationProductsForUser(user.id, { strict: options?.requireComplete }).then(grants =>
          grants.flatMap(grant => grant.keys)
        ),
  ]);
  // DB-backed partner rules (issue #293) union with the pure registry grants
  // (subscription + tag + env-domain). Additive so an env-configured domain
  // keeps working until it is migrated into the PartnerSignupRule collection.
  const keys = new Set(
    resolveEntitlements({
      tags: user.tags ?? [],
      activePriceIds: activeSubscriptions.map(subscription => subscription.priceId),
      email: user.email,
      emailVerified: user.emailVerified,
    })
  );
  for (const key of partnerKeys) {
    keys.add(key);
  }
  for (const key of organizationKeys) {
    keys.add(key);
  }
  const paidStanding = resolvePaidStanding(user, activeSubscriptions);
  for (const key of paidStanding.subscriberKeys) {
    keys.add(key);
  }
  // Baseline access: every authenticated user holds the reserved `base` key, so
  // any model gated only on `base` (the default for base models) is reachable
  // without a per-account tag. This is what lets tag-less OAuth/SSO/admin-created
  // accounts see base models. It is injected HERE (the single "what does this user
  // hold" chokepoint feeding both the client `/api/entitlements` and the server
  // admission gate) rather than in the pure registry, which stays grant-rows-only.
  keys.add(BASE_ENTITLEMENT_KEY);
  // Implications run last, over the union of every source, so an implying key
  // confers the same keys whether it came from a tag, domain, partner rule or
  // subscription. Must stay the only place they are applied for gating.
  const resolved = applyImpliedEntitlements(keys);
  // `plan:paid` unlocks paid-only models (the free-tier gate in modelAdmission.ts), so it comes from
  // paid standing alone (paidStanding.ts), never from a passthrough tag or any other source above.
  // An admin comps it with an `admin_grant` subscription row.
  const withoutPaidPlan = resolved.filter(key => key !== PAID_PLAN_ENTITLEMENT_KEY);
  return paidStanding.holdsPaidStanding ? [...withoutPaidPlan, PAID_PLAN_ENTITLEMENT_KEY] : withoutPaidPlan;
}

/**
 * The entitlement keys an organization's own principal holds: those its active plan and its product access
 * confer, with no tags, email or bypass. The mint-time twin of `getRequestEntitlements` for an org service account
 * (getRequestActiveSubscriptions resolves that account's rows from its org), so a product scope the
 * org key picker offers is the one its routes later admit.
 */
export async function getOrganizationEntitlements(organizationId: string): Promise<EntitlementKey[]> {
  return getUserEntitlements({ id: organizationId, serviceAccountOrganizationId: organizationId });
}

/**
 * Whether the user holds the entitlement. Admins bypass.
 *
 * Bypass-parity warning for Quest 3 (route-gating): the client gate
 * (`RestrictedPage`) bypasses for admin AND developer; this resolver
 * bypasses for admin ONLY. Call sites wiring this into APIs must decide
 * developer parity explicitly (e.g. `|| hasDeveloperUserTag(user.tags)`,
 * mirroring the product access helpers that already consume that shared
 * predicate) - otherwise a developer who passes the UI gate will 403 on
 * the API, the exact route-vs-API drift `hasDeveloperUserTag` was promoted
 * to `@bike4mind/common` to prevent.
 */
export async function userHasEntitlement(user: EntitlementUser, key: EntitlementKey): Promise<boolean> {
  if (user.isAdmin) return true;
  const entitlements = await getUserEntitlements(user);
  return entitlements.includes(normalizeTag(key));
}

/**
 * Per-request memoized entitlement list - the Quest 3 `req.entitlements` cache,
 * mirroring the `req.ability` pattern (`server/auth/auth.ts`). Resolving
 * entitlements costs a subscription DB read, so it is computed LAZILY per
 * request (only gating routes pay the query - NOT every API request, which is
 * why this is not set in global auth middleware like `req.ability`) and cached
 * on `req.entitlements` so repeated checks within one request reuse the result.
 *
 * `??=` is correct here: an empty list is a valid, non-nullish result that must
 * memoize (`||=` would re-query on every empty-entitlement request).
 */
export async function getRequestEntitlements(req: EntitlementRequest): Promise<EntitlementKey[]> {
  // Fail closed: a nullish user holds nothing (empty list = deny). baseApi populates
  // req.user before gating routes call this, so `!` below is safe once past the guard;
  // the guard is defense-in-depth for a future caller that forgets to check.
  if (!req.user) return [];
  if (req.entitlements) return req.entitlements;
  const active = await getRequestActiveSubscriptions(req);
  // The early return above covers the settled case; `??=` covers two callers that both passed
  // it before either assigned - the first write wins, so both resolve to the same list.
  return (req.entitlements ??= await getUserEntitlements(req.user, active));
}

const completeEntitlementsByRequest = new WeakMap<EntitlementRequest, Promise<EntitlementKey[]>>();

/** Strict resolution for audits and gates that must not under-grant: never reuses a memo that may hold fallbacks. */
export async function getCompleteRequestEntitlements(req: EntitlementRequest): Promise<EntitlementKey[]> {
  if (!req.user) return [];
  const cached = completeEntitlementsByRequest.get(req);
  if (cached) return cached;
  const user = req.user;
  const resolve = async (): Promise<EntitlementKey[]> => {
    try {
      const active = await getRequestActiveSubscriptions(req, { strict: true });
      return await getUserEntitlements(user, active, { requireComplete: true });
    } catch (error) {
      completeEntitlementsByRequest.delete(req);
      throw error;
    }
  };
  const pending = resolve();
  completeEntitlementsByRequest.set(req, pending);
  return pending;
}

/**
 * Generic request-scoped entitlement gate. Admins bypass (a platform-neutral
 * default, matching `userHasEntitlement`); otherwise the request must hold
 * `key`. Memoizes via `getRequestEntitlements`.
 *
 * Developer parity is intentionally NOT baked in here: "any developer-tagged
 * user bypasses any entitlement" is a product-level affordance, not a sound
 * platform default for every future consumer (a paid entitlement may
 * legitimately want to charge developers). Call sites that want the client
 * `RestrictedPage` developer bypass use `requestHasProductAccess`.
 */
export async function requestHasEntitlement(req: EntitlementRequest, key: EntitlementKey): Promise<boolean> {
  // Fail closed at this shared choke point: every product gate funnels through here,
  // so a nullish user (defensive - baseApi populates req.user in production) denies
  // rather than throwing on the downstream getUserEntitlements dereference.
  if (!req.user) return false;
  if (req.user.isAdmin) return true;
  return (await getRequestEntitlements(req)).includes(normalizeTag(key));
}

/**
 * Product API gate for premium overlays: admins, developers, or holders of `key`. The server
 * twin of the client `RestrictedPage` / `useEntitlementGate` bypass, so a staff user who can open
 * a product's page can also call its API.
 */
export async function requestHasProductAccess(req: EntitlementRequest, key: EntitlementKey): Promise<boolean> {
  if (!req.user) return false;
  return hasDeveloperUserTag(req.user.tags) || requestHasEntitlement(req, key);
}
