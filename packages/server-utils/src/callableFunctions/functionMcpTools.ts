import {
  ConflictError,
  FUNCTION_MCP_LIMITS,
  MCP_DISPLAY_URL_MASK_MIN_SEGMENT,
  NotFoundError,
  PLATFORM_MCP_OWNER,
  TooManyRequestsError,
  functionJsonBytes,
  isReadOnlyMcpConnectionTool,
  type FunctionContract,
  type IMcpConnectionDocument,
  type McpConnectionOwner,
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
import { listReachableMcpConnections } from '../mcpConnections/reachableConnections';
import { decryptToken } from '../security/tokenEncryption';
import type { CallableFunctionToolRequest } from './runtimeParent';

/**
 * Every code `b4m_tools.call_tool` can return in place of an answer; the codes the glue raises are listed in its
 * source.
 */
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
  /** The caller's enabled, connected connections; never a platform connector or another user's. */
  listOwnConnections: (userId: string) => Promise<IMcpConnectionDocument[]>;
  /** The hosts of every connection the caller owns, in any state. */
  listOwnConnectionHosts: (userId: string) => Promise<string[]>;
  /** The platform connectors to `host` the caller may reach, by the rule chat lists them under. */
  listPlatformConnections: (userId: string, host: string) => Promise<IMcpConnectionDocument[]>;
  callTool: (request: InvokeRemoteMcpCallTool, options?: InvokeRemoteMcpOptions) => Promise<RemoteMcpCallToolResult>;
  /** Every credential string the connection holds and what its URL carries, decrypted, read owner-scoped. */
  connectionSecrets: (connectionId: string, owner: McpConnectionOwner) => Promise<string[]>;
  decrypt: (valueEnc: string | null | undefined) => string | null;
}

const REDACTED = '[redacted]';

/** A shorter value from the URL is a flag or a mode (`true`, `json`, `v2`), and matching it would corrupt answers. */
const MIN_URL_SECRET_CHARS = 8;
/** A shorter base64 fragment matches unrelated text too often to redact. */
const MIN_BASE64_FORM_CHARS = 8;

const percentDecoded = (value: string): string[] =>
  [value, value.replace(/\+/g, ' ')].flatMap(text => {
    try {
      return [decodeURIComponent(text)];
    } catch {
      return [];
    }
  });

/**
 * What the connection URL carries that may be a key, as written and percent-decoded: every query value (a bare
 * `?token` counts) and every path segment long enough that `toMcpDisplayUrl` masks it, each form at least
 * `MIN_URL_SECRET_CHARS` long.
 */
export function connectionUrlSecrets(url: string): string[] {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return [];
  }
  const query = parsed.search
    .slice(1)
    .split('&')
    .map(pair => (pair.includes('=') ? pair.slice(pair.indexOf('=') + 1) : pair));
  const path = parsed.pathname.split('/').filter(segment => segment.length >= MCP_DISPLAY_URL_MASK_MIN_SEGMENT);
  const values = [...query, ...path].flatMap(value => [value, ...percentDecoded(value)]);
  return [...new Set(values)].filter(value => value.length >= MIN_URL_SECRET_CHARS);
}

/** The base64 and base64url text of `secret` that does not depend on the bytes around it, at each byte alignment. */
function base64Forms(secret: string): string[] {
  const bytes = Buffer.from(secret, 'utf8');
  return [0, 1, 2].flatMap(offset => {
    const encoded = Buffer.concat([Buffer.alloc(offset), bytes]).toString('base64');
    const stable = encoded.slice(Math.ceil((offset * 8) / 6), Math.floor(((offset + bytes.length) * 8) / 6));
    if (stable.length < MIN_BASE64_FORM_CHARS) return [];
    return [stable, stable.replace(/\+/g, '-').replace(/\//g, '_')];
  });
}

/** Each form a secret can take in a serialized answer: as written, JSON-escaped, percent-encoded, and base64. */
function secretForms(secret: string): string[] {
  return [secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret), ...base64Forms(secret)];
}

async function storedSecrets(connectionId: string, owner: McpConnectionOwner): Promise<string[]> {
  const connection = await mcpConnectionRepository.findByIdWithCredentials(connectionId, owner);
  if (!connection) return [];
  const { apiKey, oauth } = connection.auth;
  const credentials = [
    apiKey?.valueEnc,
    oauth?.accessTokenEnc,
    oauth?.refreshTokenEnc,
    oauth?.manualClientSecretEnc,
  ].flatMap(valueEnc => {
    const value = valueEnc ? decryptToken(valueEnc) : null;
    return value ? [value] : [];
  });
  const url = connection.urlEnc ? decryptToken(connection.urlEnc) : null;
  return [...credentials, ...(url ? connectionUrlSecrets(url) : [])];
}

/**
 * Chat lists a platform connector only on a composer turn that names it, and gives API-key turns and agent
 * runs none (`apps/client/server/chatCompletion/turns/sessionTurnCore.ts`, `apps/workers/src/utils/loadAgentMcpTools.ts`). Here the function's
 * declaration of the host stands in for that switch on every surface; the settings, policy, state and slug
 * conditions are chat's (`listReachableMcpConnections`).
 */
export async function reachablePlatformConnections(userId: string, host: string): Promise<IMcpConnectionDocument[]> {
  const ids = (await mcpConnectionRepository.listPlatformByHost(host)).map(connection => connection.id);
  if (ids.length === 0) return [];
  const { connections } = await listReachableMcpConnections(userId, ids);
  return connections.filter(connection => connection.ownerType === 'platform');
}

const defaultDeps: FunctionMcpToolDeps = {
  listOwnConnections: userId => mcpConnectionRepository.listForUser(userId),
  listOwnConnectionHosts: async userId =>
    (await mcpConnectionRepository.listAllForUser(userId)).map(connection => connection.urlHost),
  listPlatformConnections: reachablePlatformConnections,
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
    if (code === 'tool_not_read_only') return 'write_tool';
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
 * Makes one tool call a function asked for and returns the answer Python receives. The call goes on the caller's
 * connection to the declared server, or with none, on a platform connector to it that the caller may reach; through
 * a platform connector only a read-only tool is ever called. Refusals come back as values; nothing here throws.
 * The answer is redacted of every credential the connection holds before it is serialized, since it is the only
 * thing that enters the sandbox.
 */
export async function callFunctionMcpTool(
  input: FunctionToolCallInput,
  deps: Partial<FunctionMcpToolDeps> = {}
): Promise<FunctionToolAnswer> {
  const { listOwnConnections, listOwnConnectionHosts, listPlatformConnections, callTool, connectionSecrets, decrypt } =
    { ...defaultDeps, ...deps };
  const { callerUserId, functionId, contract, request } = input;
  let connection: IMcpConnectionDocument | undefined;
  const log = (outcome: string, extra: Record<string, unknown> = {}) =>
    Logger.info('[CALLABLE_FUNCTION_TOOL_CALL]', {
      functionId,
      server: request.server,
      tool: request.tool,
      ...(connection ? { connection: connection.ownerType } : {}),
      outcome,
      ...extra,
    });

  const declared = contract.mcp?.find(entry => entry.server === request.server);
  if (!declared || !declared.tools.includes(request.tool)) {
    log('undeclared_tool');
    return refuse('undeclared_tool');
  }

  let answer: FunctionToolAnswer;
  const sentSecrets: string[] = [];
  try {
    const own = (await listOwnConnections(callerUserId)).filter(
      candidate =>
        candidate.ownerType === 'user' && candidate.ownerKey === callerUserId && candidate.urlHost === request.server
    );
    // A caller with a connection of their own to the host, in any state, never falls back to a platform connector.
    if (own.length === 0 && (await listOwnConnectionHosts(callerUserId)).includes(request.server)) {
      log('connection_not_ready');
      return refuse('connection_not_ready');
    }
    const matches =
      own.length > 0
        ? own
        : (await listPlatformConnections(callerUserId, request.server)).filter(
            candidate => candidate.ownerType === 'platform' && candidate.urlHost === request.server
          );
    if (matches.length !== 1) {
      const reason = matches.length === 0 ? 'no_connection' : 'ambiguous_connection';
      log(reason);
      return refuse(reason);
    }
    connection = matches[0]!;
    const tool = connection.tools.find(candidate => candidate.name === request.tool);
    if (!tool || !tool.enabled || tool.state !== 'active') {
      log('tool_not_enabled');
      return refuse('tool_not_enabled');
    }
    if (!isReadOnlyMcpConnectionTool(tool)) {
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
        // Checked again on the credentialed row, which may differ from the listing read above.
        requireReadOnly: true,
        ...(connection.ownerType === 'platform' ? { platformConnectionIds: [connection.id] } : {}),
        limits: { callTimeoutMs: FUNCTION_MCP_LIMITS.callTimeoutMs, maxBodyBytes: 2 * FUNCTION_MCP_LIMITS.answerBytes },
      },
      {
        onApiKeyLoaded: valueEnc => {
          const value = decrypt(valueEnc);
          if (value) sentSecrets.push(value);
        },
        onAuthHeaders: values => {
          for (const value of values) sentSecrets.push(value, value.replace(/^Bearer\s+/i, ''));
        },
        onRequestUrl: url => sentSecrets.push(...connectionUrlSecrets(url)),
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
    // What was sent, then what is stored: a token rotated or a row deleted after the call is still covered.
    const owner: McpConnectionOwner =
      connection.ownerType === 'platform' ? PLATFORM_MCP_OWNER : { ownerType: 'user', ownerKey: callerUserId };
    const secrets = [...sentSecrets, ...(await connectionSecrets(connection.id, owner))].filter(Boolean);
    if (connection.auth.kind === 'oauth' && secrets.length === 0) {
      log('tool_failed');
      return refuse('tool_failed');
    }
    const text = redactSecrets(JSON.stringify(answer), secrets.flatMap(secretForms));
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
