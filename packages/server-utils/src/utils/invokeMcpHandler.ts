import { ExpectedToolError } from '@bike4mind/common';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { Buffer } from 'node:buffer';
import { assertMcpServerStartable, type McpEnvVariable } from '@bike4mind/mcp';
import { handler as localMcpHandler } from './mcpCall';
import { isMcpServerAvailable } from '../services/integrationCircuitBreaker';
import {
  getBreaker,
  classifyOperation,
  CircuitBreakerError,
  flushBreakerMetrics,
} from '../services/mcpCircuitBreakers';
import { IntegrationAuditLogger } from '../integrations/integrationAuditLogger';
import type { IntegrationAuditIntegrationName } from '@bike4mind/database';
import { CORE_INTEGRATION_AUDIT_INTEGRATION_NAMES } from '@bike4mind/database/models/infra/integrations/IntegrationAuditLogModel';
import { recordCircuitBreakerRejection } from './cloudwatch';
import { persistRateLimitEvents, throttleIfNearRateLimit } from './mcpRateLimitSnapshots';
import { resolveMcpTenantKey, UNATTRIBUTED_MCP_TENANT } from './mcpTenantKey';
import { randomUUID } from 'crypto';
import { Resource } from 'sst';
import { Logger } from '@bike4mind/observability';

// Core names only: an MCP server named after an overlay integration is not audited here.
const AUDITABLE_INTEGRATIONS = new Set<string>(CORE_INTEGRATION_AUDIT_INTEGRATION_NAMES);

/**
 * The local MCP handler spawns the MCP server as a child of whatever runtime calls it, so
 * "run locally" has to mean a developer machine or a deployment with no mcpHandler Lambda at
 * all - never a hosted runtime that holds platform credentials.
 *
 * There is deliberately no fallback from a failed Lambda invoke to the local handler. The old
 * one selected itself by substring-matching the error text for things like 'etimedout', and in
 * the deployed case that text came back in the Lambda's own error payload - which an MCP server
 * writes. A remote error message could therefore choose to have the MCP child spawned next to
 * the credentials. A broken invoke now surfaces as an error instead.
 */
const shouldRunLocally = () => process.env.IS_LOCAL === 'true' || process.env.NODE_ENV === 'development';

function decodePayload(payload: Uint8Array | undefined): string {
  if (!payload) {
    return '';
  }

  return Buffer.from(payload).toString('utf8');
}

async function extractAndPersistRateLimitEvents(
  result: Record<string, unknown> | undefined | null,
  tenantKey: string
): Promise<void> {
  if (!result || !result._rateLimitEvents) {
    return;
  }

  const events = result._rateLimitEvents;
  delete result._rateLimitEvents;

  if (!Array.isArray(events)) return;

  await persistRateLimitEvents(events, tenantKey);
}

/**
 * `userId` is required so a caller cannot drop out of the per-tenant throttle and breaker by
 * omission. Callers that go through this module are covered; the raw LambdaClient in
 * chatCompletionDefaults.ts bypasses it and is not (see getMcpClientAdapter.ts).
 *
 * Pass `null` only for a call that genuinely has no user; it then runs unthrottled and
 * outside any shared breaker (see UNATTRIBUTED_MCP_TENANT).
 */
export type InvokeMcpHandlerPayload = {
  action: string;
  name: string;
  userId: string | null;
  toolName?: string;
  toolArgs?: unknown;
  id?: string;
  envVariables?: unknown[];
  selectedRepositories?: string[];
};

const isMcpEnvVariable = (value: unknown): value is McpEnvVariable =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as Record<string, unknown>).key === 'string' &&
  typeof (value as Record<string, unknown>).value === 'string';

export async function invokeMcpHandler<T = unknown>(payload: InvokeMcpHandlerPayload): Promise<T> {
  // A record whose server would exit before its handshake fails here, not in the Lambda: thrown
  // there it is an ERROR line that pages and a strike on this tenant's breaker, for what is the
  // user's own integration setup.
  assertMcpServerStartable(payload.name, (payload.envVariables ?? []).filter(isMcpEnvVariable));

  // Circuit breaker: short-circuit if the integration is known to be unhealthy
  if (payload?.name) {
    const { available, reason } = await isMcpServerAvailable(payload.name);
    if (!available) {
      throw new Error(reason ?? `${payload.name} integration is currently unavailable. Retry later.`);
    }
  }

  const { action, name, toolName, id: mcpServerId, userId } = payload;
  const tenantKey = resolveMcpTenantKey(userId);
  // A call with no user has no tenant to scope shared state to, so it neither reads the throttle
  // nor shares a breaker - otherwise every unattributed caller would couple to every other.
  const isAttributed = tenantKey !== UNATTRIBUTED_MCP_TENANT;

  // Adaptive throttling: delay if this tenant is near its rate limit
  if (isAttributed) {
    await throttleIfNearRateLimit(tenantKey, name, action);
  }

  let auditLogger: IntegrationAuditLogger | null = null;
  try {
    if (action === 'callTool' && AUDITABLE_INTEGRATIONS.has(name)) {
      auditLogger = IntegrationAuditLogger.create({
        entityType: 'mcp_tool',
        integrationName: name as IntegrationAuditIntegrationName,
        action: `mcp_callTool_${toolName || 'unknown'}`,
        requestId: randomUUID().split('-')[0],
        userId: userId ?? undefined,
        metadata: { mcpServerId, toolName },
      });
    }
  } catch (auditCreateError) {
    Logger.error('[invokeMcpHandler] Failed to create audit logger', { error: auditCreateError });
  }

  // In-memory circuit breaker: fail-fast when repeated failures detected
  const opType = classifyOperation(action, toolName);
  const callMcp = async (): Promise<T> => {
    const mcpName = (() => {
      try {
        return Resource.mcpHandler?.name;
      } catch {
        return undefined;
      }
    })();
    return shouldRunLocally() || !mcpName
      ? ((await localMcpHandler(payload)) as T)
      : await invokeLambda<T>(payload, tenantKey);
  };

  try {
    const result = isAttributed ? await getBreaker(tenantKey, name, opType).execute(callMcp) : await callMcp();

    try {
      auditLogger?.success({ toolName, mcpServerName: name });
    } catch (auditError) {
      Logger.error('[invokeMcpHandler] Audit log failed on success path', { error: auditError });
    }

    return result;
  } catch (error) {
    // Convert CircuitBreakerError to a user-friendly message
    if (error instanceof CircuitBreakerError) {
      Logger.warn(`[CircuitBreaker] Rejected call to ${name} (${opType}) - breaker is ${error.state}`);
      // Awaited: the throw ends the invocation, and a frozen Lambda loses a pending emit.
      await recordCircuitBreakerRejection(name);
      const userError = new Error(
        `${name} integration is temporarily unavailable due to repeated failures. The system will automatically retry shortly.`
      );
      userError.cause = error;
      throw userError;
    }

    try {
      const errorMsg = error instanceof Error ? error.message : '';
      const isConnectionError =
        errorMsg.includes('Connection closed') ||
        errorMsg.includes('-32000') ||
        errorMsg.includes('EPIPE') ||
        errorMsg.includes('ECONNRESET');

      auditLogger?.failure(isConnectionError ? 'connection_error' : 'tool_execution_error', {
        toolName,
        mcpServerName: name,
      });
    } catch (auditError) {
      Logger.error('[invokeMcpHandler] Audit log failed on error path', { error: auditError });
    }

    throw error;
  } finally {
    await flushBreakerMetrics();
  }
}

/**
 * Render a Lambda FunctionError as display text. The payload is authored by the MCP handler and,
 * through it, by the MCP server itself. Its type only preserves tool log severity; it never
 * selects a runtime or enables local execution.
 */
function describeFunctionError(functionError: string, raw: string): { message: string; expected: boolean } {
  if (!raw) {
    return { message: functionError, expected: false };
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null) {
      const { errorMessage, message, errorType } = parsed as Record<string, unknown>;
      const expected = errorType === 'ExpectedToolError';
      if (typeof errorMessage === 'string' && errorMessage) return { message: errorMessage, expected };
      if (typeof message === 'string' && message) return { message, expected };
    }
  } catch {
    // Not JSON - fall through and show the raw body alongside the error type.
  }

  return { message: `${functionError}: ${raw}`, expected: false };
}

// Safe: only called when mcpName is truthy (the Resource.mcpHandler lookup above ensures it is accessible)
async function invokeLambda<T>(payload: InvokeMcpHandlerPayload, tenantKey: string): Promise<T> {
  const client = new LambdaClient({});
  const command = new InvokeCommand({
    FunctionName: Resource.mcpHandler.name,
    Payload: Buffer.from(JSON.stringify(payload)),
    InvocationType: 'RequestResponse',
  });

  const response = await client.send(command);
  const raw = decodePayload(response.Payload);

  if (response.FunctionError) {
    const failure = describeFunctionError(response.FunctionError, raw);
    const FailureError = failure.expected ? ExpectedToolError : Error;
    throw new FailureError(`MCP handler invocation failed: ${failure.message}`);
  }

  if (!raw) {
    return undefined as T;
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Failed to parse MCP handler response: ${raw}`);
  }

  await extractAndPersistRateLimitEvents(parsed, tenantKey);
  return parsed as T;
}
