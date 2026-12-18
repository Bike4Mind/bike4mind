import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
const mockFenceWorkspace = vi.fn();
vi.mock('@bike4mind/server-utils/integrations/slack/fenceOrgSlackWorkspace', () => ({
  fenceOrgSlackWorkspace: (...args: unknown[]) => mockFenceWorkspace(...args),
}));
vi.mock('@bike4mind/db-core', () => ({
  withTransaction: async (work: () => Promise<unknown>) => work(),
}));

vi.mock('@bike4mind/server-utils/utils/organizationAudit', () => ({
  recordOrganizationAuditEventSafe: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => import('@server/qa/testing/baseApiStub'));
vi.mock('@bike4mind/server-utils/integrations/slack/slackPackageInit', () => ({ initializeSlackPackage: vi.fn() }));
vi.mock('@bike4mind/observability', () => ({
  Logger: vi.fn(function () {
    return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  }),
}));

const mockFindBySlackTeamIdAny = vi.fn();
const mockFindByOrganizationId = vi.fn();
const mockWorkspaceUpdate = vi.fn();
const mockWorkspaceCreate = vi.fn();
const mockClearApiPosting = vi.fn();
const mockClearAppRead = vi.fn();
const mockClearFeedback = vi.fn();
vi.mock('@bike4mind/database/infra', () => ({
  SlackFeedbackChannel: { updateMany: (...args: unknown[]) => mockClearFeedback(...args) },
  organizationRepository: { findById: vi.fn(async () => ({ id: 'org-a', name: 'Org A' })) },
  orgSlackWorkspaceRepository: {
    findBySlackTeamIdAny: (...args: unknown[]) => mockFindBySlackTeamIdAny(...args),
    findByOrganizationId: (...args: unknown[]) => mockFindByOrganizationId(...args),
    update: (...args: unknown[]) => mockWorkspaceUpdate(...args),
    create: (...args: unknown[]) => mockWorkspaceCreate(...args),
  },
  slackChannelConfigRepository: {
    clearApiPostingBySlackTeamId: (...args: unknown[]) => mockClearApiPosting(...args),
    clearAppReadBySlackTeamId: (...args: unknown[]) => mockClearAppRead(...args),
  },
}));
vi.mock('@bike4mind/database/auth', () => ({ User: {}, userRepository: {} }));
vi.mock('@bike4mind/server-utils/security/tokenEncryption', () => ({ encryptToken: vi.fn(() => 'enc') }));
vi.mock('@bike4mind/server-utils/integrations/integrationAuditLogger', () => ({
  IntegrationAuditLogger: {
    create: () => ({ failure: vi.fn(), success: vi.fn(), setUserId: vi.fn(), setWorkspaceId: vi.fn() }),
  },
}));
vi.mock('@bike4mind/server-utils/auth/oauthFlowCookie', () => ({
  consumeStateNonce: vi.fn(() => 'nonce-hash'),
  NONCE_SLOT: { orgSlackConnect: 'org-slack-connect' },
}));
const mockRecordAudit = vi.fn();
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({
  recordAdminActionForActor: (...args: unknown[]) => mockRecordAudit(...args),
}));
vi.mock('@bike4mind/slack', () => ({
  getSystemSlackAppCredentials: vi.fn(async () => ({ clientId: 'id', clientSecret: 'secret', appId: 'A1' })),
  verifyOrgSlackConnectStateToken: () => ({ valid: true, payload: { organizationId: 'org-a', userId: 'user-1' } }),
}));

import orgConnectCallback from '@pages/api/slack/oauth/org-connect/callback';

async function runCallback() {
  const { req, res } = createMocks({
    method: 'GET',
    query: { code: 'c', state: 's' },
    headers: { host: 'example.test' },
  });
  Object.assign(req, { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } });
  await (orgConnectCallback as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return res;
}

describe('org-connect callback: API posting opt-ins', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFenceWorkspace.mockReset().mockResolvedValue(undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ ok: true, team: { id: 'T-new', name: 'New' }, access_token: 'xoxb', bot_user_id: 'U1' }),
      }))
    );
    mockFindBySlackTeamIdAny.mockResolvedValue(null);
    mockFindByOrganizationId.mockResolvedValue(null);
    mockClearApiPosting.mockResolvedValue([]);
    mockClearAppRead.mockResolvedValue([]);
  });

  it('drops opt-ins on the connected workspace that another organization granted, and audits only the connect when there are none', async () => {
    const res = await runCallback();

    expect(mockClearApiPosting).toHaveBeenCalledTimes(1);
    expect(mockClearApiPosting).toHaveBeenCalledWith('T-new', 'org-a');
    expect(mockClearAppRead).toHaveBeenCalledTimes(1);
    expect(mockClearAppRead).toHaveBeenCalledWith('T-new', 'org-a');
    expect(mockClearFeedback).toHaveBeenCalledWith(
      { $or: [{ organizationId: 'org-a' }, { slackTeamId: 'T-new' }] },
      { $set: { enabled: false } }
    );
    expect(mockClearFeedback.mock.invocationCallOrder[0]).toBeLessThan(mockWorkspaceCreate.mock.invocationCallOrder[0]);
    expect(mockRecordAudit).toHaveBeenCalledTimes(1);
    expect(mockRecordAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId: 'user-1', scope: 'organization' }),
      expect.objectContaining({ action: 'org.slack.connected', details: { slackTeamId: 'T-new' } })
    );
    expect(mockWorkspaceCreate).toHaveBeenCalled();
    expect(res._getData()).toContain('slack_connected=true');
  });

  it('on a reconnect to a different workspace, drops every opt-in of the old one and audits it', async () => {
    mockFindByOrganizationId.mockResolvedValue({ id: 'ws-1', slackTeamId: 'T-old' });
    mockClearApiPosting.mockImplementation(async (teamId: string) => (teamId === 'T-old' ? ['C-old'] : ['C-stale']));

    await runCallback();

    expect(mockClearApiPosting).toHaveBeenCalledWith('T-old');
    expect(mockClearFeedback.mock.invocationCallOrder[0]).toBeLessThan(mockWorkspaceUpdate.mock.invocationCallOrder[0]);
    expect(mockRecordAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId: 'user-1', scope: 'organization' }),
      expect.objectContaining({
        action: 'org.slack_channel_api_posting.updated',
        details: { slackTeamId: 'T-new', channelIds: ['C-stale', 'C-old'] },
      })
    );
    // The opt-ins are gone before the workspace record changes hands.
    expect(mockClearApiPosting.mock.invocationCallOrder[0]).toBeLessThan(
      mockWorkspaceUpdate.mock.invocationCallOrder[0]
    );
  });

  it('drops app reading opt-ins the same way, with their own audit entry', async () => {
    mockFindByOrganizationId.mockResolvedValue({ id: 'ws-1', slackTeamId: 'T-old' });
    mockClearAppRead.mockImplementation(async (teamId: string) => (teamId === 'T-old' ? ['C-old'] : []));

    await runCallback();

    expect(mockClearAppRead).toHaveBeenCalledWith('T-new', 'org-a');
    expect(mockClearAppRead).toHaveBeenCalledWith('T-old');
    expect(mockRecordAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId: 'user-1', scope: 'organization' }),
      expect.objectContaining({
        action: 'org.slack_channel_app_read.updated',
        details: { slackTeamId: 'T-new', channelIds: ['C-old'] },
      })
    );
    expect(mockRecordAudit).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ action: 'org.slack_channel_api_posting.updated' })
    );
    expect(mockClearAppRead.mock.invocationCallOrder[0]).toBeLessThan(mockWorkspaceUpdate.mock.invocationCallOrder[0]);
  });
  it('rechecks workspace ownership inside the transaction before cleanup', async () => {
    mockFindBySlackTeamIdAny.mockResolvedValueOnce(null).mockResolvedValueOnce({ organizationId: 'org-b' });
    const res = await runCallback();
    expect(res._getData()).toContain('slack_error=workspace_taken');
    expect(mockClearFeedback).not.toHaveBeenCalled();
    expect(mockWorkspaceCreate).not.toHaveBeenCalled();
    expect(mockWorkspaceUpdate).not.toHaveBeenCalled();
  });

  it('fences an existing installation before clearing or updating it', async () => {
    const workspace = { id: 'ws-1', slackTeamId: 'T-old', __v: 7 };
    mockFindByOrganizationId.mockResolvedValue(workspace);
    await runCallback();
    expect(mockFenceWorkspace.mock.calls[0][0]).toEqual(workspace);
    expect(mockFenceWorkspace.mock.invocationCallOrder[0]).toBeLessThan(mockClearFeedback.mock.invocationCallOrder[0]);
    expect(mockFenceWorkspace.mock.invocationCallOrder[0]).toBeLessThan(
      mockWorkspaceUpdate.mock.invocationCallOrder[0]
    );
  });
});
