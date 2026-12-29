import { User } from '@bike4mind/database';
import { userCanAccessTavern } from '@bike4mind/server-utils/entitlements/tavernAccess';

/**
 * Tavern access gate for WebSocket action handlers - the WS-layer counterpart
 * to the HTTP-side `assertTavernProductAccess` (packages/server-utils/src/entitlements/tavernAccess.ts).
 *
 * The `$connect` handler authenticates *identity* (JWT or API key) but does not
 * check Tavern access, and the per-action bridge/identity checks only prove who
 * the caller is and that they own the target resource - not that they may reach
 * the Tavern at all. This loads the resolved user and applies the shared
 * `userCanAccessTavern` predicate (admin, developer, or `tavern:pro` from any source), so the WS
 * action surface enforces the same grant as the HTTP surface.
 *
 * Returns a boolean rather than throwing, matching the explicit-status-code
 * style of the WS handlers: a denied caller is logged with the handler's own
 * tag and answered with a 403 before any scene broadcast fires. The projection
 * is limited to the fields entitlement resolution reads (`toEntitlementUser`).
 *
 * Cost: one projected PK lookup per gated action, plus the entitlement reads for a caller who is not an
 * admin, developer or 'tavern' tag holder. This is intentionally stateless and always-fresh - no
 * memoization by design. The lookup is cheap at current volume, and a cached result would be no fresher
 * than (and would add a staleness window on top of) the JWT/API-key lifetime
 * that already fixes the caller's identity, so caching authorization here would
 * trade correctness for a saving the access pattern does not need.
 *
 * Reads the stored admin role on purpose, without `withholdAdminRole`
 * (server/auth/apiKeyAdminScope.ts), even though a bridge key never carries `admin:*`.
 * A `cc-bridge` key is only minted by /api/cc-bridge/pair and /download, both behind
 * `assertTavernProductAccess`, and the scope is good for nothing but these gated actions, so the
 * admin role buys it only the Tavern access it was minted for. Withholding it would lock
 * out every admin without the 'tavern' tag. Demoting the owner still takes effect here.
 */
export async function connectionUserCanAccessTavern(userId: string): Promise<boolean> {
  const user = await User.findById(userId, {
    isAdmin: 1,
    tags: 1,
    email: 1,
    emailVerified: 1,
    lastCreditsPurchasedAt: 1,
    serviceAccountOrganizationId: 1,
  }).lean();
  return !!user && userCanAccessTavern({ ...user, id: userId });
}
