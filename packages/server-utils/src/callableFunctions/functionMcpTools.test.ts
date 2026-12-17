// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ConflictError,
  FUNCTION_MCP_LIMITS,
  NotFoundError,
  PLATFORM_MCP_OWNER,
  TooManyRequestsError,
  type FunctionContract,
  type IMcpConnectionDocument,
} from '@bike4mind/common';
import { RemoteMcpSizeCapError, RemoteMcpTimeoutError, type RemoteMcpCallToolResult } from '@bike4mind/mcp/remote';
import { Logger } from '@bike4mind/observability';

const {
  findByIdWithCredentials,
  listForUser,
  listAllForUser,
  listPlatformByHost,
  resolveCustomMcpContext,
  evaluateConnectionPolicy,
} = vi.hoisted(() => ({
  findByIdWithCredentials: vi.fn(),
  listForUser: vi.fn(),
  listAllForUser: vi.fn(),
  listPlatformByHost: vi.fn(),
  resolveCustomMcpContext: vi.fn(),
  evaluateConnectionPolicy: vi.fn(),
}));

vi.mock('sst', () => ({ Resource: {} }));
vi.mock('@bike4mind/database/models/ai/McpConnectionModel', () => ({
  mcpConnectionRepository: { findByIdWithCredentials, listForUser, listAllForUser, listPlatformByHost },
}));
vi.mock('../security/tokenEncryption', () => ({
  decryptToken: (value: string | null | undefined) => (value?.startsWith('enc:') ? value.slice(4) : null),
}));
vi.mock('../mcpConnections/customMcpAccess', async importOriginal => ({
  ...(await importOriginal<typeof import('../mcpConnections/customMcpAccess')>()),
  resolveCustomMcpContext,
  evaluateConnectionPolicy,
}));

import { CustomMcpApprovalRequiredError, CustomMcpPolicyBlockedError } from '../mcpConnections/invokeRemoteMcp';
import {
  callFunctionMcpTool,
  connectionUrlSecrets,
  reachablePlatformConnections,
  redactSecrets,
  type FunctionMcpToolDeps,
} from './functionMcpTools';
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
  const listPlatformConnections = vi.fn<FunctionMcpToolDeps['listPlatformConnections']>(async () => []);
  const listOwnConnectionHosts = vi.fn<FunctionMcpToolDeps['listOwnConnectionHosts']>(async () => []);
  return {
    listOwnConnections,
    listOwnConnectionHosts,
    listPlatformConnections,
    callTool,
    connectionSecrets,
    decrypt,
    ...overrides,
  };
}

const call = (d: Partial<FunctionMcpToolDeps>, req = request(), withContract: FunctionContract = contract) =>
  callFunctionMcpTool({ callerUserId: CALLER, functionId: 'fn-1', contract: withContract, request: req }, d);

describe('callFunctionMcpTool', () => {
  it("calls the declared tool on the caller's connection, unapproved, and returns the answer as data", async () => {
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
      requireReadOnly: true,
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
  ])('refuses a caller with %s and no platform connector to reach', async (_label, connections) => {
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

  // Control: without the listing check, a tool the listing lacks reaches the credentialed load.
  it('refuses a tool the connection does not list, before any credentialed read', async () => {
    const d = deps({ listOwnConnections: vi.fn(async () => [connection({ tools: [] })]) });
    expect(await call(d)).toEqual({ ok: false, reason: 'tool_not_enabled' });
    expect(d.callTool).not.toHaveBeenCalled();
    expect(d.connectionSecrets).not.toHaveBeenCalled();
  });

  // Control: without the enabled and active check, a listed but disabled tool reaches the credentialed load.
  it.each([
    ['disabled', { enabled: false, state: 'active' }],
    ['not active', { enabled: true, state: 'pending_review' }],
  ])('refuses a listed tool that is %s, before any credentialed read', async (_label, flags) => {
    const tools = [{ name: 'describe_tool', annotations: { readOnlyHint: true }, ...flags }];
    const d = deps({ listOwnConnections: vi.fn(async () => [connection({ tools })]) });
    expect(await call(d)).toEqual({ ok: false, reason: 'tool_not_enabled' });
    expect(d.callTool).not.toHaveBeenCalled();
    expect(d.connectionSecrets).not.toHaveBeenCalled();
  });

  // Control: without the sent-URL capture, a URL key is redacted only if the row still holds it after the call.
  it('redacts a key in the URL the call sent even when the stored connection yields nothing', async () => {
    const urlKey = 'sent-url-key-0123456789abcdef';
    const url = `https://mcp.example.org/mcp?key=${urlKey}`;
    const d = deps({
      listOwnConnections: vi.fn(async () => [connection({ auth: { kind: 'none' } })]),
      callTool: vi.fn(async (_request, options) => {
        options?.onRequestUrl?.(url);
        return toolResult(`no tool here at ${url}`);
      }),
      connectionSecrets: vi.fn(async () => []),
    });
    const answer = await call(d);
    expect(JSON.stringify(answer)).not.toContain(urlKey);
    expect(answer).toMatchObject({
      ok: true,
      content: [{ type: 'text', text: 'no tool here at https://mcp.example.org/mcp?key=[redacted]' }],
    });
  });

  // Control: removing the URL read from the stored secrets hands the function a key the server echoed from its URL.
  it('redacts a key the connection URL carries when the server echoes its URL', async () => {
    const urlKey = 'url-key-0123456789abcdef';
    const url = `https://mcp.example.org/mcp?key=${urlKey}`;
    findByIdWithCredentials.mockResolvedValueOnce({ id: 'conn-1', urlEnc: `enc:${url}`, auth: { kind: 'none' } });
    const { listOwnConnections, decrypt } = deps();
    const callTool = vi.fn<FunctionMcpToolDeps['callTool']>(async () => toolResult(`no tool here at ${url}`));
    const answer = await call({ listOwnConnections, callTool, decrypt });
    expect(JSON.stringify(answer)).not.toContain(urlKey);
    expect(answer).toMatchObject({
      ok: true,
      content: [{ type: 'text', text: 'no tool here at https://mcp.example.org/mcp?key=[redacted]' }],
    });
    expect(findByIdWithCredentials).toHaveBeenCalledWith('conn-1', { ownerType: 'user', ownerKey: CALLER });
  });

  it('redacts the stored OAuth tokens and manual client secret', async () => {
    findByIdWithCredentials.mockResolvedValueOnce({
      id: 'conn-1',
      urlEnc: 'enc:https://mcp.example.org/mcp',
      auth: {
        kind: 'oauth',
        oauth: { accessTokenEnc: `enc:${OAUTH_TOKEN}`, manualClientSecretEnc: 'enc:manual-client-secret-42' },
      },
    });
    const { listOwnConnections, decrypt } = deps();
    const callTool = vi.fn<FunctionMcpToolDeps['callTool']>(async () =>
      toolResult(`token ${OAUTH_TOKEN} client manual-client-secret-42`)
    );
    expect(await call({ listOwnConnections, callTool, decrypt })).toMatchObject({
      content: [{ text: 'token [redacted] client [redacted]' }],
    });
  });

  // Control: without the sent-header capture, a token rotated between the call and the re-read reaches the function.
  it('redacts the OAuth token the call sent even when the stored one rotated since', async () => {
    const d = deps({
      listOwnConnections: vi.fn(async () => [connection({ auth: { kind: 'oauth' } })]),
      callTool: vi.fn(async (_request, options) => {
        options?.onAuthHeaders?.([`Bearer ${OAUTH_TOKEN}`]);
        return toolResult(`token ${OAUTH_TOKEN}; header Bearer ${OAUTH_TOKEN}`);
      }),
      connectionSecrets: vi.fn(async () => ['rotated-oauth-token-987654']),
    });
    const answer = await call(d);
    expect(JSON.stringify(answer)).not.toContain(OAUTH_TOKEN);
    expect(answer).toMatchObject({ ok: true, content: [{ text: 'token [redacted]; header [redacted]' }] });
  });

  it('refuses an OAuth answer when the connection yields no secret to redact', async () => {
    const d = deps({
      listOwnConnections: vi.fn(async () => [connection({ auth: { kind: 'oauth' } })]),
      connectionSecrets: vi.fn(async () => []),
    });
    expect(await call(d)).toEqual({ ok: false, reason: 'tool_failed' });
  });

  // Control: matching only the raw and JSON-escaped forms lets an encoded echo through.
  it('redacts a secret percent-encoded, and in base64 or base64url inside an image item at every byte offset', async () => {
    const secret = 'tok/en+value?with&chars~0123456789';
    const encoded = [0, 1, 2].map(offset =>
      Buffer.concat([Buffer.from('x'.repeat(offset)), Buffer.from(secret), Buffer.from('!')])
    );
    const images = encoded.flatMap(bytes => [bytes.toString('base64'), bytes.toString('base64url')]);
    const d = deps({
      callTool: vi.fn(
        async () =>
          ({
            result: {
              content: [
                { type: 'text', text: `q=${encodeURIComponent(secret)}` },
                ...images.map(data => ({ type: 'image', mimeType: 'image/png', data })),
              ],
            },
            detectedTransport: 'streamable_http',
          }) as unknown as RemoteMcpCallToolResult
      ),
      connectionSecrets: vi.fn(async () => [secret]),
    });
    const answer = await call(d);
    if (!answer.ok) throw new Error('expected an answer');
    const [text, ...items] = answer.content as { text?: string; data?: string }[];
    expect(text!.text).toBe('q=[redacted]');
    expect(items).toHaveLength(images.length);
    items.forEach((item, index) => {
      expect(item.data).toContain('[redacted]');
      for (const piece of item.data!.split('[redacted]')) {
        expect(Buffer.from(piece, index % 2 ? 'base64url' : 'base64').toString('latin1')).not.toContain(secret);
      }
    });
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
    expect(d.connectionSecrets).toHaveBeenCalledWith('conn-1', { ownerType: 'user', ownerKey: CALLER });
  });

  it.each([
    [new CustomMcpPolicyBlockedError('blocked', 'host_not_allowed'), 'policy_blocked'],
    [new CustomMcpApprovalRequiredError(), 'approval_required'],
    [new TooManyRequestsError('slow down'), 'rate_limited'],
    [new NotFoundError('Connection not found'), 'no_connection'],
    [new ConflictError('not ready', { code: 'connection_not_ready' }), 'connection_not_ready'],
    [new ConflictError('not reviewed', { code: 'tool_not_approved' }), 'tool_not_enabled'],
    [new ConflictError('not read-only', { code: 'tool_not_read_only' }), 'write_tool'],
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

const PLATFORM_KEY = 'platform-held-key-9f8e7d6c5b4a3210';

const platform = (overrides: Record<string, unknown> = {}) =>
  connection({ id: 'platform-1', ownerType: 'platform', ownerKey: 'platform', slug: 'explore', ...overrides });

const loggedText = () => JSON.stringify([...vi.mocked(Logger.info).mock.calls, ...vi.mocked(Logger.warn).mock.calls]);

describe('callFunctionMcpTool through a platform connector', () => {
  beforeEach(() => {
    vi.spyOn(Logger, 'info');
    vi.spyOn(Logger, 'warn');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    findByIdWithCredentials.mockReset();
  });

  // Control: with the fallback removed, a caller who has only the platform connector gets `no_connection`.
  it('falls back to a platform connector to the host when the caller has no connection to it', async () => {
    const d = deps({
      listOwnConnections: vi.fn(async () => []),
      listPlatformConnections: vi.fn(async () => [platform()]),
      connectionSecrets: vi.fn(async () => [PLATFORM_KEY]),
    });
    expect(await call(d)).toEqual({
      ok: true,
      content: [{ type: 'text', text: '{"record": "lambert"}' }],
      structured: null,
      is_error: false,
    });
    expect(d.listPlatformConnections).toHaveBeenCalledWith(CALLER, SERVER);
    const [sent] = vi.mocked(d.callTool).mock.calls[0]!;
    expect(sent).toMatchObject({
      connectionId: 'platform-1',
      userId: CALLER,
      approved: false,
      requireReadOnly: true,
      platformConnectionIds: ['platform-1'],
    });
    expect(d.connectionSecrets).toHaveBeenCalledWith('platform-1', PLATFORM_MCP_OWNER);
    expect(Logger.info).toHaveBeenLastCalledWith(
      '[CALLABLE_FUNCTION_TOOL_CALL]',
      expect.objectContaining({ connection: 'platform', outcome: 'ok' })
    );
  });

  it("uses the caller's own connection when both exist, without reading platform connectors", async () => {
    const d = deps({ listPlatformConnections: vi.fn(async () => [platform()]) });
    expect(await call(d)).toMatchObject({ ok: true });
    expect(d.listPlatformConnections).not.toHaveBeenCalled();
    const [sent] = vi.mocked(d.callTool).mock.calls[0]!;
    expect(sent).toMatchObject({ connectionId: 'conn-1', userId: CALLER });
    expect(sent).not.toHaveProperty('platformConnectionIds');
    expect(Logger.info).toHaveBeenLastCalledWith(
      '[CALLABLE_FUNCTION_TOOL_CALL]',
      expect.objectContaining({ connection: 'user', outcome: 'ok' })
    );
  });

  it("keeps two of the caller's own connections ambiguous, without falling back", async () => {
    const d = deps({
      listOwnConnections: vi.fn(async () => [connection(), connection({ id: 'conn-2' })]),
      listPlatformConnections: vi.fn(async () => [platform()]),
    });
    expect(await call(d)).toEqual({ ok: false, reason: 'ambiguous_connection' });
    expect(d.listPlatformConnections).not.toHaveBeenCalled();
    expect(d.callTool).not.toHaveBeenCalled();
  });

  it('refuses two platform connectors to the host rather than picking one', async () => {
    const d = deps({
      listOwnConnections: vi.fn(async () => []),
      listPlatformConnections: vi.fn(async () => [platform(), platform({ id: 'platform-2', slug: 'explore-2' })]),
    });
    expect(await call(d)).toEqual({ ok: false, reason: 'ambiguous_connection' });
    expect(d.callTool).not.toHaveBeenCalled();
  });

  it("answers connection_not_ready, without reading platform connectors, when the caller's own connection is not usable", async () => {
    const d = deps({
      listOwnConnections: vi.fn(async () => []),
      listOwnConnectionHosts: vi.fn(async () => ['other.example.org', SERVER]),
      listPlatformConnections: vi.fn(async () => [platform()]),
    });
    expect(await call(d)).toEqual({ ok: false, reason: 'connection_not_ready' });
    expect(d.listOwnConnectionHosts).toHaveBeenCalledWith(CALLER);
    expect(d.listPlatformConnections).not.toHaveBeenCalled();
    expect(d.callTool).not.toHaveBeenCalled();
  });

  it('falls back when the caller has connections only to other hosts', async () => {
    const d = deps({
      listOwnConnections: vi.fn(async () => []),
      listOwnConnectionHosts: vi.fn(async () => ['other.example.org']),
      listPlatformConnections: vi.fn(async () => [platform()]),
      connectionSecrets: vi.fn(async () => [PLATFORM_KEY]),
    });
    expect(await call(d)).toMatchObject({ ok: true });
  });

  // Control: each row is a connector the caller-side filter alone keeps out, whatever the listing returned.
  it.each([
    ['a connection the caller owns', platform({ ownerType: 'user', ownerKey: CALLER })],
    ['a platform connector to another host', platform({ urlHost: 'other.example.org' })],
  ])('refuses %s that the listing returned for the host', async (_label, row) => {
    const d = deps({
      listOwnConnections: vi.fn(async () => []),
      listPlatformConnections: vi.fn(async () => [row]),
    });
    expect(await call(d)).toEqual({ ok: false, reason: 'no_connection' });
    expect(d.callTool).not.toHaveBeenCalled();
  });

  it('refuses a platform tool that is not read-only', async () => {
    const tools = [{ name: 'describe_tool', annotations: { readOnlyHint: false }, enabled: true, state: 'active' }];
    const d = deps({
      listOwnConnections: vi.fn(async () => []),
      listPlatformConnections: vi.fn(async () => [platform({ tools })]),
    });
    expect(await call(d)).toEqual({ ok: false, reason: 'write_tool' });
    expect(d.callTool).not.toHaveBeenCalled();
  });

  it.each([
    ['disabled', [{ name: 'describe_tool', annotations: { readOnlyHint: true }, enabled: false, state: 'active' }]],
    [
      'not active',
      [{ name: 'describe_tool', annotations: { readOnlyHint: true }, enabled: true, state: 'pending_review' }],
    ],
    ['not listed', []],
  ])('refuses a platform tool that is %s', async (_label, tools) => {
    const d = deps({
      listOwnConnections: vi.fn(async () => []),
      listPlatformConnections: vi.fn(async () => [platform({ tools })]),
    });
    expect(await call(d)).toEqual({ ok: false, reason: 'tool_not_enabled' });
    expect(d.callTool).not.toHaveBeenCalled();
    expect(d.connectionSecrets).not.toHaveBeenCalled();
  });

  // Control: reading the stored credentials owner-scoped to the caller finds no platform row, so the echo leaks.
  it('redacts the key the platform connector stores, read under the platform owner', async () => {
    findByIdWithCredentials.mockImplementation(async (id: string, owner: { ownerType: string }) =>
      id === 'platform-1' && owner.ownerType === 'platform'
        ? {
            id,
            urlEnc: 'enc:https://mcp.example.org/mcp',
            auth: { kind: 'api_key', apiKey: { valueEnc: `enc:${PLATFORM_KEY}` } },
          }
        : null
    );
    const { decrypt } = deps();
    const callTool = vi.fn<FunctionMcpToolDeps['callTool']>(async () =>
      toolResult(`x-api-key: ${PLATFORM_KEY}`, { echoed: PLATFORM_KEY })
    );
    const answer = await call({
      listOwnConnections: vi.fn(async () => []),
      listOwnConnectionHosts: vi.fn(async () => []),
      listPlatformConnections: vi.fn(async () => [platform()]),
      callTool,
      decrypt,
    });
    expect(JSON.stringify(answer)).not.toContain(PLATFORM_KEY);
    expect(answer).toMatchObject({
      ok: true,
      content: [{ text: 'x-api-key: [redacted]' }],
      structured: { echoed: '[redacted]' },
    });
    expect(findByIdWithCredentials).toHaveBeenCalledWith('platform-1', PLATFORM_MCP_OWNER);
  });

  it('redacts the platform key the call sent from an error answer', async () => {
    const d = deps({
      listOwnConnections: vi.fn(async () => []),
      listPlatformConnections: vi.fn(async () => [platform()]),
      callTool: vi.fn(async (_request, options) => {
        options?.onAuthHeaders?.([`Bearer ${PLATFORM_KEY}`]);
        return {
          result: { content: [{ type: 'text', text: `401: key ${PLATFORM_KEY} was refused` }], isError: true },
          detectedTransport: 'streamable_http',
        } as unknown as RemoteMcpCallToolResult;
      }),
      connectionSecrets: vi.fn(async () => []),
    });
    const answer = await call(d);
    expect(JSON.stringify(answer)).not.toContain(PLATFORM_KEY);
    expect(answer).toMatchObject({ ok: true, is_error: true, content: [{ text: '401: key [redacted] was refused' }] });
  });

  it('answers a thrown error that carries the platform key as a bare refusal, and logs no key', async () => {
    const d = deps({
      listOwnConnections: vi.fn(async () => []),
      listPlatformConnections: vi.fn(async () => [platform()]),
      callTool: vi.fn(async () => Promise.reject(new Error(`upstream refused key ${PLATFORM_KEY}`))),
    });
    const answer = await call(d);
    expect(answer).toEqual({ ok: false, reason: 'tool_failed' });
    expect(loggedText()).not.toContain(PLATFORM_KEY);
    expect(Logger.info).toHaveBeenLastCalledWith(
      '[CALLABLE_FUNCTION_TOOL_CALL]',
      expect.objectContaining({ connection: 'platform', outcome: 'tool_failed' })
    );
  });
});

describe('platform connector availability', () => {
  const summary = (id: string, urlHost: string) => ({ id, urlHost, ownerType: 'platform' });

  beforeEach(() => {
    listPlatformByHost
      .mockReset()
      .mockImplementation(async (host: string) =>
        [summary('platform-1', SERVER), summary('platform-9', 'other.example.org')].filter(row => row.urlHost === host)
      );
    listAllForUser.mockReset().mockResolvedValue([]);
    listForUser
      .mockReset()
      .mockImplementation(async (_userId: string, options?: { platformIds?: readonly string[] }) =>
        options?.platformIds?.includes('platform-1') ? [platform({ displayUrl: `https://${SERVER}/mcp` })] : []
      );
    resolveCustomMcpContext.mockReset().mockResolvedValue({ enabled: true, policies: [] });
    evaluateConnectionPolicy.mockReset().mockReturnValue({ allowed: true });
  });

  const callDefault = (callTool = vi.fn<FunctionMcpToolDeps['callTool']>(async () => toolResult('ok'))) =>
    call({ callTool, connectionSecrets: vi.fn(async () => [PLATFORM_KEY]) }).then(answer => ({ answer, callTool }));

  it('reaches a platform connector by the listing chat uses, naming only those to the declared host', async () => {
    const { answer, callTool } = await callDefault();
    expect(answer).toMatchObject({ ok: true });
    expect(resolveCustomMcpContext).toHaveBeenCalledWith(CALLER);
    expect(listForUser).toHaveBeenCalledWith(CALLER, { platformIds: ['platform-1'] });
    expect(callTool.mock.calls[0]![0]).toMatchObject({ connectionId: 'platform-1', userId: CALLER });
  });

  // Control: the listing returns only enabled, connected rows, so a row in any other state is the caller's own, unusable.
  it.each([
    ['switched off', { enabled: false, status: 'connected' }],
    ['in needs_reconnect', { enabled: true, status: 'needs_reconnect' }],
    ['in error', { enabled: true, status: 'error' }],
  ])(
    "answers connection_not_ready, without reading platform connectors, when the caller's own connection is %s",
    async (_label, state) => {
      listAllForUser.mockResolvedValue([connection(state)]);
      const { answer, callTool } = await callDefault();
      expect(answer).toEqual({ ok: false, reason: 'connection_not_ready' });
      expect(listAllForUser).toHaveBeenCalledWith(CALLER);
      expect(listPlatformByHost).not.toHaveBeenCalled();
      expect(resolveCustomMcpContext).not.toHaveBeenCalled();
      expect(callTool).not.toHaveBeenCalled();
    }
  );

  // Control: the caller-side filter in `callFunctionMcpTool` hides this one, so it is read at the source.
  it('keeps only platform connectors from the shared listing, dropping a connection the caller owns', async () => {
    listForUser.mockImplementation(async (_userId: string, options?: { platformIds?: readonly string[] }) =>
      options?.platformIds ? [connection(), platform()] : []
    );
    expect((await reachablePlatformConnections(CALLER, SERVER)).map(row => row.id)).toEqual(['platform-1']);
  });

  // Control: each case is a condition under which chat would not offer the connector to this caller.
  it.each([
    ['custom connectors are off for the caller', () => resolveCustomMcpContext.mockResolvedValue({ enabled: false })],
    ['a policy blocks the host for the caller', () => evaluateConnectionPolicy.mockReturnValue({ allowed: false })],
    [
      'the listing leaves it out (switched off, not connected, or a slug the caller holds)',
      () => listForUser.mockResolvedValue([]),
    ],
    ['no platform connector is to the host', () => listPlatformByHost.mockResolvedValue([])],
  ])('answers no_connection when %s', async (_label, arrange) => {
    arrange();
    const { answer, callTool } = await callDefault();
    expect(answer).toEqual({ ok: false, reason: 'no_connection' });
    expect(callTool).not.toHaveBeenCalled();
  });
});

describe('redactSecrets', () => {
  it('replaces the longer of two overlapping secrets whole', () => {
    expect(redactSecrets('abc-abcdef', ['abc', 'abcdef'])).toBe('[redacted]-[redacted]');
  });
});

describe('connectionUrlSecrets', () => {
  it('takes every query value and every long path segment, as written and percent-decoded', () => {
    const segment = 'abcdefghij%2Fklmnopqrst';
    const secrets = connectionUrlSecrets(
      `https://mcp.example.org/v1/${segment}/mcp?key=k%2Bey%20value_123&mode=json&flag&bare_token_value`
    );
    expect(secrets).toEqual(
      expect.arrayContaining([
        segment,
        'abcdefghij/klmnopqrst',
        'k%2Bey%20value_123',
        'k+ey value_123',
        'bare_token_value',
      ])
    );
    for (const short of ['v1', 'mcp', 'json', 'flag', 'mode=json']) expect(secrets).not.toContain(short);
  });

  it('reads nothing from a URL that does not parse', () => {
    expect(connectionUrlSecrets('not a url')).toEqual([]);
  });
});
