import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { AdminSettings, Connection, Inbox, Quest, Session, User } from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import { Space } from '../../../../../packages/database/src/models/infra/admin/SpaceModel';
import { QuerySubscription } from '../../../../../packages/database/src/models/social/QuerySubscriptionModel';
import {
  createMongoServer,
  MONGO_TEST_TIMEOUT_MS,
  settleAutoIndexBuilds,
} from '../../../../../packages/database/src/__test__/createMongoServer';

const transport = vi.hoisted(() => ({ send: vi.fn(), close: vi.fn() }));
vi.mock('sst', () => ({ Resource: { websocket: { managementEndpoint: 'https://websocket.example.test' } } }));
vi.mock('@bike4mind/server-utils/websocket/closeConnection', () => ({ closeConnection: transport.close }));
vi.mock('@bike4mind/server-utils/websocket/utils', () => ({
  sendToConnection: transport.send,
  withWebSocketContext: (handler: unknown) => handler,
}));
vi.mock('@server/websocket/verifyWsAccessToken', () => ({ verifyWsSubscriberToken: vi.fn() }));

import { verifyWsSubscriberToken } from '../verifyWsAccessToken';
import { func } from '../dataSubscribeRequest';
import { resolveFieldLimits } from '../dataSubscribeFieldLimits';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let server: Awaited<ReturnType<typeof createMongoServer>> | undefined;
const connectionId = 'stored-filter-fixture';

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});
afterEach(async () => {
  vi.clearAllMocks();
  await Promise.all(
    [AdminSettings, Connection, Inbox, QuerySubscription, Quest, Session, Space, User].map(model =>
      model.collection.deleteMany({})
    )
  );
});

const resolvedQuestOwnerFields = () =>
  resolveFieldLimits(Quest.collection.collectionName, {
    questCollectionName: Quest.collection.collectionName,
    sessionCollectionName: Session.collection.collectionName,
    organizationCollectionName: 'organizations',
    inviteCollectionName: 'invites',
    adminSettingsCollectionName: 'adminsettings',
    isQuestOwner: true,
  });

const newId = () => new mongoose.Types.ObjectId().toString();

async function signIn() {
  const userId = newId();
  // Seeded for every test: the setting is cached, so a first read without it would stick.
  await AdminSettings.collection.insertOne({ settingName: 'EnableSpaces', settingValue: 'true' });
  await User.collection.insertOne({
    _id: new mongoose.Types.ObjectId(userId),
    username: userId,
    name: 'fixture',
    email: `${userId}@example.test`,
    groups: [],
  });
  await Connection.create({ connectionId, userId });
  const user = await User.findById(userId);
  if (!user) throw new Error('Missing fixture user');
  vi.mocked(verifyWsSubscriberToken).mockResolvedValue(user);
  transport.send.mockResolvedValue(undefined);
  return userId;
}

async function insertNotebook(ownerId: string, share: Record<string, unknown> = {}) {
  const _id = new mongoose.Types.ObjectId();
  await Session.collection.insertOne({
    _id,
    userId: ownerId,
    name: 'fixture',
    users: [],
    groups: [],
    knowledgeIds: [],
    ...share,
  });
  const sessionId = _id.toString();
  const { insertedId } = await Quest.collection.insertOne({ sessionId, prompt: 'fixture', type: 'message' });
  return { sessionId, questId: insertedId.toString() };
}

function subscribe(collectionName: string, query: Record<string, unknown>, fetchInitialData = false) {
  return func(
    {
      requestContext: { connectionId },
      body: JSON.stringify({
        action: 'subscribe_query',
        accessToken: 'fixture',
        subscriptionId: 'fixture',
        collectionName,
        query,
        fields: {},
        fetchInitialData,
      }),
    } as never,
    {} as never,
    Logger.globalInstance
  );
}

async function storedDocs() {
  return mongoose.connection.db!.collection(QuerySubscription.collection.collectionName).find().toArray();
}

/** Runs the stored filter through the native driver, as the fanout does: nothing casts it. */
async function rawMatches(collectionName: string) {
  const [stored, ...rest] = await storedDocs();
  expect(rest).toEqual([]);
  const rows = await mongoose.connection.db!.collection(collectionName).find(stored.query).toArray();
  return rows.map(row => row._id.toString());
}

describe('the stored subscription filter matches raw documents', () => {
  const quests = () => Quest.collection.collectionName;

  it('matches a quest in a readable notebook and not one in an unreadable notebook', async () => {
    const viewerId = await signIn();
    const shared = await insertNotebook(newId(), { users: [{ userId: viewerId, permissions: ['read'] }] });
    const unreadable = await insertNotebook(newId());

    await subscribe(quests(), { sessionId: shared.sessionId });
    expect(await rawMatches(quests())).toEqual([shared.questId]);

    await QuerySubscription.collection.deleteMany({});
    await subscribe(quests(), { sessionId: unreadable.sessionId });
    expect(await rawMatches(quests())).toEqual([]);
  });

  it('matches a quest in a notebook reached through a Space share', async () => {
    const viewerId = await signIn();
    const space = await Space.create({
      name: 'fixture',
      ownerUserId: newId(),
      members: [{ userId: viewerId, role: 'member', joinedVia: 'invite', joinedAt: new Date() }],
    });
    const shared = await insertNotebook(newId(), { spaces: [{ spaceId: space.id, permissions: ['read'] }] });

    await subscribe(quests(), { sessionId: shared.sessionId });

    expect(await rawMatches(quests())).toEqual([shared.questId]);
  });

  it('matches the inbox rows of the subscriber only', async () => {
    const userId = await signIn();
    const inbox = Inbox.collection.collectionName;
    const { insertedId } = await Inbox.collection.insertOne({ receiverId: userId, title: 'mine' });
    await Inbox.collection.insertOne({ receiverId: newId(), title: 'theirs' });

    await subscribe(inbox, {});

    expect(await rawMatches(inbox)).toEqual([insertedId.toString()]);
  });

  it('stores the same filter and queryId with and without the initial fetch', async () => {
    const userId = await signIn();
    const { sessionId } = await insertNotebook(userId);

    await subscribe(quests(), { sessionId }, false);
    const [withoutFetch] = await storedDocs();
    await QuerySubscription.collection.deleteMany({});
    await subscribe(quests(), { sessionId }, true);
    const [withFetch] = await storedDocs();

    expect(withoutFetch.query).toEqual(withFetch.query);
    expect(withoutFetch.queryId).toBe(withFetch.queryId);
  });

  it('does not join a document that was saved with an uncast filter', async () => {
    const userId = await signIn();
    const { sessionId, questId } = await insertNotebook(userId);
    const uncast = { $and: [{ sessionId }, { sessionId: { $in: [new mongoose.Types.ObjectId(sessionId)] } }] };
    // The queryId the handler gave this subscription before the filter was cast.
    const queryId = createHash('sha256')
      .update(JSON.stringify(quests()))
      .update(JSON.stringify(uncast))
      .update(JSON.stringify(resolvedQuestOwnerFields()))
      .digest('base64');
    await QuerySubscription.collection.insertOne({
      queryId,
      collectionName: quests(),
      query: uncast,
      fields: resolvedQuestOwnerFields(),
      subscribers: [{ endpoint: 'other', connectionId: 'other', clientId: 'other' }],
    });

    await subscribe(quests(), { sessionId });

    const mine = (await storedDocs()).find(doc => doc.queryId !== queryId);
    const rows = await Quest.collection.find(mine!.query).toArray();
    expect(rows.map(row => row._id.toString())).toEqual([questId]);
  });

  it('reports a filter that cannot be cast and stores nothing', async () => {
    await signIn();

    await expect(subscribe(Session.collection.collectionName, { _id: 'not-an-id' })).rejects.toThrow(
      /Cast to ObjectId failed/
    );

    expect(transport.send).toHaveBeenCalledWith(
      connectionId,
      expect.any(String),
      expect.objectContaining({ action: 'data_subscribe_error', subscriptionId: 'fixture' })
    );
    expect(await storedDocs()).toEqual([]);
  });
});
