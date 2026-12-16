/**
 * The MCP connector branch of POST /api/oauth/code (pages/api/oauth/code.ts), called by the /oauth/authorize page for
 * a signed-in user. A connector is shown the consent screen on every authorization, even when a saved grant covers its
 * scopes, must use PKCE, and must name the MCP endpoint as its RFC 8707 resource; the code is bound to that resource.
 * The consent stores the exposure ceiling the user picked, which connectorGrantAuth enforces on every request.
 * A requested credit-spending scope (MCP_CONNECTOR_SPENDING_SCOPES) is granted only when the user ticks it, and
 * ticking one sets the grant's monthly spend cap (billing/keyMonthlySpendCap.ts enforces it at every charge point).
 */
import type { Response } from 'express';
import {
  API_KEY_EXPOSURE_CEILINGS,
  ApiKeyScope,
  CreditHolderType,
  type ApiKeyExposureCeiling,
  MCP_API_KEY_SCOPES,
  MCP_CONNECTOR_GRANT_SOURCE,
  MCP_DCR_UNVERIFIED_CLIENT_MESSAGE,
  MCP_OPT_IN_API_KEY_SCOPES,
  isMcpConnectorRequestableScope,
  isMcpConnectorSpendingScope,
} from '@bike4mind/common';
import { oauthGrantRepository } from '@bike4mind/database/models/auth/OAuthGrantModel';
import {
  API_KEY_ACCESS_DENIED_MESSAGE,
  SUBSCRIPTION_REQUIRED_ERROR,
  resolveApiKeyAccessTier,
  type ApiKeyAccessUser,
} from '@bike4mind/server-utils/utils/apiKeyAccessGate';
import {
  PAID_EXPOSURE_CEILING_MESSAGE,
  apiKeyUpgradeUrl,
  narrowKeyToNonSpending,
  paidScopesRefusal,
} from '@bike4mind/server-utils/utils/apiKeyNonSpendingScopes';
import { generateAuthCode } from '@server/auth/oauthServer';
import { ClientMetadataError, redirectUriMatches, resolveClientMetadataDocument } from './clientMetadataDocument';
import { connectorClientHost, mcpResourceUrl, oauthIssuer, redirectUriHost } from './resource';

type LogError = (error: string, status: number) => void;

/**
 * A connector as the authorize step sees it, from a metadata document or a registration row. `verified` is false only
 * for a dynamic registration with a redirect URI off the allowlist (register.ts); a metadata document's redirects are
 * pinned to its own origin, so it counts as verified.
 */
export type ConnectorClient = { clientId: string; name: string; redirectUris: readonly string[]; verified: boolean };

const OFFLINE_ACCESS_SCOPE = 'offline_access';

/** Scopes granted when a connector asks for none: the MCP key preset without its opt-in scopes. */
export const MCP_CONNECTOR_DEFAULT_SCOPES: readonly ApiKeyScope[] = MCP_API_KEY_SCOPES.filter(
  scope => !MCP_OPT_IN_API_KEY_SCOPES.includes(scope)
);

/**
 * Resolves a metadata-document client and checks `redirectUri` against it.
 * @returns the client, or an error message for the authorize page.
 */
export async function resolveDocumentClient(
  clientId: string,
  redirectUri: string
): Promise<{ client: ConnectorClient } | { error: string }> {
  try {
    const metadata = await resolveClientMetadataDocument(clientId);
    if (!redirectUriMatches(redirectUri, metadata.redirectUris)) return { error: 'redirect_uri is not registered' };
    return { client: { clientId, name: metadata.clientName, redirectUris: metadata.redirectUris, verified: true } };
  } catch (error) {
    if (error instanceof ClientMetadataError) return { error: error.message };
    throw error;
  }
}

export async function authorizeConnector(
  res: Response,
  params: {
    user: ApiKeyAccessUser;
    req?: Parameters<typeof resolveApiKeyAccessTier>[2];
    userId: string;
    client: ConnectorClient;
    redirectUri: string;
    scope?: string;
    resource?: string;
    codeChallenge?: string;
    consent?: boolean;
    exposureCeiling?: ApiKeyExposureCeiling;
    /** The spending scopes the user ticked; any other requested spending scope is left out of the grant. */
    spendingScopes?: string[];
    /** The grant's monthly credit cap; required when spendingScopes opts into a scope. */
    monthlySpendCap?: number;
  },
  logError: LogError
) {
  const { userId, client, redirectUri, resource, codeChallenge, consent } = params;
  const iss = oauthIssuer();

  if (resource !== mcpResourceUrl()) {
    logError('invalid_target', 400);
    return res
      .status(400)
      .json({ error: 'invalid_target', error_description: 'resource must name the MCP endpoint', iss });
  }
  if (!codeChallenge) {
    logError('invalid_request', 400);
    return res
      .status(400)
      .json({ error: 'invalid_request', error_description: 'code_challenge is required (PKCE) for this client', iss });
  }

  // The authorization-server metadata also serves OIDC relying parties and lists offline_access; a connector that
  // asks for it gets the refresh token it is always issued, rather than a refusal.
  const requestedScopes = params.scope?.split(' ').filter(s => s && s !== OFFLINE_ACCESS_SCOPE) ?? [];
  const requested = requestedScopes.length > 0 ? [...new Set(requestedScopes)] : [...MCP_CONNECTOR_DEFAULT_SCOPES];
  const disallowed = requested.filter(s => !isMcpConnectorRequestableScope(s));
  if (disallowed.length > 0) {
    logError('invalid_scope', 400);
    return res
      .status(400)
      .json({ error: 'invalid_scope', error_description: `Unsupported scope(s): ${disallowed.join(' ')}`, iss });
  }

  // The MCP route admits a grant only by a scope it names, so a grant holding none of them could never connect.
  if (!requested.some(s => (MCP_API_KEY_SCOPES as readonly string[]).includes(s))) {
    logError('invalid_scope', 400);
    return res.status(400).json({ error: 'invalid_scope', error_description: 'Request at least one MCP scope', iss });
  }

  // Refuse here what connectorGrantAuth would later refuse or narrow away, so the consent screen never offers it.
  // A failed tier read throws (5xx) and mints nothing.
  const accessTier = await resolveApiKeyAccessTier(
    params.user,
    { billingOwnerType: CreditHolderType.User, explicitScopeOnly: true },
    params.req
  );
  if (accessTier === 'none') {
    logError(SUBSCRIPTION_REQUIRED_ERROR, 403);
    return res.status(403).json({
      error: SUBSCRIPTION_REQUIRED_ERROR,
      error_description: API_KEY_ACCESS_DENIED_MESSAGE,
      upgrade_url: apiKeyUpgradeUrl(),
      iss,
    });
  }
  if (accessTier === 'nonSpending') {
    const { paidScopes } = narrowKeyToNonSpending(requested);
    if (paidScopes.length > 0) {
      logError(SUBSCRIPTION_REQUIRED_ERROR, 403);
      return res.status(403).json({
        error: SUBSCRIPTION_REQUIRED_ERROR,
        error_description: paidScopesRefusal(paidScopes).message,
        paid_scopes: paidScopes,
        upgrade_url: apiKeyUpgradeUrl(),
        iss,
      });
    }
  }

  // An unverified client is held to what a non-spending account gets, whatever the account's standing:
  // its paid scopes are dropped here (and shown as withheld), and connectorGrantAuth narrows per request from the
  // grant's clientUnverified flag.
  let scopes = requested;
  let withheldScopes: string[] = [];
  if (!client.verified) {
    const narrowed = narrowKeyToNonSpending(requested);
    scopes = narrowed.scopes;
    withheldScopes = narrowed.paidScopes;
    if (!scopes.some(s => (MCP_API_KEY_SCOPES as readonly string[]).includes(s))) {
      logError('access_denied', 403);
      return res.status(403).json({
        error: 'access_denied',
        error_description: MCP_DCR_UNVERIFIED_CLIENT_MESSAGE,
        paid_scopes: withheldScopes,
        iss,
      });
    }
  }

  // A non-spending account may publish privately only, as assertApiKeyMintAllowed holds for an MCP key.
  const ceilingOptions: readonly ApiKeyExposureCeiling[] =
    accessTier === 'nonSpending' || !client.verified ? ['private'] : API_KEY_EXPOSURE_CEILINGS;

  const grant = await oauthGrantRepository.findGrant(userId, client.clientId);
  // Spending scopes the grant does not hold yet, or holds without a cap: each needs its own opt-in and cap.
  const optInScopes = scopes.filter(
    s => isMcpConnectorSpendingScope(s) && !(grant?.scopes.includes(s) && grant.monthlySpendCap)
  );

  // Connectors always prompt: the user sees which client asks and what it gets, even with a saved grant.
  if (consent !== true) {
    return res.json({
      consent_required: true,
      client_name: client.name,
      client_host: connectorClientHost(client.clientId) ?? redirectUriHost(redirectUri),
      scopes,
      ...(withheldScopes.length > 0 ? { withheld_scopes: withheldScopes } : {}),
      granted_scopes: grant?.scopes ?? [],
      exposure_ceiling:
        grant?.exposureCeiling && ceilingOptions.includes(grant.exposureCeiling) ? grant.exposureCeiling : 'private',
      ceiling_options: ceilingOptions,
      client_verified: client.verified,
      spending_scopes: optInScopes,
      monthly_spend_cap: grant?.monthlySpendCap ?? null,
      iss,
    });
  }

  const optedIn = [...new Set(params.spendingScopes ?? [])];
  const notOffered = optedIn.filter(s => !optInScopes.includes(s));
  if (notOffered.length > 0) {
    logError('invalid_request', 400);
    return res.status(400).json({
      error: 'invalid_request',
      error_description: `spending_scopes names scope(s) this request does not offer: ${notOffered.join(' ')}`,
      iss,
    });
  }
  if (optedIn.length > 0 && params.monthlySpendCap === undefined) {
    logError('invalid_request', 400);
    return res.status(400).json({
      error: 'invalid_request',
      error_description: 'Set a monthly spend cap to allow credit spending',
      iss,
    });
  }
  const grantedScopes = scopes.filter(s => !optInScopes.includes(s) || optedIn.includes(s));
  if (grantedScopes.length === 0) {
    logError('invalid_request', 400);
    return res.status(400).json({ error: 'invalid_request', error_description: 'Allow at least one permission', iss });
  }

  const requestedCeiling = params.exposureCeiling ?? 'private';
  if (!ceilingOptions.includes(requestedCeiling)) {
    if (!client.verified) {
      logError('access_denied', 403);
      return res
        .status(403)
        .json({ error: 'access_denied', error_description: MCP_DCR_UNVERIFIED_CLIENT_MESSAGE, iss });
    }
    logError(SUBSCRIPTION_REQUIRED_ERROR, 403);
    return res.status(403).json({
      error: SUBSCRIPTION_REQUIRED_ERROR,
      error_description: PAID_EXPOSURE_CEILING_MESSAGE,
      upgrade_url: apiKeyUpgradeUrl(),
      iss,
    });
  }
  // The grant keeps scopes from earlier consents, so the ceiling acts whenever the widened grant can publish.
  await oauthGrantRepository.upsertGrant({
    userId,
    clientId: client.clientId,
    scopes: grantedScopes,
    source: MCP_CONNECTOR_GRANT_SOURCE,
    exposureCeiling: requestedCeiling,
    clientName: client.name,
    clientUnverified: !client.verified,
    ...(optedIn.length > 0 ? { monthlySpendCap: params.monthlySpendCap } : {}),
  });

  const code = await generateAuthCode({
    clientId: client.clientId,
    userId,
    redirectUri,
    scopes: grantedScopes,
    codeChallenge,
    resource,
  });
  return res.json({ code, iss });
}
