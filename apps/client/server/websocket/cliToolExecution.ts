import { ForbiddenError } from '@bike4mind/server-utils/utils/errors';
import { CliToolRequestAction, TooManyRequestsError } from '@bike4mind/common';
import {
  verifyJwtToken,
  checkRateLimit,
  verifyApiKey,
  checkApiKeyRateLimitOrThrow,
} from '@bike4mind/server-utils/cli/auth';
import { isAuthInfraFailure } from '@bike4mind/server-utils/auth/apiKeyAuthFailure';
import { validateToolRequest, executeToolWithLogging } from '@bike4mind/server-utils/cli/toolsHandler.shared';
import { withWebSocketContext, sendToConnection } from '@bike4mind/server-utils/websocket/utils';
import { APIGatewayProxyWebsocketEventV2 } from 'aws-lambda';
import { sanitizeErrorMessage } from '@server/utils/errorSanitization';
import { buildWebToolExecutors } from '@bike4mind/server-utils/cli/webToolExecutors';
import { rateLimitRefusalFields } from './rateLimitRefusal';

/**
 * WebSocket handler for CLI tool execution (request-response)
 * Bypasses CloudFront 20s timeout for long-running tool operations
 */
export const func = withWebSocketContext<APIGatewayProxyWebsocketEventV2>(async (event, context, logger) => {
  const { connectionId, domainName, stage } = event.requestContext;
  const endpoint = `https://${domainName}/${stage}`;

  let body: ReturnType<typeof CliToolRequestAction.parse>;
  try {
    body = CliToolRequestAction.parse(JSON.parse(event.body ?? ''));
  } catch (parseError) {
    logger.error('[CLI_WS_TOOL] Failed to parse request body:', parseError);
    let requestId: string | undefined;
    try {
      requestId = JSON.parse(event.body ?? '').requestId;
    } catch {
      /* body isn't valid JSON */
    }
    if (requestId) {
      await sendToConnection(connectionId, endpoint, {
        action: 'cli_tool_response' as const,
        requestId,
        success: false,
        error: `Invalid request: ${parseError instanceof Error ? parseError.message : 'malformed body'}`,
      });
    }
    return { statusCode: 200 };
  }
  const { accessToken, requestId, toolName, input } = body;

  const refuseRateLimited = async (error: TooManyRequestsError) => {
    await sendToConnection(connectionId, endpoint, {
      action: 'cli_tool_response' as const,
      requestId,
      success: false,
      error: error.message,
      ...rateLimitRefusalFields(error),
    });
    return { statusCode: 200 };
  };

  // Authenticate (try API key first, then JWT)
  let userId: string;
  let userEmail: string | undefined;
  // Set only when an API key authenticated the request, so the billed web tools charge the key's owner.
  let apiKeyInfo: Awaited<ReturnType<typeof verifyApiKey>> | undefined;

  try {
    const verifiedKey = await verifyApiKey({ authorization: `Bearer ${accessToken}` });
    apiKeyInfo = verifiedKey;
    userId = verifiedKey.userId;

    await checkApiKeyRateLimitOrThrow(verifiedKey, {
      userId: verifiedKey.userId,
      endpoint: 'ws/cli_tool_request',
      method: 'WS',
    });
  } catch (apiKeyError) {
    // The key is valid but over its limit: a JWT verdict would hide that behind "Authentication failed".
    if (apiKeyError instanceof TooManyRequestsError) return refuseRateLimited(apiKeyError);
    // The key check itself failed (database unreachable): report that, not a JWT verdict.
    if (isAuthInfraFailure(apiKeyError)) {
      await sendToConnection(connectionId, endpoint, {
        action: 'cli_tool_response' as const,
        requestId,
        success: false,
        error: apiKeyError.message,
      });
      return { statusCode: 200 };
    }
    try {
      const user = await verifyJwtToken(accessToken, { requireApiAccess: true });
      apiKeyInfo = undefined;
      userId = user.id;
      userEmail = user.email ?? undefined;
      await checkRateLimit(userId, undefined, { bucket: 'ws' });
    } catch (error) {
      if (error instanceof TooManyRequestsError) return refuseRateLimited(error);
      await sendToConnection(connectionId, endpoint, {
        action: 'cli_tool_response' as const,
        requestId,
        success: false,
        error:
          error instanceof ForbiddenError || isAuthInfraFailure(error)
            ? error.message
            : 'Authentication failed. Provide a valid API key or JWT token.',
      });
      return { statusCode: 200 };
    }
  }

  // Validate tool request
  const validation = validateToolRequest({ toolName, input });
  if (!validation.valid) {
    await sendToConnection(connectionId, endpoint, {
      action: 'cli_tool_response' as const,
      requestId,
      success: false,
      error: validation.error,
    });
    return { statusCode: 200 };
  }

  try {
    const result = await executeToolWithLogging(validation.data, {
      userId,
      userEmail,
      logger,
      // No Slack tools: this transport accepts API keys, and a key must not read the person's Slack.
      executors: buildWebToolExecutors(logger, apiKeyInfo),
    });

    await sendToConnection(connectionId, endpoint, {
      action: 'cli_tool_response' as const,
      requestId,
      success: result.success,
      content: result.success ? result.content : undefined,
      error: result.error,
      errorCode: result.errorCode,
    });
  } catch (error) {
    logger.error('[CLI_WS_TOOL] Tool execution error:', error);

    await sendToConnection(connectionId, endpoint, {
      action: 'cli_tool_response' as const,
      requestId,
      success: false,
      error: sanitizeErrorMessage(error),
    });
  }

  return { statusCode: 200 };
});
