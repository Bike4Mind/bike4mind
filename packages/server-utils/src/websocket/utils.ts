// Shared by the WebSocket handlers (still in apps/client/server/websocket) and apps/workers.
// When the handlers move, they import this file from the package; it must not move into a
// single app.
import {
  ApiGatewayManagementApiClient,
  GoneException,
  PostToConnectionCommand,
} from '@aws-sdk/client-apigatewaymanagementapi';
import { type ConnectionSource, type IMessageDataToClient, receivesUserFanout } from '@bike4mind/common';
import { Connection } from '@bike4mind/database/models/social/ConnectionModel';
import { Logger } from '@bike4mind/observability';
import { classifyFrameFailure, frameBytes } from '@bike4mind/utils/ws/deliveryFailure';
import { Context } from 'aws-lambda';
import { Config } from '../utils/config';
import { connectDB } from '@bike4mind/database/connect';
import { contextToLogs } from '../utils/logger';
import jwt from 'jsonwebtoken';
import { ACCOUNT_DELETION_PENDING_CODE, ForbiddenError, HTTPError, UnauthorizedError } from '@bike4mind/common';
import { isConnectionLostError } from '@bike4mind/db-core';
import { ServiceUnavailableError } from '../utils/errors';
import { AUTH_UNAVAILABLE_RETRY_AFTER_SECONDS } from '../auth/apiKeyAuthFailure';
import { ACCOUNT_DELETION_PENDING_MESSAGE } from '../auth/deletionPendingGate';
import { registerOrgAlertObserver } from '../organizations/registerOrgAlertObserver';

registerOrgAlertObserver();

// sendToClient may be called multiple times in a single request,
// so we cache the ApiGatewayManagementApiClient
let apiGatewayManagement: ApiGatewayManagementApiClient;

type PendingUpdate = {
  userId: string;
  endpoint: string;
  data: IMessageDataToClient;
};

let lastSentTime = 0;
let pendingUpdate: PendingUpdate | null = null;
const throttleInterval = 10000; // milliseconds

/**
 * Sends a throttled update to a specific WebSocket connection.
 *
 * @param userId - The ID of the user to whom the message will be sent.
 * @param endpoint - The endpoint of the WebSocket API.
 * @param data - The message content, structured according to IMessageDataToClient.
 */
export async function sendThrottledUpdate(userId: string, endpoint: string, data: IMessageDataToClient) {
  const currentTime = Date.now();
  if (currentTime - lastSentTime >= throttleInterval) {
    await sendToClient(userId, endpoint, data);
    lastSentTime = currentTime;
    pendingUpdate = null;
  } else if (!pendingUpdate) {
    pendingUpdate = { userId, endpoint, data };
    setTimeout(
      async () => {
        if (pendingUpdate) {
          Logger.log(`Sending throttled update to ${pendingUpdate.userId}`);
          await sendToClient(pendingUpdate.userId, pendingUpdate.endpoint, pendingUpdate.data);
          lastSentTime = Date.now();
          pendingUpdate = null;
        }
      },
      throttleInterval - (currentTime - lastSentTime)
    );
  }
}

setInterval(async () => {
  if (pendingUpdate) {
    await sendThrottledUpdate(pendingUpdate.userId, pendingUpdate.endpoint, pendingUpdate.data);
  }
}, throttleInterval);

/**
 * Sends a message to a specific WebSocket connection.
 *
 * @param connectionId - The ID of the WebSocket connection to send the message to.
 * @param endpoint - The endpoint of the WebSocket API.
 * @param action - The message content, structured according to IMessageDataToClient.
 */
export async function sendToConnection(connectionId: string, endpoint: string, action: IMessageDataToClient) {
  apiGatewayManagement ||= new ApiGatewayManagementApiClient({ endpoint });

  await apiGatewayManagement.send(
    new PostToConnectionCommand({
      ConnectionId: connectionId,
      Data: JSON.stringify(action),
    })
  );
}

export interface SendToClientOptions {
  /** Filter connections by source (e.g., 'web', 'cli'). If not specified, sends to all connections. */
  sourceFilter?: 'web' | 'cli';
}

/**
 * Sends a message to all WebSocket connections associated with a specific user.
 *
 * @param userId - The ID of the user to whom the message will be sent.
 * @param endpoint - The endpoint of the WebSocket API.
 * @param action - The message content, structured according to IMessageDataToClient.
 * @param options - Optional settings for filtering connections.
 */
export async function sendToClient(
  userId: string,
  endpoint: string,
  action: IMessageDataToClient,
  options?: SendToClientOptions
) {
  const query: { userId: string; source?: ConnectionSource } = { userId };
  if (options?.sourceFilter) {
    query.source = options.sourceFilter;
  }

  const connections = (await Connection.find(query)).filter(receivesUserFanout);

  const result = await Promise.allSettled(
    connections.map(connection => sendToConnection(connection.connectionId, endpoint, action))
  );

  // One at a time: a caller may be inside a transaction (notebook import progress), and MongoDB does
  // not support parallel operations in one.
  for (const [i, r] of result.entries()) {
    if (r.status === 'fulfilled') continue;
    const { connectionId } = connections[i];
    Logger.info(`Failed to send message to connection ${connectionId}: ${r.reason.message}`);
    // Only a gone socket is stale. A transient or payload error must not delete a live
    // connection's row: the row is what keeps its subscriptions alive.
    if (!(r.reason instanceof GoneException)) {
      Logger.warn('[WebSocket] Frame not delivered', {
        reason: classifyFrameFailure(r.reason),
        action: action.action,
        connectionId,
        frameBytes: frameBytes(action),
      });
      continue;
    }
    Logger.log(`Deleting connection ${connectionId}`);
    try {
      await Connection.deleteOne({ connectionId });
    } catch (error) {
      // Best effort: a failed cleanup must not fail the caller or skip the remaining rows.
      Logger.info(`Failed to delete connection ${connectionId}: ${error instanceof Error ? error.message : error}`);
    }
  }
}

/**
 * A wrapper function for WebSocket Lambda functions that provides error handling, logging, and database connection.
 * Database connection is enabled by default since most WebSocket handlers require database access.
 *
 * @param handler - The WebSocket Lambda handler function
 * @param options - Configuration options for the wrapper
 * @returns A wrapped handler function with error handling and logging
 */
export function withWebSocketContext<T>(
  handler: (event: T, context: Context, logger: Logger) => Promise<{ statusCode: number; body?: string }>,
  options: {
    skipDatabase?: boolean;
  } = {}
) {
  return async (event: T, context: Context) => {
    const logger = new Logger().withMetadata(contextToLogs(context));

    try {
      if (!options.skipDatabase) {
        await connectDB(Config.MONGODB_URI.replace('%STAGE%', Config.STAGE), logger);
      }

      const result = await handler(event, context, logger);
      return result;
    } catch (error) {
      // For WebSocket connections, we should return a 200 status code even for errors
      // to prevent the connection from being terminated, unless it's an authorization error.
      // Detect by TYPE, not by sniffing error.message for "unauthorized" - UnauthorizedError's
      // message is caller-supplied (e.g. connect.ts throws 'Session expired', 'User not found')
      // and never contains that substring, so the old check silently treated every WS auth
      // rejection as a transient error: $connect returned 200, API Gateway accepted the
      // handshake, but Connection.create() had already been skipped by the throw - a "zombie"
      // connection with no DB row and no subscriptions. JsonWebTokenError is included because
      // dataSubscribeRequest.ts/dataUnsubscribeRequest.ts call verifyToken directly with no
      // local try/catch, so a raw jwt error throws (unwrapped) into this same catch. It is the
      // BASE class of TokenExpiredError (expired), NotBeforeError (not-yet-valid), and the
      // signature/malformed errors - all of which are token-validity failures that belong in
      // the 401 bucket - so matching the base covers every jwt rejection in one check.
      // ForbiddenError (an authenticated session the server refuses - MFA enrollment owed, a
      // suspended account) is a refusal too, not a handler failure: without it a subscribe from
      // such a session answers 200 "Internal server error" and logs at error severity.
      const isForbidden = error instanceof ForbiddenError;
      const isAuthError = isForbidden || error instanceof UnauthorizedError || error instanceof jwt.JsonWebTokenError;
      // A 5xx HTTPError (e.g. the API-key check could not reach the database) keeps its status, and a
      // raw lost connection (connectDB, the web ticket consume, the Connection write) becomes a 503, so
      // $connect refuses the handshake as retryable instead of accepting a socket with no Connection row.
      const infraFailure =
        error instanceof HTTPError && error.statusCode >= 500
          ? error
          : isConnectionLostError(error)
            ? new ServiceUnavailableError('Service temporarily unavailable', {
                retryAfter: AUTH_UNAVAILABLE_RETRY_AFTER_SECONDS,
              })
            : undefined;
      if (infraFailure) {
        logger.error(`Error in WebSocket handler ${context.functionName}:`, error);
        return { statusCode: infraFailure.statusCode, body: JSON.stringify({ error: infraFailure.message }) };
      }

      // Auth rejections are expected, benign, and high-volume (every stale-token client) -
      // log them at info so they don't flood error logs/alerts. Only genuine (non-auth)
      // handler failures are logged at error.
      if (isAuthError) {
        logger.info(`Auth rejected for WebSocket ${context.functionName}: ${(error as Error).message}`);
      } else {
        logger.error(`Error in WebSocket handler ${context.functionName}:`, error);
      }

      if (error instanceof ForbiddenError && error.additionalInfo?.code === ACCOUNT_DELETION_PENDING_CODE) {
        const { code, scheduledFor } = error.additionalInfo;
        return {
          statusCode: 403,
          body: JSON.stringify({ error: ACCOUNT_DELETION_PENDING_MESSAGE, code, scheduledFor }),
        };
      }

      return {
        statusCode: isForbidden ? 403 : isAuthError ? 401 : 200,
        body: JSON.stringify({
          error: isForbidden ? 'Forbidden' : isAuthError ? 'Unauthorized' : 'Internal server error',
        }),
      };
    }
  };
}
