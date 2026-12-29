import { TooManyRequestsError, type ICcAgentRefusableAction } from '@bike4mind/common';
import { Connection } from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import {
  checkApiKeyRateLimitOrThrow,
  checkRateLimit,
  verifyBridgeApiKey,
  verifyJwtToken,
} from '@bike4mind/server-utils/cli/auth';
import { isAuthInfraFailure } from '@bike4mind/server-utils/auth/apiKeyAuthFailure';
import { sendToConnection } from '@bike4mind/server-utils/websocket/utils';
import { rateLimitRefusalFields } from './rateLimitRefusal';

export interface ResolvedBridgeAuth {
  userId: string;
  /** The API key the bridge authenticated with, or null for JWT fallback.
   *  Handlers that need to enforce revocation of the specific key (vs just
   *  the user) can resolve the paired device via this id. */
  apiKeyId: string | null;
}

/** `statusCode` is what the handler answers with when `ok` is false. */
export type BridgeAuthResult = ({ ok: true } & ResolvedBridgeAuth) | { ok: false; statusCode: 401 | 429 };

const AUTH_FAILED: BridgeAuthResult = { ok: false, statusCode: 401 };

/**
 * Resolve and authorize a cc-agent WS message.
 *
 * Returns a 401 refusal when auth fails or the body-token identity doesn't
 * match the identity that authenticated at `$connect` time, and a 429 refusal
 * when the identity is over its rate limit. The caller is expected to stop
 * processing and return that status. The socket never delivers a handler's
 * status or body, so a 429 also pushes a `cc_agent_error` frame saying why.
 * Throws a 5xx HTTPError when
 * the API-key check itself failed (database unreachable), so the handler
 * answers with that status instead of reporting a bad credential.
 *
 * Three layered checks:
 *   1. `accessToken` in the body is a valid bridge-scoped API key or JWT.
 *   2. Rate-limits for that identity pass.
 *   3. The userId resolved from the token matches the userId the
 *      `Connection` row was bound to. This blocks cross-user spoofing:
 *      even if an attacker holds a valid API key for user B, they cannot
 *      use user A's open WS connection to impersonate B.
 */
export async function resolveBridgeWsAuth(params: {
  accessToken: string;
  connectionId: string;
  /** Where a frame for this socket is posted. */
  managementEndpoint: string;
  /** The message's action: names it in the rate-limit log, and in the refusal so the bridge knows what was dropped. */
  action: ICcAgentRefusableAction;
  /** The session the message is about, so the bridge can tell which one was refused. */
  instanceId: string;
  logger: Logger;
  handlerName: string;
  /** Whether this message is a use of the bridge key (stamps its `lastUsedAt`). Registering an agent
   *  is; the event and disconnect stream that follows is the daemon reporting, so it is not. */
  recordKeyUse: boolean;
}): Promise<BridgeAuthResult> {
  const { accessToken, connectionId, managementEndpoint, action, instanceId, logger, handlerName, recordKeyUse } =
    params;

  const refuseRateLimited = async (error: TooManyRequestsError): Promise<BridgeAuthResult> => {
    logger.warn(`[${handlerName}] rate limited`, { error: error.message });
    try {
      await sendToConnection(connectionId, managementEndpoint, {
        action: 'cc_agent_error' as const,
        instanceId,
        refusedAction: action,
        message: error.message,
        ...rateLimitRefusalFields(error),
      });
    } catch (sendError) {
      logger.warn(`[${handlerName}] could not deliver the rate-limit refusal`, {
        error: sendError instanceof Error ? sendError.message : String(sendError),
      });
    }
    return { ok: false, statusCode: 429 };
  };

  let userId: string | null = null;
  let apiKeyId: string | null = null;

  try {
    const apiKeyInfo = await verifyBridgeApiKey(
      { authorization: `Bearer ${accessToken}` },
      { recordUse: recordKeyUse }
    );
    await checkApiKeyRateLimitOrThrow(apiKeyInfo, {
      userId: apiKeyInfo.userId,
      endpoint: `ws/${action}`,
      method: 'WS',
    });
    userId = apiKeyInfo.userId;
    apiKeyId = apiKeyInfo.keyId;
  } catch (apiKeyErr) {
    // The key check itself failed (database unreachable): throw it so the handler answers 5xx,
    // rather than a 401, which callers report as a bad credential.
    if (isAuthInfraFailure(apiKeyErr)) throw apiKeyErr;
    // The key is valid but over its limit: a JWT verdict would hide that behind a 401.
    if (apiKeyErr instanceof TooManyRequestsError) return refuseRateLimited(apiKeyErr);
    try {
      const user = await verifyJwtToken(accessToken, { requireApiAccess: true });
      await checkRateLimit(user.id, undefined, { bucket: 'ws' });
      userId = user.id;
      // A bridge action authenticated by a JWT is unusual in steady state -
      // the daemon authenticates with an API key. Log so an unexpected fall-
      // through is visible in routine audits.
      logger.warn(`[${handlerName}] bridge action authenticated via JWT fallback`, { userId });
    } catch (jwtErr) {
      if (isAuthInfraFailure(jwtErr)) throw jwtErr;
      if (jwtErr instanceof TooManyRequestsError) return refuseRateLimited(jwtErr);
      logger.warn(`[${handlerName}] auth failed`, {
        apiKeyError: apiKeyErr instanceof Error ? apiKeyErr.message : String(apiKeyErr),
        jwtError: jwtErr instanceof Error ? jwtErr.message : String(jwtErr),
      });
      return AUTH_FAILED;
    }
  }

  // Connection-binding check: the `$connect` handler already authenticated
  // this socket and wrote the userId into the `Connection` row. Require the
  // message-body token's userId to match, so a user who happens to hold two
  // API keys can't use key A's open connection to send events attributed
  // to key B's user. Normalize both sides through String() since the stored
  // userId may be either a raw ObjectId or its string form depending on
  // whether the lookup went through .lean().
  const connection = await Connection.findOne({ connectionId }).lean();
  const connUserId = connection?.userId != null ? String(connection.userId) : null;
  const bodyUserId = userId != null ? String(userId) : null;
  if (!connUserId || !bodyUserId || connUserId !== bodyUserId) {
    logger.warn(
      `[${handlerName}] connection/body userId mismatch (conn=${connUserId ?? 'none'}, body=${bodyUserId ?? 'none'})`
    );
    return AUTH_FAILED;
  }

  return { ok: true, userId: bodyUserId, apiKeyId };
}
