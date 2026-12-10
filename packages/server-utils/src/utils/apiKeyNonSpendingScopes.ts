import { isNonSpendingApiKeyScope, type ApiKeyExposureCeiling } from '@bike4mind/common';
import { ForbiddenError } from './errors';

/**
 * Pure helpers of the per-scope paid-only switch (apiKeyAccessGate.ts `resolveApiKeyAccessTier`), kept apart from
 * the gate so callers and their tests use them without the gate's database reads.
 */

/** Where a refused owner can upgrade: absolute when the stage knows its URL. */
export function apiKeyUpgradeUrl(): string {
  const appUrl = process.env.APP_URL?.trim().replace(/\/+$/, '');
  return `${appUrl ?? ''}/subscribe`;
}

export const NON_SPENDING_ONLY_MESSAGE =
  'Without an active paid subscription, an API key can only be an MCP key holding non-spending scopes';
export const PAID_EXPOSURE_CEILING_MESSAGE = 'An exposure ceiling above private requires an active paid subscription';

export function paidScopesRefusal(paidScopes: readonly string[]): ForbiddenError {
  return new ForbiddenError(`These API key scopes require an active paid subscription: ${paidScopes.join(', ')}`, {
    paid_scopes: [...paidScopes],
    upgrade_url: apiKeyUpgradeUrl(),
  });
}

export const BILLED_ROUTE_MESSAGE = 'This endpoint spends credits and requires an active paid subscription';

/** Refusal for a route that bills credits (EndpointContract.spendsCredits), whatever non-spending scope the key holds. */
export function billedRouteRefusal(): ForbiddenError {
  return new ForbiddenError(BILLED_ROUTE_MESSAGE, { upgrade_url: apiKeyUpgradeUrl() });
}

/** The scopes and ceiling a nonSpending-tier key keeps on a request: its non-spending scopes, at most private. */
export function narrowKeyToNonSpending<Scope extends string>(
  scopes: readonly Scope[]
): {
  scopes: Scope[];
  paidScopes: Scope[];
  exposureCeiling: ApiKeyExposureCeiling;
} {
  return {
    scopes: scopes.filter(isNonSpendingApiKeyScope),
    paidScopes: scopes.filter(scope => !isNonSpendingApiKeyScope(scope)),
    exposureCeiling: 'private',
  };
}
