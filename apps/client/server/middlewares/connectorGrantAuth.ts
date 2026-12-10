import type { NextFunction, Request, Response } from 'express';
import { CreditHolderType, MCP_CONNECTOR_RATE_LIMIT, type ApiKeyScopeValue } from '@bike4mind/common';
import { ForbiddenError, UnauthorizedError } from '@bike4mind/server-utils/utils/errors';
import { decideScopeGate } from '@bike4mind/server-utils/middlewares/apiKeyScopeGate';
import { assertAccountStateUsable } from '@bike4mind/server-utils/auth/assertAccountStateUsable';
import { API_KEY_ACCESS_DENIED_MESSAGE, isApiKeyAccessAllowed } from '@bike4mind/server-utils/utils/apiKeyAccessGate';
import { withholdAdminRole } from '@bike4mind/server-utils/auth/apiKeyAdminScope';
import { resolveUntrustedKeyLimits } from '@bike4mind/server-utils/utils/apiKeyTrust';
import ability from '@bike4mind/server-utils/auth/ability';
import { isConnectorAccessToken, resolveConnectorAccessToken } from '@server/auth/mcpConnector/accessToken';
import { isInProcessDispatch } from '@server/mcp/hosted/dispatchMarker';
import { CONNECTOR_TOKEN_FAILURE_PREFIX } from '@server/mcp/hosted/credential';

const BEARER = /^Bearer\s+(\S+)$/i;

const presentedConnectorToken = (req: Request): string | null => {
  const match = BEARER.exec(req.headers.authorization?.trim() ?? '');
  return match && isConnectorAccessToken(match[1]) ? match[1] : null;
};

export type ConnectorGrantAuthOptions = {
  requiredScopes?: ApiKeyScopeValue[];
  alsoRequiredScopes?: ApiKeyScopeValue[];
  /** True only on the hosted MCP route. Elsewhere a connector token is accepted only from the MCP dispatcher. */
  acceptConnectorTokens?: boolean;
};

/**
 * Authenticates an MCP connector access token (`b4mc_...`) as its grant's user, ahead of apiKeyAuth, and is a no-op
 * for any other credential. The token is accepted only on the MCP route and on the requests its in-process dispatcher
 * makes (marked by object identity, not a header), and is refused with a 401 anywhere else.
 *
 * The grant then acts as an MCP key does: `req.apiKeyInfo` is `explicitScopeOnly`, so a route admits it only by
 * naming a scope it holds; it is personal, capped at a private exposure ceiling and limited per grant at the MCP key
 * default. `keyId` is the grant's id, which keys the rate-limit and in-flight counters; it names no UserApiKey, so
 * key-only flows (spend caps, callback signing, publish confirmation) do not apply to it.
 */
export const connectorGrantAuth =
  ({ requiredScopes, alsoRequiredScopes, acceptConnectorTokens = false }: ConnectorGrantAuthOptions = {}) =>
  async (req: Request, _res: Response, next: NextFunction) => {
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
    const scopes = grant.scopes as ApiKeyScopeValue[];

    const gate = decideScopeGate(requiredScopes, scopes, new Set(), alsoRequiredScopes, { explicitScopeOnly: true });
    if (gate.outcome !== 'allow') {
      req.logger?.warn('Connector grant scope check failed', {
        clientId: grant.clientId,
        userId: grant.user.id,
        heldScopes: scopes,
        requiredScopes,
        alsoRequiredScopes,
      });
      throw new ForbiddenError('Insufficient permissions for this connector', {
        ...(requiredScopes?.length ? { required_scopes: requiredScopes } : {}),
        ...(alsoRequiredScopes?.length ? { also_required_scopes: alsoRequiredScopes } : {}),
      });
    }

    const { user } = grant;
    assertAccountStateUsable(user);
    if (!(await isApiKeyAccessAllowed(user, { billingOwnerType: CreditHolderType.User }, req))) {
      throw new ForbiddenError(API_KEY_ACCESS_DENIED_MESSAGE);
    }

    req.user = Object.assign(user, { clientId: null });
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
      exposureCeiling: 'private',
    };
    req.ability = ability(user);
    next();
  };
