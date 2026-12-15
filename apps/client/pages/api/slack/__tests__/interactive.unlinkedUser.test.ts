// @vitest-environment node
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import type { NextApiRequest, NextApiResponse } from 'next';

vi.mock('sst', () => ({ Resource: {} }));
vi.mock('@server/slack/resolveSlackInstallation', () => ({ resolveSlackInstallation: vi.fn() }));
vi.mock('@bike4mind/server-utils/integrations/slack/slackPackageInit', () => ({ initializeSlackPackage: vi.fn() }));
vi.mock('@bike4mind/server-utils/utils/config', () => ({
  Config: { MONGODB_URI: 'mongodb://test', STAGE: 'test' },
  isDevelopment: () => false,
}));
vi.mock('@server/integrations/slack/slackWebhookVerification', () => ({
  verifySlackRequest: () => ({ valid: true }),
}));
vi.mock('@bike4mind/server-utils/integrations/integrationAuditLogger', () => ({
  IntegrationAuditLogger: { create: () => ({ success: vi.fn(), failure: vi.fn() }) },
}));
vi.mock('@bike4mind/server-utils/security/tokenEncryption', () => ({ decryptToken: () => 'xoxb-test' }));
vi.mock('@bike4mind/server-utils/utils/pendingActionExecutor', () => ({
  executePendingAction: vi.fn(),
  cancelPendingActionOnQuest: vi.fn(),
  claimPendingAction: vi.fn(),
  isPendingActionRequester: vi.fn(),
  MCP_DISABLED_MESSAGE: 'MCP disabled',
}));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({ isFeatureEnabled: vi.fn() }));
vi.mock('@bike4mind/server-utils/utils/invokeMcpHandler', () => ({ invokeMcpHandler: vi.fn() }));
vi.mock('@server/integrations/atlassian/confluenceAttachmentCleanup', () => ({
  cleanupConfluencePageContent: vi.fn(),
}));
vi.mock('@bike4mind/database', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/database')>('@bike4mind/database');
  return {
    ...actual,
    connectDB: vi.fn().mockResolvedValue(undefined),
    User: { findOne: vi.fn() },
    Quest: { findById: vi.fn(), updateOne: vi.fn() },
    Session: { findOne: vi.fn() },
  };
});
vi.mock('@bike4mind/slack', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/slack')>('@bike4mind/slack');
  return { ...actual, SlackAuditLogger: { create: () => ({ success: vi.fn(), failure: vi.fn() }) } };
});

import { Logger } from '@bike4mind/observability';
import { User } from '@bike4mind/database';
import { resolveSlackInstallation } from '@server/slack/resolveSlackInstallation';
import handler from '../interactive';

const routeHandler = handler as unknown as (request: NextApiRequest, response: NextApiResponse) => Promise<void>;

async function postAction(actionId: string) {
  const payload = {
    type: 'block_actions',
    user: { id: 'U123' },
    team: { id: 'T123', domain: 'test-workspace' },
    channel: { id: 'C123' },
    actions: [{ action_id: actionId, value: 'x' }],
  };
  const rawBody = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
  const request = Readable.from([Buffer.from(rawBody)]) as unknown as NextApiRequest;
  request.method = 'POST';
  request.headers = { 'x-slack-signature': 'v0=test', 'x-slack-request-timestamp': '1700000000' };
  const { res } = createMocks();

  await routeHandler(request, res as unknown as NextApiResponse);
  return res;
}

describe('POST /api/slack/interactive from an unlinked Slack user', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(User.findOne).mockResolvedValue(null as never);
    vi.mocked(resolveSlackInstallation).mockResolvedValue({
      ok: true as const,
      installation: {
        kind: 'dev' as const,
        signingSecret: 'secret',
        botToken: 'xoxb-test',
        workspace: { id: 'workspace-1', name: 'Test workspace' } as never,
        workspaceWithCreds: { id: 'workspace-1', name: 'Test workspace', slackBotName: 'test-bot' } as never,
      },
    });
  });

  it('logs at warn, not error, and still replies with the link-your-account message', async () => {
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(Logger, 'error').mockImplementation(() => undefined);

    const response = await postAction('some_unregistered_action');

    expect(response._getJSONData()).toMatchObject({
      response_type: 'ephemeral',
      text: expect.stringContaining('link your Slack account'),
    });
    expect(warn).toHaveBeenCalledWith('[Slack Interactive] User not found', { slackUserId: 'U123' });
    expect(error).not.toHaveBeenCalled();
  });
});
