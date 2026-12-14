/**
 * The MCP connector branch of POST /api/oauth/code (pages/api/oauth/code.ts), called by the /oauth/authorize page for
 * a signed-in user. A connector is shown the consent screen on every authorization, even when a saved grant covers its
 * scopes, must use PKCE, and must name the MCP endpoint as its RFC 8707 resource; the code is bound to that resource.
 * The consent stores the exposure ceiling the user picked, which connectorGrantAuth enforces on every request.
 */
import type { Response } from 'express';
import {
  API_KEY_EXPOSURE_CEILINGS,
  ApiKeyScope,
  CreditHolderType,
  type ApiKeyExposureCeiling,
  MCP_API_KEY_SCOPES,
  MCP_OPT_IN_API_KEY_SCOPES,
  isMcpConnectorRequestableScope,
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
import { mcpResourceUrl, oauthIssuer } from './resource';

type LogError = (error: string, status: number) => void;

/** A connector as the authorize step sees it, from a metadata document or a registration row. */
export type ConnectorClient = { clientId: string; name: string; redirectUris: readonly string[] };

/** The grant `source` a connector consent is recorded under. */
const OFFLINE_ACCESS_SCOPE = 'offline_access';

export const MCP_CONNECTOR_GRANT_SOURCE = 'mcp-connector';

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
    return { client: { clientId, name: metadata.clientName, redirectUris: metadata.redirectUris } };
  } catch (error) {
    if (error instanceof ClientMetadataError) return { error: error.message };
    throw error;
  }
}

/**
 * The host a metadata-document client_id lives on, which the consent screen shows ahead of the self-declared name.
 * Null for a registered client whose id is not a URL.
 */
export const connectorClientHost = (clientId: string): string | null => {
  try {
    return new URL(clientId).host || null;
  } catch {
    return null;
  }
};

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
  const scopes = requestedScopes.length > 0 ? [...new Set(requestedScopes)] : [...MCP_CONNECTOR_DEFAULT_SCOPES];
  const disallowed = scopes.filter(s => !isMcpConnectorRequestableScope(s));
  if (disallowed.length > 0) {
    logError('invalid_scope', 400);
    return res
      .status(400)
      .json({ error: 'invalid_scope', error_description: `Unsupported scope(s): ${disallowed.join(' ')}`, iss });
  }

  // The MCP route admits a grant only by a scope it names, so a grant holding none of them could never connect.
  if (!scopes.some(s => (MCP_API_KEY_SCOPES as readonly string[]).includes(s))) {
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
    const { paidScopes } = narrowKeyToNonSpending(scopes);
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

  // A non-spending account may publish privately only, as assertApiKeyMintAllowed holds for an MCP key.
  const ceilingOptions: readonly ApiKeyExposureCeiling[] =
    accessTier === 'nonSpending' ? ['private'] : API_KEY_EXPOSURE_CEILINGS;

  // Connectors always prompt: the user sees which client asks and what it gets, even with a saved grant.
  if (consent !== true) {
    const grant = await oauthGrantRepository.findGrant(userId, client.clientId);
    return res.json({
      consent_required: true,
      client_name: client.name,
      client_host: connectorClientHost(client.clientId),
      scopes,
      granted_scopes: grant?.scopes ?? [],
      exposure_ceiling: grant?.exposureCeiling ?? 'private',
      ceiling_options: ceilingOptions,
      iss,
    });
  }

  const requestedCeiling = params.exposureCeiling ?? 'private';
  if (!ceilingOptions.includes(requestedCeiling)) {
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
    scopes,
    source: MCP_CONNECTOR_GRANT_SOURCE,
    exposureCeiling: requestedCeiling,
    clientName: client.name,
  });

  const code = await generateAuthCode({
    clientId: client.clientId,
    userId,
    redirectUri,
    scopes,
    codeChallenge,
    resource,
  });
  return res.json({ code, iss });
}
