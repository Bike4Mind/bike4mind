import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HTTPError, MEDIA_GENERATION_TOOL_NAMES } from '@bike4mind/common';

const m = vi.hoisted(() => ({
  createConfirmation: vi.fn(),
  findSession: vi.fn(),
  keyExists: vi.fn(),
  start: vi.fn(),
  resolveRunOrg: vi.fn(),
  assertOutboundActionAllowed: vi.fn(),
}));

vi.mock('@bike4mind/database/models/content/McpConfirmationModel', () => ({
  mcpConfirmationRepository: { create: m.createConfirmation },
}));
vi.mock('@bike4mind/database/models/auth/SessionModel', () => ({
  sessionRepository: { findByIdAndUserId: m.findSession },
}));
vi.mock('@bike4mind/database/models/auth/UserApiKeyModel', () => ({ UserApiKey: { exists: m.keyExists } }));
vi.mock('./publishedPageUrl', () => ({ absolutePublishUrl: (path: string) => `https://app.test${path}` }));
vi.mock('@server/auth/assertOutboundActionAllowed', () => ({
  assertOutboundActionAllowed: m.assertOutboundActionAllowed,
}));
vi.mock('@server/utils/startAgentExecution', () => ({
  startAgentExecution: m.start,
  resolveRunOrg: m.resolveRunOrg,
  CONFIDENCE_OVERRIDES_FORBIDDEN: {
    ok: false,
    reason: 'confidence_overrides_forbidden',
    message: 'Only an admin can set confidence overrides',
  },
}));

import {
  CONNECTOR_AGENT_RUN_REFUSED,
  MCP_APPROVABLE_AGENT_TOOLS,
  mcpAgentRunToolPolicy,
  replayAgentRunConfirmation,
  requestAgentRunConfirmation,
} from './agentRunConfirmation';

const KEY = '64b7f0c2a1b2c3d4e5f60718';
const SESSION = '74b7f0c2a1b2c3d4e5f60719';
const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() } as never;
const keyRequest = (scopes: string[]) => ({ apiKeyInfo: { keyId: KEY, scopes, explicitScopeOnly: true } }) as never;
const body = (over: Record<string, unknown> = {}) =>
  ({ session_id: SESSION, message: 'go', tools: ['web_fetch', 'math_evaluate'], ...over }) as never;

beforeEach(() => {
  vi.clearAllMocks();
  m.keyExists.mockResolvedValue({ _id: KEY });
  m.findSession.mockResolvedValue({ id: SESSION });
  m.createConfirmation.mockResolvedValue({ _id: 'conf-1', expiresAt: new Date('2026-12-16T01:00:00Z') });
  m.start.mockResolvedValue({ ok: true, executionId: 'run-1' });
  m.resolveRunOrg.mockResolvedValue({ ok: true, organizationId: undefined });
  m.assertOutboundActionAllowed.mockResolvedValue(undefined);
});

describe('mcpAgentRunToolPolicy', () => {
  it('denies every outbound tool, delegation and media unless approved, and asks only for the named ones', () => {
    const policy = mcpAgentRunToolPolicy(keyRequest(['ai:chat']), ['web_fetch', 'math_evaluate']);
    expect(policy.refused).toEqual([]);
    expect(policy.needsApproval).toEqual(['web_fetch']);
    expect(policy.deniedTools).toEqual(
      expect.arrayContaining(['delegate_to_agent', ...MEDIA_GENERATION_TOOL_NAMES, ...MCP_APPROVABLE_AGENT_TOOLS])
    );
    expect(MCP_APPROVABLE_AGENT_TOOLS).not.toContain('delegate_to_agent');
  });

  it('allows only the approved tool that the run also names', () => {
    const policy = mcpAgentRunToolPolicy(keyRequest(['ai:chat']), ['web_fetch'], ['web_fetch', 'web_search']);
    expect(policy.needsApproval).toEqual([]);
    expect(policy.deniedTools).not.toContain('web_fetch');
    expect(policy.deniedTools).toContain('web_search');
  });

  it('refuses delegation always and media without ai:generate', () => {
    const media = MEDIA_GENERATION_TOOL_NAMES[0];
    expect(mcpAgentRunToolPolicy(keyRequest(['ai:chat']), ['delegate_to_agent', media]).refused).toEqual([
      'delegate_to_agent',
      media,
    ]);
    const generating = mcpAgentRunToolPolicy(keyRequest(['ai:chat', 'ai:generate']), [media]);
    expect(generating.refused).toEqual([]);
    expect(generating.deniedTools).not.toContain(media);
  });
});

describe('requestAgentRunConfirmation', () => {
  const request = (over: Record<string, unknown> = {}) =>
    requestAgentRunConfirmation({
      user: { id: 'owner-1', isAdmin: false, emailVerified: true, lastCreditsPurchasedAt: null },
      apiKeyInfo: { keyId: KEY, scopes: ['ai:chat'] },
      body: body(),
      model: 'model-1',
      outboundTools: ['web_fetch'],
      logger,
      ...over,
    });

  it('freezes the run and throws the 202 needs_confirmation', async () => {
    const thrown = await request().catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(HTTPError);
    expect((thrown as HTTPError).statusCode).toBe(202);
    expect((thrown as HTTPError).additionalInfo).toMatchObject({
      status: 'needs_confirmation',
      confirmation_id: 'conf-1',
      confirm_url: 'https://app.test/confirm/agent-action/conf-1',
    });
    expect(m.createConfirmation).toHaveBeenCalledWith({
      userId: 'owner-1',
      credentialKeyId: KEY,
      operation: 'startAgentExecution',
      publicId: null,
      frozen: { params: { body: body(), model: 'model-1', approvedTools: ['web_fetch'] } },
      summary: { title: 'web_fetch', to: 'private' },
    });
  });

  it('freezes the client the run was asked for from, without returning it', async () => {
    const thrown = await request({ client: 'mcp' }).catch((e: unknown) => e);
    expect(m.createConfirmation.mock.calls[0][0].frozen.params).toStrictEqual({
      body: body(),
      model: 'model-1',
      approvedTools: ['web_fetch'],
      client: 'mcp',
    });
    expect((thrown as HTTPError).additionalInfo).not.toHaveProperty('client');
  });

  it('refuses a connector, whose key id is no UserApiKey', async () => {
    m.keyExists.mockResolvedValue(null);
    await expect(request()).rejects.toMatchObject({ statusCode: 403, message: CONNECTOR_AGENT_RUN_REFUSED });
    await expect(request({ apiKeyInfo: { keyId: 'grant-1', scopes: ['ai:chat'] } })).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(m.createConfirmation).not.toHaveBeenCalled();
    expect(m.assertOutboundActionAllowed).not.toHaveBeenCalled();
  });

  it('answers 404 for a notebook the owner does not own', async () => {
    m.findSession.mockResolvedValue(null);
    await expect(request()).rejects.toMatchObject({ statusCode: 404 });
    expect(m.createConfirmation).not.toHaveBeenCalled();
  });

  it('refuses confidence overrides from a key without the admin scope, parking nothing', async () => {
    await expect(request({ body: body({ confidence_overrides: { web_fetch: 0.9 } }) })).rejects.toMatchObject({
      statusCode: 403,
      message: 'Only an admin can set confidence overrides',
    });
    expect(m.createConfirmation).not.toHaveBeenCalled();
  });

  it.each([
    ['org_tool_not_allowed', 'Tools not allowed by your organization: web_fetch'],
    ['billing_organization_mismatch', 'This key bills another organization'],
  ])('refuses a run its org would refuse at start (%s), parking nothing', async (reason, message) => {
    m.resolveRunOrg.mockResolvedValue({ ok: false, reason, message });
    await expect(request({ body: body({ organization_id: 'org-1' }) })).rejects.toMatchObject({
      statusCode: 403,
      message,
    });
    expect(m.resolveRunOrg).toHaveBeenCalledWith(
      {
        userId: 'owner-1',
        apiKeyInfo: { keyId: KEY, scopes: ['ai:chat'] },
        organizationId: 'org-1',
        enabledTools: ['web_fetch', 'math_evaluate'],
      },
      logger
    );
    expect(m.createConfirmation).not.toHaveBeenCalled();
  });
});

describe('replayAgentRunConfirmation', () => {
  const unpaidAccountLimits = { requestsPerMinute: 5, requestsPerDay: 50, tokensPerMinute: 0, maxConcurrent: 1 };
  const apiKeyInfo = { keyId: KEY, scopes: ['ai:chat'], ownerUntrusted: true, unpaidAccountLimits } as never;
  const frozen = { body: body(), model: 'model-1', approvedTools: ['web_fetch'] };

  it('starts the run with only the approved outbound tool allowed, isolated from user integrations', async () => {
    const result = await replayAgentRunConfirmation('owner-1', frozen, apiKeyInfo, logger);
    expect(result).toEqual({ execution_id: 'run-1', session_id: SESSION });
    const input = m.start.mock.calls[0][0];
    expect(input).toMatchObject({
      userId: 'owner-1',
      sessionId: SESSION,
      model: 'model-1',
      enabledTools: ['web_fetch', 'math_evaluate'],
      disableUserIntegrations: true,
      apiKeyInfo: {
        keyId: KEY,
        scopes: ['ai:chat'],
        explicitScopeOnly: true,
        ownerUntrusted: true,
        unpaidAccountLimits,
      },
    });
    expect(input.deniedTools).not.toContain('web_fetch');
    expect(input.deniedTools).toEqual(expect.arrayContaining(['web_search', 'delegate_to_agent']));
  });

  it('starts the run under the frozen client', async () => {
    const result = await replayAgentRunConfirmation('owner-1', { ...frozen, client: 'mcp' }, apiKeyInfo, logger);
    expect(m.start.mock.calls[0][0]).toMatchObject({ client: 'mcp' });
    expect(result).toEqual({ execution_id: 'run-1', session_id: SESSION });
  });

  it('omits the client for a run frozen without one', async () => {
    await replayAgentRunConfirmation('owner-1', frozen, apiKeyInfo, logger);
    expect(m.start.mock.calls[0][0]).not.toHaveProperty('client');
  });

  it('maps a refused start onto its HTTP error', async () => {
    m.start.mockResolvedValue({ ok: false, reason: 'concurrent_limit', message: 'Too many agent runs' });
    await expect(replayAgentRunConfirmation('owner-1', frozen, apiKeyInfo, logger)).rejects.toMatchObject({
      statusCode: 409,
      message: 'Too many agent runs',
    });
  });

  it('re-checks files:read for attached files', async () => {
    const withFiles = { ...frozen, body: body({ file_ids: ['f1'] }) };
    await expect(replayAgentRunConfirmation('owner-1', withFiles, apiKeyInfo, logger)).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(m.start).not.toHaveBeenCalled();
  });
});
