import {
  ConflictError,
  FUNCTION_MCP_LIMITS,
  NotFoundError,
  TooManyRequestsError,
  functionJsonBytes,
  isReadOnlyMcpConnectionTool,
  type FunctionContract,
  type IMcpConnectionDocument,
} from '@bike4mind/common';
import { mcpConnectionRepository } from '@bike4mind/database/models/ai/McpConnectionModel';
import { RemoteMcpError, type RemoteMcpCallToolResult } from '@bike4mind/mcp/remote';
import { Logger } from '@bike4mind/observability';
import {
  CustomMcpApprovalRequiredError,
  CustomMcpPolicyBlockedError,
  CustomMcpUnavailableError,
  invokeRemoteMcp,
  type InvokeRemoteMcpCallTool,
  type InvokeRemoteMcpOptions,
} from '../mcpConnections/invokeRemoteMcp';
import { decryptToken } from '../security/tokenEncryption';
import type { CallableFunctionToolRequest } from './runtimeParent';

/** Every code `b4m_tools.call_tool` can return in place of an answer; the glue's own are listed in its source. */
export const FUNCTION_TOOL_REFUSALS = [
  'args_invalid',
  'undeclared_tool',
  'call_limit',
  'replay_mismatch',
  'no_connection',
  'ambiguous_connection',
  'connection_not_ready',
  'tool_not_enabled',
  'write_tool',
  'approval_required',
  'policy_blocked',
  'rate_limited',
  'unavailable',
  'timeout',
  'needs_reconnect',
  'response_too_large',
  'tool_failed',
] as const;
export type FunctionToolRefusal = (typeof FUNCTION_TOOL_REFUSALS)[number];

/** What `call_tool` returns to Python. */
export type FunctionToolAnswer =
  { ok: true; content: unknown[]; structured: unknown; is_error: boolean } | { ok: false; reason: FunctionToolRefusal };

export interface FunctionToolCallInput {
  callerUserId: string;
  functionId: string;
  contract: FunctionContract;
  request: CallableFunctionToolRequest;
}

export interface FunctionMcpToolDeps {
  /** The caller's own enabled, connected connections; never a platform connector or another owner's. */
  listOwnConnections: (userId: string) => Promise<IMcpConnectionDocument[]>;
  callTool: (request: InvokeRemoteMcpCallTool, options?: InvokeRemoteMcpOptions) => Promise<RemoteMcpCallToolResult>;
  /** Every credential string the connection holds, decrypted, read owner-scoped. */
  connectionSecrets: (connectionId: string, userId: string) => Promise<string[]>;
  decrypt: (valueEnc: string | null | undefined) => string | null;
}

const REDACTED = '[redacted]';

async function storedSecrets(connectionId: string, userId: string): Promise<string[]> {
  const connection = await mcpConnectionRepository.findByIdWithCredentials(connectionId, {
    ownerType: 'user',
    ownerKey: userId,
  });
  if (!connection) return [];
  return [
    connection.auth.apiKey?.valueEnc,
    connection.auth.oauth?.accessTokenEnc,
    connection.auth.oauth?.refreshTokenEnc,
  ].flatMap(valueEnc => {
    const value = valueEnc ? decryptToken(valueEnc) : null;
    return value ? [value] : [];
  });
}

const defaultDeps: FunctionMcpToolDeps = {
  listOwnConnections: userId => mcpConnectionRepository.listForUser(userId),
  callTool: (request, options) => invokeRemoteMcp(request, options),
  connectionSecrets: storedSecrets,
  decrypt: valueEnc => decryptToken(valueEnc),
};

const refuse = (reason: FunctionToolRefusal): FunctionToolAnswer => ({ ok: false, reason });

function refusalFor(error: unknown): FunctionToolRefusal {
  if (error instanceof CustomMcpPolicyBlockedError) return 'policy_blocked';
  if (error instanceof CustomMcpApprovalRequiredError) return 'approval_required';
  if (error instanceof CustomMcpUnavailableError) return 'unavailable';
  if (error instanceof TooManyRequestsError) return 'rate_limited';
  if (error instanceof NotFoundError) return 'no_connection';
  if (error instanceof ConflictError) {
    const code = error.additionalInfo?.code;
    if (code === 'connection_not_ready') return 'connection_not_ready';
    if (code === 'tool_not_approved') return 'tool_not_enabled';
  }
  if (error instanceof RemoteMcpError) {
    if (error.code === 'timeout') return 'timeout';
    if (error.code === 'size_cap') return 'response_too_large';
    if (error.code === 'auth_required' || error.code === 'auth_failed') return 'needs_reconnect';
  }
  return 'tool_failed';
}

/** Replaces every occurrence of each secret, longest first so one that contains another goes whole. */
export function redactSecrets(text: string, secrets: string[]): string {
  return [...new Set(secrets.filter(Boolean))]
    .sort((a, b) => b.length - a.length)
    .reduce((redacted, secret) => redacted.split(secret).join(REDACTED), text);
}

/**
 * Makes one tool call a function asked for, on the caller's own connection to the declared server, and returns the
 * answer Python receives. Refusals come back as values; nothing here throws. The answer is redacted of every
 * credential the connection holds before it is serialized, since it is the only thing that enters the sandbox.
 */
export async function callFunctionMcpTool(
  input: FunctionToolCallInput,
  deps: Partial<FunctionMcpToolDeps> = {}
): Promise<FunctionToolAnswer> {
  const { listOwnConnections, callTool, connectionSecrets, decrypt } = { ...defaultDeps, ...deps };
  const { callerUserId, functionId, contract, request } = input;
  const log = (outcome: string, extra: Record<string, unknown> = {}) =>
    Logger.info('[CALLABLE_FUNCTION_TOOL_CALL]', {
      functionId,
      server: request.server,
      tool: request.tool,
      outcome,
      ...extra,
    });

  const declared = contract.mcp?.find(entry => entry.server === request.server);
  if (!declared || !declared.tools.includes(request.tool)) {
    log('undeclared_tool');
    return refuse('undeclared_tool');
  }

  let answer: FunctionToolAnswer;
  let connection: IMcpConnectionDocument | undefined;
  const sentKeys: string[] = [];
  try {
    const matches = (await listOwnConnections(callerUserId)).filter(
      candidate =>
        candidate.ownerType === 'user' && candidate.ownerKey === callerUserId && candidate.urlHost === request.server
    );
    if (matches.length !== 1) {
      const reason = matches.length === 0 ? 'no_connection' : 'ambiguous_connection';
      log(reason);
      return refuse(reason);
    }
    connection = matches[0]!;
    const tool = connection.tools.find(candidate => candidate.name === request.tool);
    if (tool && !isReadOnlyMcpConnectionTool(tool)) {
      log('write_tool');
      return refuse('write_tool');
    }
    const result = await callTool(
      {
        action: 'callTool',
        connectionId: connection.id,
        userId: callerUserId,
        toolName: request.tool,
        args: request.arguments,
        // No one can answer an approval card while a function runs.
        approved: false,
        limits: { callTimeoutMs: FUNCTION_MCP_LIMITS.callTimeoutMs, maxBodyBytes: 2 * FUNCTION_MCP_LIMITS.answerBytes },
      },
      {
        onApiKeyLoaded: valueEnc => {
          const value = decrypt(valueEnc);
          if (value) sentKeys.push(value);
        },
      }
    );
    answer = {
      ok: true,
      content: Array.isArray(result.result.content) ? result.result.content : [],
      structured: result.result.structuredContent ?? null,
      is_error: result.result.isError === true,
    };
  } catch (error) {
    const reason = refusalFor(error);
    if (reason === 'tool_failed') {
      Logger.warn('[CALLABLE_FUNCTION_TOOL_CALL_FAILED]', {
        functionId,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
    log(reason);
    return refuse(reason);
  }

  let redacted: FunctionToolAnswer;
  let bytes: number;
  try {
    const secrets = [...sentKeys, ...(await connectionSecrets(connection.id, callerUserId))];
    // Each secret as written and as JSON escapes it, since the match runs on the serialized answer.
    const forms = secrets.flatMap(secret => [secret, JSON.stringify(secret).slice(1, -1)]);
    const text = redactSecrets(JSON.stringify(answer), forms);
    bytes = functionJsonBytes(text);
    redacted = JSON.parse(text) as FunctionToolAnswer;
  } catch {
    log('tool_failed');
    return refuse('tool_failed');
  }
  if (bytes > FUNCTION_MCP_LIMITS.answerBytes) {
    log('response_too_large', { bytes });
    return refuse('response_too_large');
  }
  log('ok', { bytes });
  return redacted;
}
