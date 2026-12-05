// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  ConflictError,
  FUNCTION_MCP_LIMITS,
  NotFoundError,
  TooManyRequestsError,
  type FunctionContract,
  type IMcpConnectionDocument,
} from '@bike4mind/common';
import { RemoteMcpSizeCapError, RemoteMcpTimeoutError, type RemoteMcpCallToolResult } from '@bike4mind/mcp/remote';

vi.mock('sst', () => ({ Resource: {} }));
vi.mock('@bike4mind/database/models/ai/McpConnectionModel', () => ({ mcpConnectionRepository: {} }));
vi.mock('../security/tokenEncryption', () => ({ decryptToken: () => null }));

import { CustomMcpApprovalRequiredError, CustomMcpPolicyBlockedError } from '../mcpConnections/invokeRemoteMcp';
import { callFunctionMcpTool, redactSecrets, type FunctionMcpToolDeps } from './functionMcpTools';
import { parseToolRequest } from './runtimeParent';

const CALLER = 'person-1';
const SERVER = 'mcp.example.org';
const API_KEY = 'b4m_live_caller_owned_key_0123456789';
const OAUTH_TOKEN = 'oauth-access-token-abcdef';

const contract = {
  name: 'mission_check',
  description: 'Reads a published tool record.',
  inputs: { type: 'object', additionalProperties: false, properties: {} },
  outputs: { type: 'object', additionalProperties: false, properties: {} },
  mcp: [{ server: SERVER, tools: ['describe_tool'] }],
} as FunctionContract;

const request = (tool = 'describe_tool', server = SERVER, args: Record<string, unknown> = { id: 'lambert' }) => {
  const parsed = parseToolRequest(JSON.stringify({ arguments: args, server, tool }));
  if (!parsed) throw new Error('fixture request must parse');
  return parsed;
};

const connection = (overrides: Record<string, unknown> = {}) =>
  ({
    id: 'conn-1',
    ownerType: 'user',
    ownerKey: CALLER,
    urlHost: SERVER,
    auth: { kind: 'api_key' },
    tools: [{ name: 'describe_tool', annotations: { readOnlyHint: true }, enabled: true, state: 'active' }],
    ...overrides,
  }) as unknown as IMcpConnectionDocument;

const toolResult = (text: string, structured?: unknown): RemoteMcpCallToolResult =>
  ({
    result: { content: [{ type: 'text', text }], ...(structured ? { structuredContent: structured } : {}) },
    detectedTransport: 'streamable_http',
  }) as unknown as RemoteMcpCallToolResult;

function deps(overrides: Partial<FunctionMcpToolDeps> = {}) {
  const listOwnConnections = vi.fn<FunctionMcpToolDeps['listOwnConnections']>(async () => [connection()]);
  const callTool = vi.fn<FunctionMcpToolDeps['callTool']>(async () => toolResult('{"record": "lambert"}'));
  const connectionSecrets = vi.fn<FunctionMcpToolDeps['connectionSecrets']>(async () => [API_KEY]);
  const decrypt = vi.fn<FunctionMcpToolDeps['decrypt']>(valueEnc => (valueEnc === 'enc' ? API_KEY : null));
  return { listOwnConnections, callTool, connectionSecrets, decrypt, ...overrides };
}

const call = (d: Partial<FunctionMcpToolDeps>, req = request(), withContract: FunctionContract = contract) =>
  callFunctionMcpTool({ callerUserId: CALLER, functionId: 'fn-1', contract: withContract, request: req }, d);

describe('callFunctionMcpTool', () => {
  it('calls the declared tool on the caller own connection, unapproved, and returns the answer as data', async () => {
    const d = deps();
    const answer = await call(d);
    expect(answer).toEqual({
      ok: true,
      content: [{ type: 'text', text: '{"record": "lambert"}' }],
      structured: null,
      is_error: false,
    });
    expect(d.listOwnConnections).toHaveBeenCalledWith(CALLER);
    expect(d.callTool).toHaveBeenCalledTimes(1);
    const [sent] = vi.mocked(d.callTool).mock.calls[0]!;
    expect(sent).toMatchObject({
      action: 'callTool',
      connectionId: 'conn-1',
      userId: CALLER,
      toolName: 'describe_tool',
      args: { id: 'lambert' },
      approved: false,
    });
    expect(sent).not.toHaveProperty('platformConnectionIds');
  });

  // Control: removing the declaration check lets an undeclared tool reach the connection.
  it.each([
    ['a tool the contract does not list', request('run_tool'), contract],
    ['a server the contract does not list', request('describe_tool', 'other.example.org'), contract],
    ['any tool when the contract declares none', request(), { ...contract, mcp: undefined }],
  ])('refuses %s without reading a connection', async (_label, req, withContract) => {
    const d = deps();
    expect(await call(d, req, withContract)).toEqual({ ok: false, reason: 'undeclared_tool' });
    expect(d.listOwnConnections).not.toHaveBeenCalled();
    expect(d.callTool).not.toHaveBeenCalled();
  });

  // Control: removing the connection check would call with no connection, or with someone else's.
  it.each([
    ['no connection at all', []],
    ['a connection to another host', [connection({ urlHost: 'other.example.org' })]],
    ['a platform connector to the host', [connection({ ownerType: 'platform', ownerKey: 'platform' })]],
    ["another person's connection to the host", [connection({ ownerKey: 'person-2' })]],
  ])('refuses a caller with %s, and never falls back to another credential', async (_label, connections) => {
    const d = deps({ listOwnConnections: vi.fn(async () => connections) });
    expect(await call(d)).toEqual({ ok: false, reason: 'no_connection' });
    expect(d.callTool).not.toHaveBeenCalled();
  });

  it('refuses two connections to the same host rather than picking one', async () => {
    const d = deps({ listOwnConnections: vi.fn(async () => [connection(), connection({ id: 'conn-2' })]) });
    expect(await call(d)).toEqual({ ok: false, reason: 'ambiguous_connection' });
    expect(d.callTool).not.toHaveBeenCalled();
  });

  it('refuses a tool that is not read-only', async () => {
    const write = connection({ tools: [{ name: 'describe_tool', annotations: {}, enabled: true, state: 'active' }] });
    const d = deps({ listOwnConnections: vi.fn(async () => [write]) });
    expect(await call(d)).toEqual({ ok: false, reason: 'write_tool' });
    expect(d.callTool).not.toHaveBeenCalled();
  });

  // Control: removing the redaction lets a server that echoes the key hand it to the function.
  it('redacts every credential of the connection from the answer, raw and JSON-escaped', async () => {
    const quoted = 'k"ey\\with"quotes';
    const d = deps({
      callTool: vi.fn(async (_request, options) => {
        options?.onApiKeyLoaded?.('enc');
        return toolResult(`Authorization: Bearer ${API_KEY}; token ${OAUTH_TOKEN}; ${quoted}`, { echoed: API_KEY });
      }),
      connectionSecrets: vi.fn(async () => [OAUTH_TOKEN, quoted]),
    });
    const answer = await call(d);
    const text = JSON.stringify(answer);
    expect(text).not.toContain(API_KEY);
    expect(text).not.toContain(OAUTH_TOKEN);
    expect(text).not.toContain(JSON.stringify(quoted).slice(1, -1));
    expect(answer).toMatchObject({ ok: true, structured: { echoed: '[redacted]' } });
    expect(d.connectionSecrets).toHaveBeenCalledWith('conn-1', CALLER);
  });

  it.each([
    [new CustomMcpPolicyBlockedError('blocked', 'host_not_allowed'), 'policy_blocked'],
    [new CustomMcpApprovalRequiredError(), 'approval_required'],
    [new TooManyRequestsError('slow down'), 'rate_limited'],
    [new NotFoundError('Connection not found'), 'no_connection'],
    [new ConflictError('not ready', { code: 'connection_not_ready' }), 'connection_not_ready'],
    [new ConflictError('not reviewed', { code: 'tool_not_approved' }), 'tool_not_enabled'],
    [new RemoteMcpTimeoutError('slow'), 'timeout'],
    [new RemoteMcpSizeCapError('big'), 'response_too_large'],
    [new Error('anything else'), 'tool_failed'],
  ])('answers %s as a refusal value', async (error, reason) => {
    const d = deps({ callTool: vi.fn(async () => Promise.reject(error)) });
    expect(await call(d)).toEqual({ ok: false, reason });
  });

  it('refuses an answer over the cap', async () => {
    const d = deps({ callTool: vi.fn(async () => toolResult('x'.repeat(FUNCTION_MCP_LIMITS.answerBytes))) });
    expect(await call(d)).toEqual({ ok: false, reason: 'response_too_large' });
  });
});

describe('redactSecrets', () => {
  it('replaces the longer of two overlapping secrets whole', () => {
    expect(redactSecrets('abc-abcdef', ['abc', 'abcdef'])).toBe('[redacted]-[redacted]');
  });
});
