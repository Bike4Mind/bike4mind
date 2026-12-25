// @vitest-environment node
import { Readable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { createMocks } from 'node-mocks-http';
import type { NextApiRequest, NextApiResponse } from 'next';
import { WebClient } from '@slack/web-api';
import {
  createMongoServer,
  MONGO_TEST_TIMEOUT_MS,
  type TestMongoServer,
} from '../../../../../../packages/database/src/__test__/createMongoServer';

const { createSession, settingsHandlers } = vi.hoisted(() => ({
  createSession: vi.fn(),
  settingsHandlers: {} as Record<string, (req: unknown, res: unknown) => Promise<unknown>>,
}));

vi.mock('sst', () => ({ Resource: {} }));
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain = {
      patch: (fn: (typeof settingsHandlers)[string]) => {
        settingsHandlers.patch = fn;
        return chain;
      },
      get: (fn: (typeof settingsHandlers)[string]) => {
        settingsHandlers.get = fn;
        return chain;
      },
    };
    return chain;
  },
}));
vi.mock('@server/middlewares/asyncHandler', () => ({ asyncHandler: (handler: unknown) => handler }));
vi.mock('@bike4mind/server-utils/integrations/slack/slackPackageInit', () => ({ initializeSlackPackage: vi.fn() }));
vi.mock('@bike4mind/server-utils/managers/sessionManager', () => ({ createSession }));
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
vi.mock('@server/slack/resolveSlackInstallation', () => ({
  resolveSlackInstallation: vi.fn().mockResolvedValue({
    ok: true,
    installation: {
      kind: 'dev',
      signingSecret: 'secret',
      botToken: 'xoxb-test',
      workspace: { id: 'workspace-1', name: 'Test workspace' },
      workspaceWithCreds: { id: 'workspace-1', name: 'Test workspace', slackBotName: 'test-bot' },
    },
  }),
}));
vi.mock('@bike4mind/database/infra', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/database/infra')>()),
  slackDevWorkspaceRepository: {
    findAllActive: async () => [{ id: 'workspace-1' }],
    findByIdWithCredentials: async () => ({
      id: 'workspace-1',
      name: 'Test workspace',
      slackOAuthSigningSecret: 'secret',
      slackBotToken: 'encrypted',
    }),
  },
}));
vi.mock('@bike4mind/database', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/database')>()),
  connectDB: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@bike4mind/slack', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/slack')>()),
  SlackAuditLogger: { create: () => ({ success: vi.fn(), failure: vi.fn(), setUserId: vi.fn() }) },
}));

import { Session, User } from '@bike4mind/database';
import {
  CommandHandler,
  configureSlackPackage,
  getOrCreateNotebookForSlackUser,
  SlackEvent,
  updateUserSlackSettings,
} from '@bike4mind/slack';
import commandsHandler from '../commands';
import interactiveHandler from '../interactive';
import '../../users/[id]/slack-settings';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const TOKEN = 'stored-user-token';
const userId = new mongoose.Types.ObjectId().toString();
const oldNotebook = new mongoose.Types.ObjectId().toString();
const newNotebook = new mongoose.Types.ObjectId().toString();
type Route = (req: NextApiRequest, res: NextApiResponse) => Promise<void>;

const storedSettings = async () => {
  const user = await User.findById(userId).select('+slackSettings.slackUserToken').lean();
  return user?.slackSettings;
};

const slashCommand = async (command: string, text: string) => {
  const { req, res } = createMocks({
    method: 'POST',
    headers: { 'x-slack-signature': 'v0=test', 'x-slack-request-timestamp': '1700000000' },
    body: {
      token: 't',
      team_id: 'T1',
      team_domain: 'test',
      channel_id: 'C1',
      channel_name: 'general',
      user_id: 'U1',
      user_name: 'tester',
      command,
      text,
      response_url: 'https://hooks.slack.test/response',
      trigger_id: 'trigger',
    },
  });
  await (commandsHandler as unknown as Route)(req as unknown as NextApiRequest, res as unknown as NextApiResponse);
};

const interact = async (body: Record<string, unknown>) => {
  const payload = { user: { id: 'U1' }, team: { id: 'T1', domain: 'test' }, ...body };
  const rawBody = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
  const request = Readable.from([Buffer.from(rawBody)]) as unknown as NextApiRequest;
  request.method = 'POST';
  request.headers = { 'x-slack-signature': 'v0=test', 'x-slack-request-timestamp': '1700000000' };
  const { res } = createMocks();
  await (interactiveHandler as unknown as Route)(request, res as unknown as NextApiResponse);
};

const click = (action_id: string, value = '') => interact({ type: 'block_actions', actions: [{ action_id, value }] });

const botCommand = async (text: string) => {
  const user = await User.findById(userId);
  const event = new SlackEvent({ channel: 'D1', user: 'U1', text, ts: '1.1' } as never);
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  await new CommandHandler(event, user!, {} as never, logger as never).handleSlashCommand();
};

const patchSettings = async (body: Record<string, unknown>) => {
  const { req, res } = createMocks({ method: 'PATCH', query: { id: userId }, body });
  Object.assign(req, { user: { id: userId, isAdmin: false } });
  await settingsHandlers.patch(req, res);
  return res._getStatusCode();
};

let server: TestMongoServer;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
  const session = { id: newNotebook, name: 'New notebook' };
  configureSlackPackage(
    {
      sessionManager: {
        createSession: async () => session,
        getOrCreateSession: async () => ({ session }),
      },
    } as never,
    { User, Session, defineAbilitiesFor: () => ({ can: () => true }) } as never
  );
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

beforeEach(async () => {
  vi.spyOn(WebClient.prototype, 'apiCall').mockResolvedValue({ ok: true });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
  createSession.mockResolvedValue({ id: newNotebook, name: 'New notebook' });
  await User.collection.deleteMany({});
  await Session.collection.deleteMany({});
  await Session.collection.insertOne({ _id: new mongoose.Types.ObjectId(newNotebook), userId, name: 'New notebook' });
  await User.collection.insertOne({
    _id: new mongoose.Types.ObjectId(userId),
    username: 'tester',
    name: 'Tester',
    slackSettings: {
      slackUserId: 'U1',
      slackTeamId: 'T1',
      slackUserToken: TOKEN,
      slackUserScopes: ['reminders:write'],
      defaultNotebookId: oldNotebook,
      autoCreateNotebook: true,
      notebookNamePrefix: 'Mine',
      customAgentId: 'agent-1',
    },
  });
});

describe('Slack settings writers keep the stored user link', () => {
  const writers: Array<[string, () => Promise<unknown>, Record<string, unknown>]> = [
    ['/notebook create', () => slashCommand('/notebook', 'create'), { defaultNotebookId: newNotebook }],
    ['/notebook set', () => slashCommand('/notebook', `set ${newNotebook}`), { defaultNotebookId: newNotebook }],
    ['/notebook auto off', () => slashCommand('/notebook', 'auto off'), { autoCreateNotebook: false }],
    ['create_notebook button', () => click('create_notebook'), { defaultNotebookId: newNotebook }],
    [
      'set_default_notebook button',
      () => click('set_default_notebook', newNotebook),
      { defaultNotebookId: newNotebook },
    ],
    ['toggle_auto_create button', () => click('toggle_auto_create'), { autoCreateNotebook: false }],
    ['bot /notebook set', () => botCommand(`/notebook set ${newNotebook}`), { defaultNotebookId: newNotebook }],
    ['bot /notebook new', () => botCommand('/notebook new'), { defaultNotebookId: newNotebook }],
    [
      'auto-created notebook',
      () => getOrCreateNotebookForSlackUser(userId, 'U1', 'hello', 'C1'),
      { defaultNotebookId: newNotebook },
    ],
  ];

  it.each(writers)('%s', async (_name, write, changed) => {
    await write();

    expect(await storedSettings()).toMatchObject({
      slackUserToken: TOKEN,
      slackUserScopes: ['reminders:write'],
      slackUserId: 'U1',
      slackTeamId: 'T1',
      customAgentId: 'agent-1',
      ...changed,
    });
  });

  it.each(writers)('%s leaves a disconnect made mid-write in place', async (_name, write) => {
    const original = User.findOneAndUpdate.bind(User) as (...args: unknown[]) => unknown;
    let disconnected: Awaited<ReturnType<typeof storedSettings>>;
    const spy = vi.spyOn(User, 'findOneAndUpdate');
    spy.mockImplementationOnce(((...args: unknown[]) =>
      (async () => {
        expect(await patchSettings({ slackUserId: '' })).toBe(200);
        disconnected = await storedSettings();
        return original(...args);
      })()) as never);

    await write();

    expect(spy).toHaveBeenCalled();
    const settings = await storedSettings();
    expect(settings).not.toHaveProperty('slackUserId');
    expect(settings).not.toHaveProperty('slackTeamId');
    expect(settings).toEqual(disconnected);
  });

  it('writes nothing when another Slack member is linked by then', async () => {
    await updateUserSlackSettings(userId, 'U-other', { notebookNamePrefix: 'Prefix' });

    expect(await storedSettings()).toMatchObject({ slackUserId: 'U1', notebookNamePrefix: 'Mine' });
  });

  it.each([undefined, null])('removes only the field given as %s', async cleared => {
    await updateUserSlackSettings(userId, 'U1', {
      defaultNotebookId: cleared as undefined,
      notebookNamePrefix: 'Prefix',
    });

    const settings = await storedSettings();
    expect(settings).toMatchObject({ slackUserToken: TOKEN, notebookNamePrefix: 'Prefix' });
    expect(settings).not.toHaveProperty('defaultNotebookId');
  });

  it('does not create slackSettings on an account that has none', async () => {
    await User.collection.updateOne({ _id: new mongoose.Types.ObjectId(userId) }, { $unset: { slackSettings: 1 } });

    await getOrCreateNotebookForSlackUser(userId, 'U1', 'hello', 'C1');

    const user = await User.collection.findOne({ _id: new mongoose.Types.ObjectId(userId) });
    expect(user).not.toHaveProperty('slackSettings');
  });

  it('keeps the token on a profile settings save', async () => {
    expect(await patchSettings({ slackUserId: 'U1', notebookNamePrefix: 'Saved' })).toBe(200);

    expect(await storedSettings()).toMatchObject({ slackUserToken: TOKEN, notebookNamePrefix: 'Saved' });
  });

  it('removes the token on unlink', async () => {
    expect(await patchSettings({ slackUserId: '' })).toBe(200);

    const settings = await storedSettings();
    for (const key of ['slackUserId', 'slackTeamId', 'slackUserToken', 'slackUserScopes']) {
      expect(settings).not.toHaveProperty(key);
    }
  });
});
