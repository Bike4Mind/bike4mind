// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { createMocks } from 'node-mocks-http';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../../../../../packages/database/src/__test__/createMongoServer';
import {
  Organization,
  OrgSlackWorkspace,
  SlackChannelConfig,
  slackChannelConfigRepository,
} from '@bike4mind/database/infra';
import { withTransaction } from '@bike4mind/db-core';
import { fenceOrgSlackWorkspace } from '@bike4mind/server-utils/integrations/slack/fenceOrgSlackWorkspace';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

type Handler = (request: unknown, response: unknown) => Promise<unknown>;
const { groups, audit, lookup } = vi.hoisted(() => ({
  groups: [] as Partial<Record<'GET' | 'PUT' | 'DELETE', Handler>>[],
  audit: vi.fn(),
  lookup: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const handlers: Partial<Record<'GET' | 'PUT' | 'DELETE', Handler>> = {};
    groups.push(handlers);
    const chain = {
      get(handler: Handler) {
        handlers.GET = handler;
        return chain;
      },
      put(handler: Handler) {
        handlers.PUT = handler;
        return chain;
      },
      delete(handler: Handler) {
        handlers.DELETE = handler;
        return chain;
      },
    };
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/utils/orgAccess', () => ({
  verifyOrgPermission: async () => ({ id: '650000000000000000000abc', name: 'Test organization' }),
}));
vi.mock('@bike4mind/server-utils/security/tokenEncryption', () => ({
  decryptToken: () => 'test-token',
  encryptToken: () => 'encrypted-new-test-token',
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({
  recordAdminActionFromRequest: audit,
  recordAdminActionForActor: audit,
}));
vi.mock('@bike4mind/server-utils/utils/organizationAudit', () => ({ recordOrganizationAuditEventSafe: vi.fn() }));
vi.mock('@server/integrations/slack/lookUpSlackChannel', () => ({ lookUpSlackChannel: lookup }));
vi.mock('@bike4mind/server-utils/integrations/slack/slackPackageInit', () => ({ initializeSlackPackage: vi.fn() }));
vi.mock('@bike4mind/slack', () => ({
  getSystemSlackAppCredentials: async () => ({ clientId: 'test-id', clientSecret: 'test-secret', appId: 'A-test' }),
  verifyOrgSlackConnectStateToken: () => ({
    valid: true,
    payload: { organizationId: '650000000000000000000abc', userId: '650000000000000000000111' },
  }),
}));
vi.mock('@bike4mind/server-utils/auth/oauthFlowCookie', () => ({
  consumeStateNonce: () => 'test-nonce',
  NONCE_SLOT: { orgSlackConnect: 'test-org-slack' },
}));
vi.mock('@bike4mind/server-utils/integrations/integrationAuditLogger', () => ({
  IntegrationAuditLogger: {
    create: () => ({ failure: vi.fn(), success: vi.fn(), setUserId: vi.fn(), setWorkspaceId: vi.fn() }),
  },
}));

import '../read-channels';
import '../index';
import '@pages/api/slack/oauth/org-connect/callback';
import '../channels';

const organizationId = '650000000000000000000abc';
const ownerId = '650000000000000000000111';
const teamId = 'T0123ABCD';
const channelId = 'C0123ABCDEF';
let server: Awaited<ReturnType<typeof createMongoReplSet>>;

function request(method: 'PUT' | 'DELETE', enabled = true) {
  const { req, res } = createMocks({ method });
  Object.assign(req, {
    query: { id: organizationId },
    user: { id: ownerId, isAdmin: false },
    body: { channelId, appReadEnabled: enabled },
  });
  return { req, res };
}

async function put(enabled = true) {
  const { req, res } = request('PUT', enabled);
  await groups[0].PUT!(req, res);
  return res;
}

async function putApiPosting() {
  const { req, res } = createMocks({ method: 'PUT' });
  Object.assign(req, {
    query: { id: organizationId },
    user: { id: ownerId, isAdmin: false },
    body: { channelId, apiPostEnabled: true },
  });
  await groups[3].PUT!(req, res);
  return res;
}

async function disconnect() {
  const { req, res } = request('DELETE');
  await groups[1].DELETE!(req, res);
}

async function reconnect(slackTeamId = teamId) {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            ok: true,
            team: { id: slackTeamId, name: 'Test workspace' },
            access_token: 'test-oauth-token',
            bot_user_id: 'U-test',
          }),
          { status: 200 }
        )
    )
  );
  const { req, res } = createMocks({
    method: 'GET',
    query: { code: 'test-code', state: 'test-state' },
    headers: { host: 'example.test' },
  });
  await groups[2].GET!(req, res);
  return res;
}

beforeAll(async () => {
  server = await createMongoReplSet();
  await mongoose.connect(server.getUri());
  await settleAutoIndexBuilds(mongoose);
  await Promise.all([OrgSlackWorkspace.createIndexes(), SlackChannelConfig.createIndexes()]);
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

afterEach(() => vi.unstubAllGlobals());

beforeEach(async () => {
  vi.resetAllMocks();
  await Promise.all([
    Organization.collection.deleteMany({}),
    OrgSlackWorkspace.deleteMany({}),
    SlackChannelConfig.deleteMany({}),
  ]);
  await Organization.create({ _id: organizationId, userId: ownerId, name: 'Test organization' });
  await OrgSlackWorkspace.create({
    organizationId,
    slackTeamId: teamId,
    slackAppId: 'A-test',
    slackBotToken: 'encrypted-test-token',
    installedBy: ownerId,
    installedAt: new Date('2026-01-01T00:00:00Z'),
    enabled: true,
  });
  lookup.mockResolvedValue({ found: true, botIsMember: true });
  audit.mockResolvedValue(undefined);
});

it('rolls back a new read grant when its strict audit fails', async () => {
  const failure = new Error('test audit unavailable');
  audit.mockRejectedValueOnce(failure);
  await expect(put()).rejects.toBe(failure);
  expect(await SlackChannelConfig.findOne({ channelId })).toBeNull();
  expect((await OrgSlackWorkspace.findOne({ organizationId }))?.__v).toBe(0);
  await put();
  expect(await SlackChannelConfig.findOne({ channelId })).toMatchObject({ appReadEnabled: true });
});

it('keeps the old grant on a failed disable so a retry can audit the transition', async () => {
  await slackChannelConfigRepository.setAppReadByChannelId(channelId, {
    slackTeamId: teamId,
    organizationId,
    configuredBy: ownerId,
  });
  const failure = new Error('test audit unavailable');
  audit.mockRejectedValueOnce(failure);
  await expect(put(false)).rejects.toBe(failure);
  expect(await SlackChannelConfig.findOne({ channelId })).toMatchObject({
    appReadEnabled: true,
    appReadOrganizationId: organizationId,
  });
  await put(false);
  expect(audit).toHaveBeenCalledTimes(2);
  expect(await SlackChannelConfig.findOne({ channelId })).toMatchObject({ appReadEnabled: false });
});

it.each(['missing', 'null'] as const)('admits a legacy connection with a %s version', async version => {
  if (version === 'missing') {
    await OrgSlackWorkspace.collection.updateOne({ organizationId }, { $unset: { __v: '' } });
  } else {
    await OrgSlackWorkspace.collection.updateOne({ organizationId }, { $set: { __v: null } });
  }
  await put();
  expect(await SlackChannelConfig.findOne({ channelId })).toMatchObject({ appReadEnabled: true });
});

it('rolls back disconnect cleanup when its strict audit fails', async () => {
  await slackChannelConfigRepository.setAppReadByChannelId(channelId, {
    slackTeamId: teamId,
    organizationId,
    configuredBy: ownerId,
  });
  await slackChannelConfigRepository.setApiPostingByChannelId(channelId, {
    slackTeamId: teamId,
    organizationId,
    configuredBy: ownerId,
    apiPostEnabled: true,
    apiPostAllowedKeyIds: [],
  });
  const failure = new Error('test audit unavailable');
  audit.mockRejectedValueOnce(failure);
  await expect(disconnect()).rejects.toBe(failure);
  expect(await OrgSlackWorkspace.findOne({ organizationId })).not.toBeNull();
  expect(await SlackChannelConfig.findOne({ channelId })).toMatchObject({ appReadEnabled: true, apiPostEnabled: true });
  await disconnect();
  expect(await OrgSlackWorkspace.findOne({ organizationId })).toBeNull();
  expect(await SlackChannelConfig.findOne({ channelId })).toMatchObject({
    appReadEnabled: false,
    apiPostEnabled: false,
  });
});

it('rejects held admission after an in-place reconnect even when installation time is unchanged', async () => {
  const workspace = await OrgSlackWorkspace.findOne({ organizationId });
  expect(workspace).not.toBeNull();
  await slackChannelConfigRepository.setAppReadByChannelId(channelId, {
    slackTeamId: teamId,
    organizationId,
    configuredBy: ownerId,
  });
  await withTransaction(async session => {
    await fenceOrgSlackWorkspace(workspace!.toJSON(), session);
    await OrgSlackWorkspace.updateOne({ _id: workspace!._id }, { $set: { installedAt: workspace!.installedAt } });
  });
  await expect(
    withTransaction(async session => {
      await fenceOrgSlackWorkspace(workspace!.toJSON(), session);
    })
  ).rejects.toThrow('The Slack connection changed');
  expect(await SlackChannelConfig.findOne({ channelId })).toMatchObject({ appReadEnabled: true });
});

it('rolls back both old opt-ins and the connection when reconnect cleanup auditing fails', async () => {
  await slackChannelConfigRepository.setAppReadByChannelId(channelId, {
    slackTeamId: teamId,
    organizationId,
    configuredBy: ownerId,
  });
  await slackChannelConfigRepository.setApiPostingByChannelId(channelId, {
    slackTeamId: teamId,
    organizationId,
    configuredBy: ownerId,
    apiPostEnabled: true,
    apiPostAllowedKeyIds: [],
  });
  audit.mockRejectedValueOnce(new Error('test audit unavailable'));
  const failed = await reconnect('T-other');
  expect(failed._getData()).toContain('slack_error=server_error');
  expect(await OrgSlackWorkspace.findOne({ organizationId })).toMatchObject({ slackTeamId: teamId });
  expect(await SlackChannelConfig.findOne({ channelId })).toMatchObject({ appReadEnabled: true, apiPostEnabled: true });
  const retried = await reconnect('T-other');
  expect(retried._getData()).toContain('slack_connected=true');
  expect(await OrgSlackWorkspace.findOne({ organizationId })).toMatchObject({ slackTeamId: 'T-other' });
  expect(await SlackChannelConfig.findOne({ channelId })).toMatchObject({
    appReadEnabled: false,
    apiPostEnabled: false,
  });
});

it('rejects an enable whose Slack lookup finishes after disconnect', async () => {
  let finishLookup: (() => void) | undefined;
  let lookupStarted: (() => void) | undefined;
  const started = new Promise<void>(resolve => {
    lookupStarted = resolve;
  });
  lookup.mockImplementationOnce(async () => {
    lookupStarted!();
    await new Promise<void>(resolve => {
      finishLookup = resolve;
    });
    return { found: true, botIsMember: true };
  });
  const pending = put().then(
    () => ({ succeeded: true as const }),
    (error: unknown) => ({ succeeded: false as const, error })
  );
  await started;
  await disconnect();
  finishLookup!();
  expect((await pending).succeeded).toBe(false);
  expect(await OrgSlackWorkspace.findOne({ organizationId })).toBeNull();
  expect(await SlackChannelConfig.findOne({ channelId, appReadEnabled: true })).toBeNull();
  expect((await reconnect())._getData()).toContain('slack_connected=true');
  expect(await SlackChannelConfig.findOne({ channelId, appReadEnabled: true })).toBeNull();
});

it('rejects an API posting enable whose Slack lookup finishes after disconnect', async () => {
  let finishLookup: (() => void) | undefined;
  let lookupStarted: (() => void) | undefined;
  const started = new Promise<void>(resolve => {
    lookupStarted = resolve;
  });
  lookup.mockImplementationOnce(async () => {
    lookupStarted!();
    await new Promise<void>(resolve => {
      finishLookup = resolve;
    });
    return { found: true, botIsMember: true };
  });
  const pending = putApiPosting().then(
    () => ({ succeeded: true as const }),
    (error: unknown) => ({ succeeded: false as const, error })
  );
  await started;
  await disconnect();
  finishLookup!();
  expect((await pending).succeeded).toBe(false);
  expect(await OrgSlackWorkspace.findOne({ organizationId })).toBeNull();
  expect(await SlackChannelConfig.findOne({ channelId, apiPostEnabled: true })).toBeNull();
});

it('keeps committed same-org grants while advancing admission on the actual reconnect', async () => {
  const before = await OrgSlackWorkspace.findOne({ organizationId });
  await slackChannelConfigRepository.setAppReadByChannelId(channelId, {
    slackTeamId: teamId,
    organizationId,
    configuredBy: ownerId,
  });
  expect((await reconnect())._getData()).toContain('slack_connected=true');
  expect((await OrgSlackWorkspace.findOne({ organizationId }))?.id).toBe(before!.id);
  expect(await SlackChannelConfig.findOne({ channelId })).toMatchObject({ appReadEnabled: true });
  await expect(
    withTransaction(async session => {
      await fenceOrgSlackWorkspace(before!.toJSON(), session);
    })
  ).rejects.toThrow('The Slack connection changed');
});
