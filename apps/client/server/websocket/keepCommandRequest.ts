import { ForbiddenError } from '@bike4mind/server-utils/utils/errors';
import { isAuthInfraFailure } from '@bike4mind/server-utils/auth/apiKeyAuthFailure';
import { KeepCommandRequestAction, TooManyRequestsError } from '@bike4mind/common';
import { verifyJwtToken, checkRateLimit } from '@bike4mind/server-utils/cli/auth';
import { withWebSocketContext, sendToClient, sendToConnection } from '@bike4mind/server-utils/websocket/utils';
import { APIGatewayProxyWebsocketEventV2 } from 'aws-lambda';
import { recordUserActivity } from '@server/users/recordUserActivity';
import { rateLimitRefusalFields, type RateLimitRefusalFields } from './rateLimitRefusal';

/**
 * WebSocket handler: Web HUD -> Keep (CLI) command relay
 *
 * Receives a keep_command_request from the web HUD, authenticates the sender,
 * then broadcasts a keep_command to all of the user's connections. The CLI
 * picks it up; web connections ignore the unknown action.
 *
 * The originConnectionId is set to the sender's connectionId so the CLI's
 * response can be routed directly back to the requesting web connection.
 */
export const func = withWebSocketContext<APIGatewayProxyWebsocketEventV2>(async (event, _context, logger) => {
  const { connectionId, domainName, stage } = event.requestContext;
  const endpoint = `https://${domainName}/${stage}`;

  let body: ReturnType<typeof KeepCommandRequestAction.parse>;
  try {
    body = KeepCommandRequestAction.parse(JSON.parse(event.body ?? ''));
  } catch (parseError) {
    logger.error('[KEEP_CMD_REQ] Failed to parse request body:', parseError);
    let requestId: string | undefined;
    try {
      requestId = JSON.parse(event.body ?? '').requestId;
    } catch {
      /* body isn't valid JSON */
    }
    if (requestId) {
      await sendToConnection(connectionId, endpoint, {
        action: 'keep_command_result' as const,
        requestId,
        success: false,
        error: `Invalid request: ${parseError instanceof Error ? parseError.message : 'malformed body'}`,
      });
    }
    return { statusCode: 200 };
  }

  const { accessToken, requestId, commandType, params } = body;

  const sendFailure = async (message: string, fields?: RateLimitRefusalFields) => {
    await sendToConnection(connectionId, endpoint, {
      action: 'keep_command_result',
      requestId,
      success: false,
      error: message,
      ...fields,
    });
    return { statusCode: 200 };
  };

  // Session JWT only: a Keep command runs on the user's own machine, so an API key,
  // whatever its scopes, must not be able to send one. Same rule as /api/keep/command.
  let userId: string;
  try {
    userId = (await verifyJwtToken(accessToken)).id;
  } catch (error) {
    return sendFailure(
      error instanceof ForbiddenError || isAuthInfraFailure(error)
        ? error.message
        : 'Authentication failed. Sign in again and retry.'
    );
  }

  try {
    await checkRateLimit(userId, undefined, { bucket: 'ws' });
  } catch (error) {
    if (error instanceof TooManyRequestsError) {
      return sendFailure(error.message, rateLimitRefusalFields(error));
    }
    logger.error('[KEEP_CMD_REQ] Failed to check rate limit:', error);
    return sendFailure('Keep command temporarily unavailable. Try again shortly.');
  }

  logger.info(`[KEEP_CMD_REQ] User ${userId} requesting ${commandType} via Keep relay`);
  recordUserActivity(userId, logger);

  // Relay to all user connections - CLI will handle keep_command, web ignores it
  await sendToClient(userId, endpoint, {
    action: 'keep_command' as const,
    commandType,
    params,
    requestId,
    originConnectionId: connectionId,
  });

  return { statusCode: 200 };
});
