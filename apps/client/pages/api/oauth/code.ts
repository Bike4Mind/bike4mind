/**
 * POST /api/oauth/code
 *
 * Generates an authorization code for a verified B4M session.
 * Called by the /oauth/authorize React page after the user is confirmed logged in.
 * Requires a valid B4M Bearer JWT (the same token used for all B4M API calls). jwtOnly: the code
 * redeems for tokens that act as the user (a full session for first-party clients), so an API key
 * must never mint one (see sessionGrantRoutesRejectApiKeys.test.ts).
 */

import { z } from 'zod';
import { baseApi } from '@server/middlewares/baseApi';
import { API_KEY_EXPOSURE_CEILINGS, MonthlySpendCapInputSchema, OAUTH_ROLES_SCOPE } from '@bike4mind/common';
import { oauthGrantRepository } from '@bike4mind/database/models/auth/OAuthGrantModel';
import { generateAuthCode, validateClient } from '@server/auth/oauthServer';
import { PKCE_S256_CHALLENGE_RE } from '@server/auth/pkce';
import { decideConsent } from '@server/auth/oauthConsent';
import { logOAuthError } from '@server/auth/oauthErrorLog';
import { creditOAuthSignup } from '@server/analytics/oauthSignupCredit';
import { isClientMetadataDocumentUrl } from '@server/auth/mcpConnector/clientMetadataDocument';
import { authorizeConnector, resolveDocumentClient } from '@server/auth/mcpConnector/authorize';
import { oauthIssuer } from '@server/auth/mcpConnector/resource';

const RequestSchema = z.object({
  client_id: z.string(),
  redirect_uri: z.string().url(),
  // Defaults to the identity scopes for a relying party; a connector's default is its own (mcpConnector/authorize.ts).
  scope: z.string().optional(),
  state: z.string().optional(),
  // PKCE is optional - confidential clients (e.g. Cognito) omit these. When present, the S256
  // challenge must be a 43-char base64url SHA-256 digest (RFC 7636), validated at the boundary.
  code_challenge: z
    .string()
    .regex(PKCE_S256_CHALLENGE_RE, 'code_challenge must be a 43-character base64url S256 digest (RFC 7636)')
    .optional(),
  code_challenge_method: z.literal('S256').optional(),
  nonce: z.string().optional(),
  // The user clicked Allow on the consent screen for this request (relying-party clients only).
  consent: z.boolean().optional(),
  // OIDC prompt: 'consent' forces the screen even when a grant already covers the scopes.
  prompt: z.string().optional(),
  // RFC 8707: only an MCP connector may name a resource, and it must be the MCP endpoint.
  resource: z.string().optional(),
  // The highest publish visibility the user allowed on the consent screen (MCP connectors only, with consent).
  exposure_ceiling: z.enum(API_KEY_EXPOSURE_CEILINGS).optional(),
  // The credit-spending scopes the user ticked on the consent screen (MCP connectors only, with consent).
  spending_scopes: z.array(z.string()).optional(),
  // The monthly credit cap the user set beside them; required when spending_scopes opts into a new scope.
  monthly_spend_cap: MonthlySpendCapInputSchema.shape.monthlySpendCap.unwrap().optional(),
});

const DEFAULT_SCOPE = 'openid email profile';

const handler = baseApi({ auth: 'jwtOnly' }).post(async (req, res) => {
  const user = (req as any).user;
  const logError = (error: string, status: number) =>
    logOAuthError(req.logger, { route: 'oauth/code', clientId: req.body?.client_id, error, status });

  if (!user) {
    logError('Unauthorized', 401);
    return res.status(401).json({ error: 'Unauthorized', message: 'Authentication required' });
  }

  const parsed = RequestSchema.safeParse(req.body);
  if (!parsed.success) {
    logError('invalid_request', 400);
    return res.status(400).json({ error: 'invalid_request', error_description: parsed.error.message });
  }

  const {
    client_id,
    redirect_uri,
    code_challenge,
    code_challenge_method,
    nonce,
    consent,
    prompt,
    resource,
    exposure_ceiling,
    spending_scopes,
    monthly_spend_cap,
  } = parsed.data;
  // RFC 9207: every authorization response names its issuer, so a client talking to several servers can tell them apart.
  const iss = oauthIssuer();
  // `prompt` is a space-delimited set (OIDC Core 3.1.2.1), so e.g. `prompt=login consent` must still force consent -
  // a bare `=== 'consent'` would skip it.
  const forceConsent = (prompt?.split(/\s+/).filter(Boolean) ?? []).includes('consent');

  // Discovery advertises only S256, so a code_challenge without an explicit code_challenge_method=S256
  // is rejected rather than silently treated as S256 (RFC 7636 4.3): the client and server must agree
  // on the method, not have the server assume one.
  if (code_challenge && code_challenge_method !== 'S256') {
    logError('invalid_request', 400);
    return res.status(400).json({
      error: 'invalid_request',
      error_description: 'code_challenge_method=S256 is required when code_challenge is present',
    });
  }

  const connectorParams = {
    user,
    req,
    userId: user.id,
    redirectUri: redirect_uri,
    scope: parsed.data.scope,
    resource,
    codeChallenge: code_challenge,
    consent,
    exposureCeiling: exposure_ceiling,
    spendingScopes: spending_scopes,
    monthlySpendCap: monthly_spend_cap,
  };

  // An MCP connector identified by a Client ID Metadata Document: the URL is fetched (only for a signed-in user) and
  // the redirect_uri checked against it.
  if (isClientMetadataDocumentUrl(client_id)) {
    const resolved = await resolveDocumentClient(client_id, redirect_uri);
    if ('error' in resolved) {
      logError('unauthorized_client', 400);
      return res.status(400).json({ error: 'unauthorized_client', error_description: resolved.error });
    }
    return authorizeConnector(res, { ...connectorParams, client: resolved.client }, logError);
  }

  const client = await validateClient(client_id, redirect_uri);
  if (!client) {
    logError('unauthorized_client', 400);
    return res
      .status(400)
      .json({ error: 'unauthorized_client', error_description: 'Unknown client or redirect_uri mismatch' });
  }
  if (client.clientType === 'mcp-connector') {
    const connector = {
      clientId: client.clientId,
      name: client.name,
      redirectUris: client.redirectUris,
      verified: client.registrationVerified !== false,
    };
    return authorizeConnector(res, { ...connectorParams, client: connector }, logError);
  }
  // Only a connector may ask for the MCP resource (or any resource); first-party and relying-party tokens never reach it.
  if (resource !== undefined) {
    logError('invalid_target', 400);
    return res
      .status(400)
      .json({ error: 'invalid_target', error_description: 'This client may not request a resource', iss });
  }
  if (exposure_ceiling !== undefined || spending_scopes !== undefined || monthly_spend_cap !== undefined) {
    logError('invalid_request', 400);
    return res.status(400).json({
      error: 'invalid_request',
      error_description: 'This client may not set an exposure ceiling or a spend opt-in',
      iss,
    });
  }
  const scope = parsed.data.scope ?? DEFAULT_SCOPE;

  // Reject a challenge-less authorization for a public client (RFC 7636 4.4.1)
  // so the token endpoint never has to redeem a downgraded, PKCE-less code.
  const isConfidential = client.tokenEndpointAuthMethod === 'client_secret_post';
  if (!isConfidential && !code_challenge) {
    logError('invalid_request', 400);
    return res
      .status(400)
      .json({ error: 'invalid_request', error_description: 'code_challenge is required (PKCE) for this client' });
  }

  // Reject any scope the client is not registered for (RFC 6749 4.1.2.1) rather than silently
  // dropping it, so a client that asks for more than it may have gets a clear error instead of a
  // narrower grant it never notices.
  const requestedScopes = scope.split(' ').filter(Boolean);
  // offline_access is admitted for every relying party without a client-registration backfill: the
  // user's consent prompt is the control, and it only yields a refresh token at /api/oauth/token.
  // `roles` is admitted only for a relying party that defines roles.
  const disallowedScopes = requestedScopes.filter(
    s =>
      !client.allowedScopes.includes(s) &&
      !(s === 'offline_access' && client.clientType === 'relying-party') &&
      !(s === OAUTH_ROLES_SCOPE && client.clientType === 'relying-party' && (client.roles?.length ?? 0) > 0)
  );
  if (disallowedScopes.length > 0) {
    logError('invalid_scope', 400);
    return res
      .status(400)
      .json({ error: 'invalid_scope', error_description: `Unsupported scope(s): ${disallowedScopes.join(' ')}` });
  }

  // Consent gate (relying-party clients only; first-party clients keep the silent auto-redirect).
  // No code is minted until a grant covering the requested scopes exists. A remembered grant skips
  // the prompt; new or escalated scopes re-prompt (OIDC Core 3.1.2.4).
  if (client.clientType === 'relying-party') {
    const grant = await oauthGrantRepository.findGrant(user.id, client_id);
    const decision = decideConsent({
      isRelyingParty: true,
      requestedScopes,
      grantedScopes: grant?.scopes ?? null,
      consentGiven: consent === true,
      forceConsent,
    });

    if (decision === 'consent_required') {
      // Interactive signal to the authorize page: render the Allow/Deny screen. No code minted.
      return res.json({ consent_required: true, client_name: client.name, scopes: requestedScopes, iss });
    }

    if (consent === true) {
      // Persist the decision. upsertGrant widens atomically ($addToSet), so a re-consent for a subset
      // never drops previously approved scopes and two concurrent tabs can't lose-update each other -
      // hence we hand it the requested scopes, not a caller-computed union.
      await oauthGrantRepository.upsertGrant({
        userId: user.id,
        clientId: client_id,
        scopes: requestedScopes,
        source: 'authorize',
      });
    }
  }

  const code = await generateAuthCode({
    clientId: client_id,
    userId: user.id,
    redirectUri: redirect_uri,
    scopes: requestedScopes,
    codeChallenge: code_challenge,
    nonce,
  });

  // An account created to sign in to this client is credited to the client's product. Never throws.
  await creditOAuthSignup({ req, userId: user.id, client });

  return res.json({ code, iss });
});

export const config = { api: { externalResolver: true } };
export default handler;
