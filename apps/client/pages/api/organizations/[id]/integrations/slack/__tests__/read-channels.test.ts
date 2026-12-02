// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { BadRequestError, ConflictError, NotFoundError } from '@bike4mind/common';

const { routeHandlers, baseApiOptions } = vi.hoisted(() => ({
  routeHandlers: {} as Record<string, (req: unknown, res: unknown) => Promise<unknown>>,
  baseApiOptions: [] as unknown[],
}));

const mockFenceWorkspace = vi.fn();
vi.mock('@bike4mind/server-utils/integrations/slack/fenceOrgSlackWorkspace', () => ({
  fenceOrgSlackWorkspace: (...args: unknown[]) => mockFenceWorkspace(...args),
}));
vi.mock('@bike4mind/db-core', () => ({
  withTransaction: async (work: () => Promise<unknown>) => work(),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: unknown) => {
    baseApiOptions.push(options);
    const chain = {
      get(fn: (req: unknown, res: unknown) => Promise<unknown>) {
        routeHandlers.GET = fn;
        return chain;
      },
      put(fn: (req: unknown, res: unknown) => Promise<unknown>) {
        routeHandlers.PUT = fn;
        return chain;
      },
    };
    return chain;
  },
}));

// verifyOrgPermission runs for real against a stubbed organizationRepository, so the owner gate itself is under test.
const mockOrgFindById = vi.fn();
const mockFindWorkspace = vi.fn();
const mockFindWorkspaceWithToken = vi.fn();
const mockFindEnabled = vi.fn();
const mockFindConfig = vi.fn();
const mockSetAppRead = vi.fn();
const mockDisableAppRead = vi.fn();
vi.mock('@bike4mind/database/infra', () => ({
  organizationRepository: { findById: (...a: unknown[]) => mockOrgFindById(...a) },
  orgSlackWorkspaceRepository: {
    findByOrganizationId: (...a: unknown[]) => mockFindWorkspace(...a),
    findByOrganizationIdWithToken: (...a: unknown[]) => mockFindWorkspaceWithToken(...a),
  },
  slackChannelConfigRepository: {
    findAppReadEnabledBySlackTeamId: (...a: unknown[]) => mockFindEnabled(...a),
    findByChannelId: (...a: unknown[]) => mockFindConfig(...a),
    setAppReadByChannelId: (...a: unknown[]) => mockSetAppRead(...a),
    disableAppReadByChannelId: (...a: unknown[]) => mockDisableAppRead(...a),
  },
}));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: { findById: (...a: unknown[]) => mockOrgFindById(...a) },
}));

vi.mock('@bike4mind/server-utils/security/tokenEncryption', () => ({
  decryptToken: (value: string | null | undefined) => (value ? `decrypted:${value}` : null),
}));

const mockRecordAdminAction = vi.fn();
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({
  recordAdminActionFromRequest: (...a: unknown[]) => mockRecordAdminAction(...a),
}));

const mockConversationsInfo = vi.fn();
const webClientTokens: unknown[] = [];
vi.mock('@slack/web-api', () => ({
  WebClient: class {
    conversations = { info: (...a: unknown[]) => mockConversationsInfo(...a) };
    constructor(token: unknown) {
      webClientTokens.push(token);
    }
  },
}));

import '../read-channels';

const ORG = '650000000000000000000abc';
const OWNER = '650000000000000000000111';
const STRANGER = '650000000000000000000333';
const MANAGER = '650000000000000000000444';
const CHANNEL = 'C0123ABCDEF';
const TEAM = 'T0123ABCD';

const owner = { id: OWNER, isAdmin: false };
const stranger = { id: STRANGER, isAdmin: false };
const manager = { id: MANAGER, isAdmin: false };
const orgWithManager = {
  id: ORG,
  name: 'Acme',
  userId: OWNER,
  adminUserIds: [MANAGER],
  users: [{ userId: MANAGER }],
};

function makeReq(user: { id: string; isAdmin: boolean }, body?: unknown, method: 'GET' | 'PUT' = 'PUT') {
  const { req, res } = createMocks({ method });
  (req as Record<string, unknown>).query = { id: ORG };
  (req as Record<string, unknown>).user = user;
  (req as Record<string, unknown>).body = body;
  return { req, res };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockFenceWorkspace.mockReset().mockResolvedValue(undefined);
  webClientTokens.length = 0;
  mockOrgFindById.mockResolvedValue({ id: ORG, name: 'Acme', userId: OWNER });
  mockFindWorkspace.mockResolvedValue({ id: 'ws_1', organizationId: ORG, slackTeamId: TEAM });
  mockFindWorkspaceWithToken.mockResolvedValue({
    id: 'ws_1',
    organizationId: ORG,
    slackTeamId: TEAM,
    slackBotToken: 'enc-token',
  });
  mockFindConfig.mockResolvedValue(null);
  mockSetAppRead.mockImplementation(async (channelId: string, update: Record<string, unknown>) => ({
    channelId,
    ...update,
  }));
  mockDisableAppRead.mockResolvedValue(null);
  mockConversationsInfo.mockResolvedValue({ ok: true, channel: { id: CHANNEL, is_member: true } });
  mockRecordAdminAction.mockResolvedValue(undefined);
});

it('is session-only', () => {
  expect(baseApiOptions).toContainEqual({ auth: 'jwtOnly' });
});

describe('PUT /api/organizations/[id]/integrations/slack/read-channels', () => {
  it("enables a channel of the org's workspace for the owner, checked against Slack with the bot token", async () => {
    const { req, res } = makeReq(owner, { channelId: CHANNEL, appReadEnabled: true });

    await routeHandlers.PUT(req, res);

    expect(webClientTokens).toEqual(['decrypted:enc-token']);
    expect(mockConversationsInfo).toHaveBeenCalledWith({ channel: CHANNEL });
    expect(mockSetAppRead).toHaveBeenCalledWith(CHANNEL, {
      slackTeamId: TEAM,
      organizationId: ORG,
      configuredBy: OWNER,
    });
    expect(res._getJSONData()).toEqual({ channelId: CHANNEL, appReadEnabled: true, botIsMember: true });
    expect(mockRecordAdminAction).toHaveBeenCalledWith(
      req,
      expect.objectContaining({
        action: 'org.slack_channel_app_read.updated',
        changes: [{ field: 'appReadEnabled', before: false, after: true }],
      }),
      { strictOrganizationEvent: true }
    );
  });

  it('reports when the bot still has to be invited', async () => {
    mockConversationsInfo.mockResolvedValue({ ok: true, channel: { id: CHANNEL, is_member: false } });
    const { req, res } = makeReq(owner, { channelId: CHANNEL, appReadEnabled: true });

    await routeHandlers.PUT(req, res);

    expect(res._getJSONData()).toMatchObject({ appReadEnabled: true, botIsMember: false });
  });

  it("disables a channel of the org's workspace without asking Slack, and audits it", async () => {
    mockDisableAppRead.mockResolvedValue({ channelId: CHANNEL, slackTeamId: TEAM, appReadEnabled: true });
    const { req, res } = makeReq(owner, { channelId: CHANNEL, appReadEnabled: false });

    await routeHandlers.PUT(req, res);

    expect(mockConversationsInfo).not.toHaveBeenCalled();
    expect(mockDisableAppRead).toHaveBeenCalledWith(CHANNEL, TEAM, ORG);
    expect(mockSetAppRead).not.toHaveBeenCalled();
    expect(res._getJSONData()).toEqual({ channelId: CHANNEL, appReadEnabled: false });
    expect(mockRecordAdminAction).toHaveBeenCalledWith(
      req,
      expect.objectContaining({ changes: [{ field: 'appReadEnabled', before: true, after: false }] }),
      { strictOrganizationEvent: true }
    );
  });

  it('answers a disable for an unknown or foreign channel with the same 200, creating and auditing nothing', async () => {
    const { req, res } = makeReq(owner, { channelId: CHANNEL, appReadEnabled: false });

    await routeHandlers.PUT(req, res);

    expect(mockSetAppRead).not.toHaveBeenCalled();
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({ channelId: CHANNEL, appReadEnabled: false });
    expect(mockRecordAdminAction).not.toHaveBeenCalled();
  });

  it('refuses a non-member and changes nothing', async () => {
    const { req, res } = makeReq(stranger, { channelId: CHANNEL, appReadEnabled: true });

    await expect(routeHandlers.PUT(req, res)).rejects.toBeInstanceOf(NotFoundError);
    expect(mockFindWorkspaceWithToken).not.toHaveBeenCalled();
    expect(mockSetAppRead).not.toHaveBeenCalled();
  });

  it('refuses a team manager (manageIntegrations is owner-only)', async () => {
    mockOrgFindById.mockResolvedValue(orgWithManager);
    const { req, res } = makeReq(manager, { channelId: CHANNEL, appReadEnabled: false });

    await expect(routeHandlers.PUT(req, res)).rejects.toBeInstanceOf(NotFoundError);
    expect(mockFindWorkspaceWithToken).not.toHaveBeenCalled();
    expect(mockDisableAppRead).not.toHaveBeenCalled();
  });

  it('404s a channel Slack cannot find in the workspace', async () => {
    mockConversationsInfo.mockRejectedValue(
      Object.assign(new Error('channel_not_found'), { data: { ok: false, error: 'channel_not_found' } })
    );
    const { req, res } = makeReq(owner, { channelId: CHANNEL, appReadEnabled: true });

    await expect(routeHandlers.PUT(req, res)).rejects.toBeInstanceOf(NotFoundError);
    expect(mockSetAppRead).not.toHaveBeenCalled();
  });

  it.each([true, false])('404s when the org has no Slack workspace (appReadEnabled %s)', async appReadEnabled => {
    mockFindWorkspaceWithToken.mockResolvedValue(null);
    const { req, res } = makeReq(owner, { channelId: CHANNEL, appReadEnabled });

    await expect(routeHandlers.PUT(req, res)).rejects.toBeInstanceOf(NotFoundError);
    expect(mockSetAppRead).not.toHaveBeenCalled();
    expect(mockDisableAppRead).not.toHaveBeenCalled();
  });

  it('409s an enable when the workspace connection has no bot token, without asking Slack', async () => {
    mockFindWorkspaceWithToken.mockResolvedValue({ id: 'ws_1', organizationId: ORG, slackTeamId: TEAM });
    const { req, res } = makeReq(owner, { channelId: CHANNEL, appReadEnabled: true });

    await expect(routeHandlers.PUT(req, res)).rejects.toBeInstanceOf(ConflictError);
    expect(mockConversationsInfo).not.toHaveBeenCalled();
    expect(mockSetAppRead).not.toHaveBeenCalled();
  });

  it('passes through a Slack error other than channel_not_found', async () => {
    mockConversationsInfo.mockRejectedValue(
      Object.assign(new Error('ratelimited'), { data: { ok: false, error: 'ratelimited' } })
    );
    const { req, res } = makeReq(owner, { channelId: CHANNEL, appReadEnabled: true });

    await expect(routeHandlers.PUT(req, res)).rejects.toThrow('ratelimited');
    expect(mockSetAppRead).not.toHaveBeenCalled();
  });

  it('audits a re-enable of an already enabled channel as before true', async () => {
    mockFindConfig.mockResolvedValue({ channelId: CHANNEL, slackTeamId: TEAM, appReadEnabled: true });
    const { req, res } = makeReq(owner, { channelId: CHANNEL, appReadEnabled: true });

    await routeHandlers.PUT(req, res);

    expect(mockRecordAdminAction).toHaveBeenCalledWith(
      req,
      expect.objectContaining({ changes: [{ field: 'appReadEnabled', before: true, after: true }] }),
      { strictOrganizationEvent: true }
    );
  });

  it("audits an enable as before false when the channel's record is from another workspace", async () => {
    mockFindConfig.mockResolvedValue({ channelId: CHANNEL, slackTeamId: 'T0THERTEAM', appReadEnabled: true });
    const { req, res } = makeReq(owner, { channelId: CHANNEL, appReadEnabled: true });

    await routeHandlers.PUT(req, res);

    expect(mockRecordAdminAction).toHaveBeenCalledWith(
      req,
      expect.objectContaining({ changes: [{ field: 'appReadEnabled', before: false, after: true }] }),
      { strictOrganizationEvent: true }
    );
  });

  it('409s a channel already configured under another workspace', async () => {
    mockSetAppRead.mockResolvedValue(null);
    const { req, res } = makeReq(owner, { channelId: CHANNEL, appReadEnabled: true });

    await expect(routeHandlers.PUT(req, res)).rejects.toBeInstanceOf(ConflictError);
    expect(mockRecordAdminAction).not.toHaveBeenCalled();
  });

  it.each([
    ['a malformed channel id', { channelId: 'general', appReadEnabled: true }],
    ['a missing flag', { channelId: CHANNEL }],
    ['an API-posting field', { channelId: CHANNEL, appReadEnabled: true, apiPostEnabled: true }],
  ])('400s %s', async (_label, body) => {
    const { req, res } = makeReq(owner, body);

    await expect(routeHandlers.PUT(req, res)).rejects.toBeInstanceOf(BadRequestError);
    expect(mockSetAppRead).not.toHaveBeenCalled();
  });
});

describe('GET /api/organizations/[id]/integrations/slack/read-channels', () => {
  it("lists the workspace's app-read channels to the owner", async () => {
    mockFindEnabled.mockResolvedValue([
      { channelId: CHANNEL, slackTeamId: TEAM, appReadEnabled: true, appReadOrganizationId: ORG },
    ]);
    const { req, res } = makeReq(owner, undefined, 'GET');

    await routeHandlers.GET(req, res);

    expect(mockFindEnabled).toHaveBeenCalledWith(TEAM);
    expect(res._getJSONData()).toEqual({ channels: [{ channelId: CHANNEL, appReadEnabled: true }] });
  });

  it('leaves out a channel of the same workspace that another org turned on', async () => {
    mockFindEnabled.mockResolvedValue([
      { channelId: CHANNEL, slackTeamId: TEAM, appReadEnabled: true, appReadOrganizationId: ORG },
      { channelId: 'C0999OTHER1', slackTeamId: TEAM, appReadEnabled: true, appReadOrganizationId: 'other-org' },
    ]);
    const { req, res } = makeReq(owner, undefined, 'GET');

    await routeHandlers.GET(req, res);

    expect(res._getJSONData()).toEqual({ channels: [{ channelId: CHANNEL, appReadEnabled: true }] });
  });

  it('404s when the org has no Slack workspace', async () => {
    mockFindWorkspace.mockResolvedValue(null);
    const { req, res } = makeReq(owner, undefined, 'GET');

    await expect(routeHandlers.GET(req, res)).rejects.toBeInstanceOf(NotFoundError);
    expect(mockFindEnabled).not.toHaveBeenCalled();
  });

  it('refuses a non-member', async () => {
    const { req, res } = makeReq(stranger, undefined, 'GET');

    await expect(routeHandlers.GET(req, res)).rejects.toBeInstanceOf(NotFoundError);
    expect(mockFindWorkspace).not.toHaveBeenCalled();
  });

  it('refuses a team manager without reading the workspace', async () => {
    mockOrgFindById.mockResolvedValue(orgWithManager);
    const { req, res } = makeReq(manager, undefined, 'GET');

    await expect(routeHandlers.GET(req, res)).rejects.toBeInstanceOf(NotFoundError);
    expect(mockFindWorkspace).not.toHaveBeenCalled();
  });
});

it('does not grant or audit after connection admission fails', async () => {
  const failure = new Error('test connection changed');
  mockFenceWorkspace.mockRejectedValueOnce(failure);
  const { req, res } = makeReq(owner, { channelId: CHANNEL, appReadEnabled: true });
  await expect(routeHandlers.PUT(req, res)).rejects.toBe(failure);
  expect(mockConversationsInfo).toHaveBeenCalledOnce();
  expect(mockSetAppRead).not.toHaveBeenCalled();
  expect(mockRecordAdminAction).not.toHaveBeenCalled();
});
