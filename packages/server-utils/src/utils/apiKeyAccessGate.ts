import {
  CreditHolderType,
  OAUTH_DEVICE_CLIENT_IDS,
  hasDeveloperUserTag,
  isNonSpendingApiKeyScope,
  type AdminApiKeyAccess,
  type ApiKeyExposureCeiling,
} from '@bike4mind/common';
import { oauthClientRepository } from '@bike4mind/database/models/auth/OAuthClientModel';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';
import { ForbiddenError } from './errors';
import {
  apiKeyUpgradeUrl,
  NON_SPENDING_ONLY_MESSAGE,
  PAID_EXPOSURE_CEILING_MESSAGE,
  paidScopesRefusal,
} from './apiKeyNonSpendingScopes';
import { SubscriptionOwnerType } from '../lib/subscriptions/types';
import { subscriptionRepository } from '../models/Subscription';
import { getActiveSubscriptionsForUser, type ActiveSubscriptionsRequest } from '../entitlements/activeSubscriptions';
import {
  hasPaidSubscription,
  hasPurchasedCredits,
  holdsPaidStanding,
  type PaidStandingUser,
} from '../entitlements/paidStanding';
import type { RateTierUser } from './userRateTier';

export type ApiKeyAccessMode = 'all' | 'paid' | 'disabled';

export const API_KEY_ACCESS_DENIED_MESSAGE = 'API keys require an active paid subscription';
export const CLI_ACCESS_DENIED_MESSAGE = 'The CLI and desktop app require an active paid subscription';

/** OAuth error code for a refusal by this switch, distinct from a revoked or denied grant. */
export const SUBSCRIPTION_REQUIRED_ERROR = 'subscription_required';

export type ApiKeyBillingRef = {
  billingOwnerType?: CreditHolderType;
  organizationId?: string;
  /** Trusted validation metadata, never accepted from a mint request. */
  createdByUserId?: string;
  /** Federated exchange client of this key: trusted key metadata, or a client just verified by secret. Never request input. */
  oauthExchangeClientId?: string;
};

const MODE_TTL_MS = 30_000;
let cachedMode: { value: ApiKeyAccessMode; expiresAt: number } | undefined;
let modeRead: Promise<ApiKeyAccessMode> | undefined;

/** Drops the cached setting in this process. */
export function clearApiKeyAccessModeCache(): void {
  cachedMode = undefined;
}

async function readMode(): Promise<ApiKeyAccessMode> {
  if (cachedMode && cachedMode.expiresAt > Date.now()) return cachedMode.value;
  if (modeRead) return modeRead;

  // Single-flight the refresh; an expired value never grants access on a failed read.
  modeRead = (async () => {
    const settings = await getSettingsMap(
      { adminSettings: adminSettingsRepository },
      { skipCache: true, names: ['apiKeyAccess'] }
    );
    const value = getSettingsValue('apiKeyAccess', settings);
    const mode = value === 'all' || value === 'disabled' ? value : 'paid';
    cachedMode = { value: mode, expiresAt: Date.now() + MODE_TTL_MS };
    return mode;
  })();
  try {
    return await modeRead;
  } finally {
    modeRead = undefined;
  }
}

const CLIENT_TTL_MS = 30_000;
const clientAdmits = new Map<string, { value: boolean; expiresAt: number }>();
const clientReads = new Map<string, Promise<boolean>>();

/** Drops the cached exchange-client lookups in this process. */
export function clearExchangeClientAdmitsCache(): void {
  clientAdmits.clear();
}

/**
 * Whether the exchange client lets owners without paid standing use its keys. Deliberately skips
 * isActive (a mint-time check) and federatedIdp. Lookup failures propagate and are never cached.
 */
async function exchangeClientAdmitsUnpaid(clientId: string): Promise<boolean> {
  const cached = clientAdmits.get(clientId);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const inFlight = clientReads.get(clientId);
  if (inFlight) return inFlight;

  const read = (async () => {
    const clients = await oauthClientRepository.findByClientIds([clientId]);
    const client = clients.get(clientId);
    const value = client != null && client.unpaidAccountsAllowed !== false;
    clientAdmits.set(clientId, { value, expiresAt: Date.now() + CLIENT_TTL_MS });
    return value;
  })();
  clientReads.set(clientId, read);
  try {
    return await read;
  } finally {
    clientReads.delete(clientId);
  }
}

async function orgHasPaidPlan(organizationId: string): Promise<boolean> {
  const rows = await subscriptionRepository.findActiveSubscriptionsByOwners(SubscriptionOwnerType.Organization, [
    organizationId,
  ]);
  return hasPaidSubscription(rows);
}

type ApiKeyAccessBasis = AdminApiKeyAccess['basis'];

/** Pass the user document itself: a projection without `lastCreditsPurchasedAt` refuses a credit buyer. */
export type ApiKeyAccessUser = RateTierUser & PaidStandingUser;

/** The paid-mode check shared by the gate and the admin description of it, after the purchase shortcut. */
async function hasPaidApiKeyAccess(
  user: ApiKeyAccessUser,
  billing?: ApiKeyBillingRef,
  req?: ActiveSubscriptionsRequest
): Promise<boolean> {
  const matchingRequest = req && (!req.user || req.user.id === user.id) ? req : undefined;
  const rows =
    matchingRequest?.activeSubscriptionsStrict && matchingRequest.activeSubscriptions
      ? matchingRequest.activeSubscriptions
      : await getActiveSubscriptionsForUser(user.id, { strict: true });
  if (matchingRequest) {
    matchingRequest.activeSubscriptions = rows;
    matchingRequest.activeSubscriptionsStrict = true;
  }
  if (holdsPaidStanding(user, rows)) return true;

  if (billing?.billingOwnerType === CreditHolderType.Organization && billing.organizationId) {
    return orgHasPaidPlan(billing.organizationId);
  }
  return false;
}

/**
 * Admins, developers and trusted admin-provisioned keys bypass the switch. Paid mode admits paid
 * standing (`packages/server-utils/src/entitlements/paidStanding.ts`), a key billed to an org on a paid plan, or a
 * federated exchange key whose OAuth client has not opted out of unpaid accounts. That opt-out also
 * applies in open mode. Read failures propagate so clients get a retryable 5xx.
 */
export async function isApiKeyAccessAllowed(
  user: ApiKeyAccessUser,
  billing?: ApiKeyBillingRef,
  req?: ActiveSubscriptionsRequest
): Promise<boolean> {
  if (user.isAdmin || hasDeveloperUserTag(user.tags) || billing?.createdByUserId) return true;

  const mode = await readMode();
  if (mode === 'disabled') return false;

  if (mode === 'all') {
    // Client first, so an admitting client skips the subscription read. The paid path below
    // orders the checks the other way on purpose.
    const clientId = billing?.oauthExchangeClientId;
    if (!clientId || (await exchangeClientAdmitsUnpaid(clientId))) return true;
    return hasPurchasedCredits(user) || (await hasPaidApiKeyAccess(user, billing, req));
  }

  if (hasPurchasedCredits(user) || (await hasPaidApiKeyAccess(user, billing, req))) return true;

  return billing?.oauthExchangeClientId ? exchangeClientAdmitsUnpaid(billing.oauthExchangeClientId) : false;
}

/**
 * Why the gate lets a user mint and use personal keys right now, for the admin profile. Mirrors
 * isApiKeyAccessAllowed for a key with no billing ref (a user's own standalone access); an
 * org-billed or admin-provisioned key can still pass where `allowed` is false.
 */
export async function describeApiKeyAccess(user: ApiKeyAccessUser): Promise<AdminApiKeyAccess> {
  const mode = await readMode();
  const bypass = (basis: ApiKeyAccessBasis): AdminApiKeyAccess => ({ mode, allowed: true, basis });
  if (user.isAdmin) return bypass('admin');
  if (hasDeveloperUserTag(user.tags)) return bypass('developer');
  if (mode === 'all') return bypass('open_to_all');
  if (mode === 'disabled') return { mode, allowed: false, basis: 'disabled' };
  if (hasPurchasedCredits(user)) return bypass('credit_purchase');

  const paid = await hasPaidApiKeyAccess(user);
  return { mode, allowed: paid, basis: paid ? 'paid_subscription' : 'no_paid_subscription' };
}

export async function assertApiKeyAccessAllowed(
  user: ApiKeyAccessUser,
  billing?: ApiKeyBillingRef,
  req?: ActiveSubscriptionsRequest
): Promise<void> {
  if (!(await isApiKeyAccessAllowed(user, billing, req))) {
    throw new ForbiddenError(API_KEY_ACCESS_DENIED_MESSAGE);
  }
}

/**
 * What an API key of this owner may do right now. `full`: every scope it holds. `nonSpending`: the paid-only
 * switch refuses the owner, but an MCP key may still use its non-spending scopes
 * (`NON_SPENDING_API_KEY_SCOPES`) with a private exposure ceiling. `none`: refused outright.
 * `explicitScopeOnly` and `oauthExchangeClientId` are trusted key metadata, never request input.
 */
export type ApiKeyAccessTier = 'full' | 'nonSpending' | 'none';

export type ApiKeyAccessTierRef = ApiKeyBillingRef & { explicitScopeOnly?: boolean };

export async function resolveApiKeyAccessTier(
  user: ApiKeyAccessUser,
  key?: ApiKeyAccessTierRef,
  req?: ActiveSubscriptionsRequest
): Promise<ApiKeyAccessTier> {
  if (await isApiKeyAccessAllowed(user, key, req)) return 'full';
  return key?.explicitScopeOnly && (await unpaidMcpKeyAdmitted(key)) ? 'nonSpending' : 'none';
}

/** Whether an MCP key billed this way keeps the nonSpending tier once isApiKeyAccessAllowed refuses its owner. */
async function unpaidMcpKeyAdmitted(billing: ApiKeyBillingRef | undefined): Promise<boolean> {
  // An exchange key's unpaid access is its OAuth client's call (`unpaidAccountsAllowed`), decided by the full check.
  return !billing?.oauthExchangeClientId && (await readMode()) === 'paid';
}

function accessDenied(message: string): ForbiddenError {
  return new ForbiddenError(message, { upgrade_url: apiKeyUpgradeUrl() });
}

export type MintedKeyShape = {
  scopes: readonly string[];
  explicitScopeOnly?: boolean;
  exposureCeiling?: ApiKeyExposureCeiling;
};

/**
 * The mint half of the per-scope switch: a full-tier owner mints anything, a nonSpending one only an MCP key whose
 * scopes are all non-spending and whose ceiling is private (absent defaults to private at mint). The request half
 * is apiKeyAuth, through `narrowKeyToNonSpending` (apiKeyNonSpendingScopes.ts).
 */
export async function assertApiKeyMintAllowed(
  user: ApiKeyAccessUser,
  billing: ApiKeyBillingRef | undefined,
  key: MintedKeyShape,
  req?: ActiveSubscriptionsRequest
): Promise<void> {
  const tier = await resolveApiKeyAccessTier(user, { ...billing, explicitScopeOnly: key.explicitScopeOnly }, req);
  if (tier === 'full') return;
  if (tier === 'none') {
    // Point a refused non-MCP mint at the MCP key it could still have.
    const mcpKeyWouldPass = !key.explicitScopeOnly && (await unpaidMcpKeyAdmitted(billing));
    throw accessDenied(mcpKeyWouldPass ? NON_SPENDING_ONLY_MESSAGE : API_KEY_ACCESS_DENIED_MESSAGE);
  }

  const paidScopes = key.scopes.filter(scope => !isNonSpendingApiKeyScope(scope));
  if (paidScopes.length > 0) throw paidScopesRefusal(paidScopes);
  if (key.exposureCeiling !== undefined && key.exposureCeiling !== 'private') {
    throw accessDenied(PAID_EXPOSURE_CEILING_MESSAGE);
  }
}

/** True for a session minted by the device flow, i.e. the CLI or desktop app. */
function isDeviceClientSession(session: { createdVia?: string; clientId?: string | null } | null): boolean {
  if (!session) return false;
  return (
    session.createdVia === 'device' || (OAUTH_DEVICE_CLIENT_IDS as readonly string[]).includes(session.clientId ?? '')
  );
}

/**
 * Shared web surfaces gate device sessions; dedicated API/CLI surfaces gate every JWT,
 * including browser tokens and legacy sidless tokens. `session` is the token's AuthSession row,
 * already loaded and liveness-checked by the caller (cli/auth.ts verifyJwtToken); null for a
 * sid-less token.
 */
export async function assertCliSessionAllowed(
  user: ApiKeyAccessUser,
  session: { createdVia?: string; clientId?: string | null } | null,
  options: { requireApiAccess?: boolean } = {}
): Promise<void> {
  if (user.isAdmin || hasDeveloperUserTag(user.tags)) return;

  if (!options.requireApiAccess && !isDeviceClientSession(session)) return;

  if (!(await isApiKeyAccessAllowed(user))) {
    throw new ForbiddenError(CLI_ACCESS_DENIED_MESSAGE);
  }
}
