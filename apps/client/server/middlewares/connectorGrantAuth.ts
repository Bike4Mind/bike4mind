import type { NextFunction, Request, Response } from 'express';
import {
  CreditHolderType,
  MCP_CONNECTOR_RATE_LIMIT,
  MCP_DCR_UNVERIFIED_CLIENT_MESSAGE,
  resolveApiCompletionSource,
  type ApiKeyScopeValue,
} from '@bike4mind/common';
import { ApiKeyUsageManager } from '@bike4mind/server-utils/managers/apiKeyUsageManager';
import { getClientIp } from '@bike4mind/server-utils/utils/ip';
import { flattenHeaders } from '@bike4mind/server-utils/utils/flattenHeaders';
import { resolveRequestMcpClient } from '@bike4mind/server-utils/utils/resolveRequestUsageSource';
import { resolveRouteTemplate } from '@bike4mind/server-utils/utils/resolveRouteTemplate';
import { ForbiddenError, UnauthorizedError } from '@bike4mind/server-utils/utils/errors';
import { decideScopeGate } from '@bike4mind/server-utils/middlewares/apiKeyScopeGate';
import { assertAccountStateUsable } from '@bike4mind/server-utils/auth/assertAccountStateUsable';
import { API_KEY_ACCESS_DENIED_MESSAGE, resolveApiKeyAccessTier } from '@bike4mind/server-utils/utils/apiKeyAccessGate';
import {
  billedRouteRefusal,
  narrowKeyToNonSpending,
  paidScopesRefusal,
} from '@bike4mind/server-utils/utils/apiKeyNonSpendingScopes';
import { withholdAdminRole } from '@bike4mind/server-utils/auth/apiKeyAdminScope';
import { resolveUntrustedKeyLimits } from '@bike4mind/server-utils/utils/apiKeyTrust';
import ability from '@bike4mind/server-utils/auth/ability';
import { oauthGrantRepository } from '@bike4mind/database/models/auth/OAuthGrantModel';
import { isConnectorAccessToken, resolveConnectorAccessToken } from '@server/auth/mcpConnector/accessToken';
import { isInProcessDispatch } from '@server/mcp/hosted/dispatchMarker';
import { CONNECTOR_TOKEN_FAILURE_PREFIX } from '@server/mcp/hosted/credential';

const BEARER = /^Bearer\s+(\S+)$/i;

const presentedConnectorToken = (req: Request): string | null => {
  const match = BEARER.exec(req.headers.authorization?.trim() ?? '');
  return match && isConnectorAccessToken(match[1]) ? match[1] : null;
};

/**
 * The usage row apiKeyAuth writes for a key, written for a connector's MCP request so report:mcp-usage counts it.
 * Attribution only: nothing bills or limits from it. `keyId` is the grant id; the MCP fields are read at finish.
 */
function logConnectorUsage(req: Request, res: Response, grantId: string, userId: string) {
  const startTime = Date.now();
  res.once('finish', () => {
    ApiKeyUsageManager.logUsage({
      keyId: grantId,
      userId,
      ipAddress: getClientIp(req),
      endpoint: resolveRouteTemplate(req),
      method: req.method ?? 'POST',
      responseTime: Date.now() - startTime,
      statusCode: res.statusCode || 200,
      source: resolveApiCompletionSource(flattenHeaders(req.headers)),
      mcpClient: resolveRequestMcpClient(req),
      ownerType: CreditHolderType.User,
      mcpTool: req.mcpTool,
      mcpOutcome: req.mcpOutcome,
      mcpErrorCause: req.mcpErrorCause,
      mcpPage: req.mcpPage,
      logger: req.logger,
    }).catch(err => req.logger?.warn('Failed to log connector MCP usage', err));
  });
}

export type ConnectorGrantAuthOptions = {
  requiredScopes?: ApiKeyScopeValue[];
  alsoRequiredScopes?: ApiKeyScopeValue[];
  /** True only on the hosted MCP route. Elsewhere a connector token is accepted only from the MCP dispatcher. */
  acceptConnectorTokens?: boolean;
  /** The route bills credits (baseApi's `spendsCredits`), so a grant narrowed to non-spending scopes is refused on it. */
  spendsCredits?: boolean;
};

/**
 * Authenticates an MCP connector access token (`b4mc_...`) as its grant's user, ahead of apiKeyAuth, and is a no-op
 * for any other credential. The token is accepted only on the MCP route and on the requests its in-process dispatcher
 * makes (marked by object identity, not a header), and is refused with a 401 anywhere else.
 *
 * The grant then acts as an MCP key does: `req.apiKeyInfo` is `explicitScopeOnly`, so a route admits it only by
 * naming a scope it holds; it is personal, capped at the exposure ceiling the user picked at consent (private for an
 * account without paid standing) and limited per grant at the MCP key default. `keyId` is the grant's id, which keys
 * the rate-limit and in-flight counters; it names no UserApiKey, so key-only flows (callback signing, publish
 * confirmation) do not apply to it. Its monthly spend cap is metered by the same per-key seam, by grant id.
 */
export const connectorGrantAuth =
  ({
    requiredScopes,
    alsoRequiredScopes,
    acceptConnectorTokens = false,
    spendsCredits = false,
  }: ConnectorGrantAuthOptions = {}) =>
  async (req: Request, res: Response, next: NextFunction) => {
    if (req.user) return next();
    const token = presentedConnectorToken(req);
    if (!token) return next();

    if (!acceptConnectorTokens && !isInProcessDispatch(req)) {
      throw new UnauthorizedError('This access token is accepted only by the MCP endpoint');
    }

    const resolution = await resolveConnectorAccessToken(token);
    if (!resolution.ok) {
      req.apiKeyFailureReason = `${CONNECTOR_TOKEN_FAILURE_PREFIX}${resolution.reason}`;
      throw new UnauthorizedError('Invalid access token');
    }
    const { grant } = resolution;
    const { user } = grant;
    assertAccountStateUsable(user);

    // Must run before withholdAdminRole: admins bypass the paid-only switch.
    const accessTier = await resolveApiKeyAccessTier(
      user,
      { billingOwnerType: CreditHolderType.User, explicitScopeOnly: true },
      req
    );
    if (accessTier === 'none') throw new ForbiddenError(API_KEY_ACCESS_DENIED_MESSAGE);

    // Without paid standing a grant keeps only its non-spending scopes, so a grant made before a downgrade stops
    // spending on its next request. A grant to an unverified client is held there whatever the account's standing.
    const nonSpending = accessTier === 'nonSpending' || grant.clientUnverified;
    // A paid account is refused only because of the client, so say that rather than asking it to subscribe.
    const unverifiedOnly = accessTier !== 'nonSpending' && grant.clientUnverified;
    let scopes = grant.scopes as ApiKeyScopeValue[];
    let paidScopes: ApiKeyScopeValue[] = [];
    let exposureCeiling = grant.exposureCeiling;
    if (nonSpending) {
      const narrowed = narrowKeyToNonSpending(scopes);
      scopes = narrowed.scopes;
      paidScopes = narrowed.paidScopes;
      exposureCeiling = narrowed.exposureCeiling;
    }

    const gate = decideScopeGate(requiredScopes, scopes, new Set(), alsoRequiredScopes, { explicitScopeOnly: true });
    if (gate.outcome !== 'allow') {
      req.logger?.warn('Connector grant scope check failed', {
        clientId: grant.clientId,
        userId: user.id,
        heldScopes: scopes,
        requiredScopes,
        alsoRequiredScopes,
      });
      const routeScopes = [...(requiredScopes ?? []), ...(alsoRequiredScopes ?? [])];
      const refusedScopes = paidScopes.filter(scope => routeScopes.includes(scope));
      if (refusedScopes.length > 0) {
        throw unverifiedOnly ? new ForbiddenError(MCP_DCR_UNVERIFIED_CLIENT_MESSAGE) : paidScopesRefusal(refusedScopes);
      }
      throw new ForbiddenError('Insufficient permissions for this connector', {
        ...(requiredScopes?.length ? { required_scopes: requiredScopes } : {}),
        ...(alsoRequiredScopes?.length ? { also_required_scopes: alsoRequiredScopes } : {}),
      });
    }

    if (nonSpending && spendsCredits) {
      req.logger?.warn('Connector grant rejected: billed route requires paid standing and a verified client', {
        clientId: grant.clientId,
        userId: user.id,
        clientUnverified: grant.clientUnverified,
      });
      throw unverifiedOnly ? new ForbiddenError(MCP_DCR_UNVERIFIED_CLIENT_MESSAGE) : billedRouteRefusal();
    }

    req.user = Object.assign(user, { clientId: null });
    // unpaidDailyLimit is left out: its refusal speaks of "your key", and a connector's user holds none.
    const { rateLimit, ownerUntrusted } = await resolveUntrustedKeyLimits(
      user,
      { rateLimit: { ...MCP_CONNECTOR_RATE_LIMIT }, billingOwnerType: CreditHolderType.User },
      req
    );
    // A connector can never hold the admin scope (MCP_CONNECTOR_FORBIDDEN_SCOPES), so an admin's grant acts as a user.
    withholdAdminRole(user);

    req.apiKeyInfo = {
      keyId: grant.grantId,
      userId: user.id,
      scopes,
      rateLimit,
      ownerUntrusted,
      billingOwnerType: CreditHolderType.User,
      createdAt: grant.grantCreatedAt,
      explicitScopeOnly: true,
      exposureCeiling,
      credentialKind: 'connector',
      // Read by the MCP route to skip step-ups to scopes this grant can never be given.
      ...(nonSpending ? { nonSpending: true as const } : {}),
    };
    req.ability = ability(user);
    // Once per MCP request, not per route it dispatches. Best effort: a failed write never fails the request.
    if (acceptConnectorTokens) {
      oauthGrantRepository
        .touchLastUsed(grant.grantId)
        .catch(error => req.logger?.warn('Failed to record connector grant use', { error, clientId: grant.clientId }));
      logConnectorUsage(req, res, grant.grantId, user.id);
    }
    next();
  };
