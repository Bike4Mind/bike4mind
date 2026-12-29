// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Handler = (req: unknown, res: unknown) => Promise<unknown>;

const {
  captured,
  mockAdmitRequestCompletion,
  mockStartAgentExecution,
  mockResolveDefaultChatModel,
  mockResolveCallerDefaultModel,
  mockAssertOutboundActionAllowed,
} = vi.hoisted(() => ({
  mockResolveDefaultChatModel: vi.fn(),
  mockResolveCallerDefaultModel: vi.fn(async (model: string) => model),
  captured: {} as { handler?: Handler },
  mockAdmitRequestCompletion: vi.fn(),
  mockStartAgentExecution: vi.fn(),
  mockAssertOutboundActionAllowed: vi.fn(),
}));
const db = vi.hoisted(() => ({ create: vi.fn(), findSession: vi.fn(), keyExists: vi.fn() }));

vi.mock('@server/middlewares/defineNextRoute', () => ({
  nextRouteForContract: () => ({
    post: (handler: Handler) => {
      captured.handler = handler;
      return handler;
    },
  }),
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({ rateLimit: () => 'limiter' }));
vi.mock('@bike4mind/server-utils/utils/userRateTier', () => ({ resolveUserRateLimitPerMin: vi.fn() }));
vi.mock('@bike4mind/server-utils/utils/chatCompletionDefaults', () => ({
  isChatModelUsable: vi.fn(),
  resolveDefaultChatModel: (...a: unknown[]) => mockResolveDefaultChatModel(...a),
}));
vi.mock('@server/utils/callerModelList', () => ({
  resolveCallerDefaultModel: (...a: unknown[]) => mockResolveCallerDefaultModel(...a),
}));
vi.mock('@bike4mind/utils', () => ({ getSettingsMap: async () => ({}), getSettingsValue: () => 'claude-opus-5' }));
vi.mock('@bike4mind/database', () => ({ adminSettingsRepository: {} }));
vi.mock('@bike4mind/server-utils/auth/assertAiAccessAllowed', () => ({ assertAiAccessAllowed: vi.fn() }));
vi.mock('@server/auth/assertOutboundActionAllowed', () => ({
  assertOutboundActionAllowed: mockAssertOutboundActionAllowed,
}));
vi.mock('@server/utils/startAgentExecution', () => ({
  startAgentExecution: (...a: unknown[]) => mockStartAgentExecution(...a),
  resolveRunOrg: async () => ({ ok: true, organizationId: undefined }),
}));
vi.mock('@bike4mind/server-utils/utils/untrustedCompletionQuota', () => ({
  admitRequestCompletion: (...a: unknown[]) => mockAdmitRequestCompletion(...a),
}));

vi.mock('@bike4mind/database/models/content/McpConfirmationModel', () => ({
  mcpConfirmationRepository: { create: db.create },
}));
vi.mock('@bike4mind/database/models/auth/SessionModel', () => ({
  sessionRepository: { findByIdAndUserId: db.findSession },
}));
vi.mock('@bike4mind/database/models/auth/UserApiKeyModel', () => ({ UserApiKey: { exists: db.keyExists } }));
vi.mock('@server/services/publish/publishedPageUrl', () => ({
  absolutePublishUrl: (path: string) => `https://app.test${path}`,
}));

import '../index';
import { ACCOUNT_TRUST_REQUIRED_ERROR_CODE, MEDIA_GENERATION_TOOL_NAMES } from '@bike4mind/common';
import { ForbiddenError } from '@bike4mind/server-utils/utils/errors';
import { markInProcessDispatch } from '@server/mcp/hosted/dispatchMarker';
import { CONNECTOR_AGENT_RUN_REFUSED, MCP_APPROVABLE_AGENT_TOOLS } from '@server/services/publish/agentRunConfirmation';

const KEY = '64b7f0c2a1b2c3d4e5f60718';
const SESSION = '74b7f0c2a1b2c3d4e5f60719';
const request = (apiKeyInfo: Record<string, unknown> | null, tools?: string[]) => ({
  user: { id: 'u1' },
  headers: {},
  ...(apiKeyInfo && { apiKeyInfo }),
  validated: { session_id: SESSION, message: 'hi', model: 'test-model', ...(tools && { tools }) },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
});
const mcpKey = { keyId: KEY, scopes: ['ai:chat'], explicitScopeOnly: true };
const response = () => {
  const res = { status: vi.fn(), json: vi.fn() };
  res.status.mockReturnValue(res);
  return res;
};
const startInput = () =>
  mockStartAgentExecution.mock.calls[0][0] as Record<string, unknown> & { deniedTools?: string[] };

describe('POST /api/v1/agent-executions - an MCP key', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockStartAgentExecution.mockResolvedValue({ ok: true, executionId: 'exec-1' });
    mockAssertOutboundActionAllowed.mockResolvedValue(undefined);
    db.keyExists.mockResolvedValue({ _id: KEY });
    db.findSession.mockResolvedValue({ id: SESSION });
    db.create.mockResolvedValue({ _id: 'conf-1', expiresAt: new Date('2026-12-16T01:00:00Z') });
  });

  it('holds a run naming an outbound tool for the owner and starts nothing', async () => {
    const thrown = await captured.handler!(request(mcpKey, ['web_fetch']), response()).catch((e: unknown) => e);
    expect(thrown).toMatchObject({
      statusCode: 202,
      additionalInfo: { status: 'needs_confirmation', confirmation_id: 'conf-1' },
    });
    expect(db.create).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'startAgentExecution',
        credentialKeyId: KEY,
        frozen: { params: expect.objectContaining({ client: 'api' }) },
      })
    );
    expect(mockStartAgentExecution).not.toHaveBeenCalled();
  });

  it('does not park a confirmation when the account cannot use outbound actions', async () => {
    mockAssertOutboundActionAllowed.mockRejectedValueOnce(
      new ForbiddenError('Verify your email', { errorCode: ACCOUNT_TRUST_REQUIRED_ERROR_CODE })
    );
    const req = request(mcpKey, ['web_fetch']);

    await expect(captured.handler!(req, response())).rejects.toMatchObject({
      statusCode: 403,
      additionalInfo: { errorCode: ACCOUNT_TRUST_REQUIRED_ERROR_CODE },
    });
    expect(mockAssertOutboundActionAllowed).toHaveBeenCalledWith(req.user, req);
    expect(db.create).not.toHaveBeenCalled();
    expect(mockStartAgentExecution).not.toHaveBeenCalled();
  });

  it('starts a run without outbound tools at once, denying them all and isolating user integrations', async () => {
    await captured.handler!(request(mcpKey, ['math_evaluate']), response());
    expect(db.create).not.toHaveBeenCalled();
    expect(mockAssertOutboundActionAllowed).not.toHaveBeenCalled();
    expect(startInput()).toMatchObject({ disableUserIntegrations: true, enabledTools: ['math_evaluate'] });
    expect(startInput().deniedTools).toEqual(expect.arrayContaining(['web_fetch', 'web_search', 'delegate_to_agent']));
  });

  it('refuses delegation outright', async () => {
    await expect(captured.handler!(request(mcpKey, ['delegate_to_agent']), response())).rejects.toMatchObject({
      statusCode: 403,
      message: expect.stringContaining('delegate_to_agent'),
    });
    expect(mockStartAgentExecution).not.toHaveBeenCalled();
  });

  it('returns the existing run id when dispatch could not be confirmed', async () => {
    mockStartAgentExecution.mockResolvedValueOnce({
      ok: false,
      reason: 'dispatch_failed',
      message: 'Agent execution dispatch could not be confirmed',
      dispatchUnconfirmed: true,
      executionId: '84b7f0c2a1b2c3d4e5f60720',
    });

    await expect(captured.handler!(request(mcpKey, ['math_evaluate']), response())).rejects.toMatchObject({
      statusCode: 502,
      additionalInfo: { dispatch_unconfirmed: true, execution_id: '84b7f0c2a1b2c3d4e5f60720' },
    });
  });

  describe('dispatched in-process by the hosted endpoint for a connector', () => {
    const connector = { keyId: 'grant-1', scopes: ['ai:chat'], oauthExchangeClientId: 'client-1' };
    const inProcess = (tools?: string[]) => {
      const req = request(connector, tools);
      markInProcessDispatch(req);
      return req;
    };

    it('refuses an outbound connector run before checking outbound trust', async () => {
      mockAssertOutboundActionAllowed.mockRejectedValue(
        new ForbiddenError('Verify your email', { errorCode: ACCOUNT_TRUST_REQUIRED_ERROR_CODE })
      );
      await expect(captured.handler!(inProcess(['web_fetch']), response())).rejects.toMatchObject({
        statusCode: 403,
        message: CONNECTOR_AGENT_RUN_REFUSED,
      });
      expect(mockAssertOutboundActionAllowed).not.toHaveBeenCalled();
      expect(db.create).not.toHaveBeenCalled();
      expect(mockStartAgentExecution).not.toHaveBeenCalled();
    });

    it('starts a run naming none with every outbound tool denied and user integrations isolated', async () => {
      await captured.handler!(inProcess(['math_evaluate']), response());
      expect(startInput().disableUserIntegrations).toBe(true);
      expect(startInput().deniedTools).toEqual([
        'delegate_to_agent',
        ...MEDIA_GENERATION_TOOL_NAMES,
        ...MCP_APPROVABLE_AGENT_TOOLS,
      ]);
    });
  });

  it('leaves a non-MCP key and a session caller unchanged', async () => {
    await captured.handler!(request({ keyId: KEY, scopes: ['ai:chat'] }, ['web_fetch']), response());
    await captured.handler!(request(null, ['web_fetch']), response());
    expect(db.create).not.toHaveBeenCalled();
    for (const [input] of mockStartAgentExecution.mock.calls) {
      expect(input).not.toHaveProperty('deniedTools');
      expect(input).not.toHaveProperty('disableUserIntegrations');
    }
  });
});
