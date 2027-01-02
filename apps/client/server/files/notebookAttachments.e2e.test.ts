// @vitest-environment node
/**
 * Which files a notebook opens to its readers, through the real file-list routes, real services and a real
 * database. Only URL signing and the request's authentication are stubbed.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { createMocks } from 'node-mocks-http';
import mongoose from 'mongoose';
import {
  createMongoReplSet,
  MONGO_TEST_TIMEOUT_MS,
  settleAutoIndexBuilds,
} from '../../../../packages/database/src/__test__/createMongoServer';
import { KnowledgeType } from '@bike4mind/common';
import {
  AdminSettings,
  FabFile,
  Quest,
  User,
  fabFileRepository,
  organizationRepository,
  questRepository,
  sessionRepository,
  userRepository,
} from '@bike4mind/database';
import { Session } from '@bike4mind/database/auth';
import { Space } from '@bike4mind/database/models/infra/admin/SpaceModel';
import { sessionService } from '@bike4mind/services';
import { ChatCompletionInvoke } from '@bike4mind/services/llm/ChatCompletionInvoke';
import { HEADLESS_CONNECTION_ID } from '@bike4mind/server-utils/utils/headlessConnection';
import { startAgentExecution } from '../utils/startAgentExecution';
import { agentExecutionRepository } from '@bike4mind/database';
import { persistRunAsQuest } from '@bike4mind/server-utils/utils/persistRunAsQuest';
import { getOrCreateSession } from '@bike4mind/server-utils/managers/sessionCrud';

vi.mock('@server/auth/auth', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  auth: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('@bike4mind/server-utils/files/browserFileSigner', () => ({
  signFabFileGet: async (path: string) => `https://files.example/${path}`,
  fileContentUrl: (file: { id: string }) => `https://app.example/api/files/${file.id}/content`,
}));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({ getFilesStorage: () => ({ delete: vi.fn() }) }));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({
  logEvent: vi.fn().mockResolvedValue(undefined),
  logEventSafe: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@bike4mind/server-utils/managers/sessionSideEffects', () => ({
  notifySessionCreated: vi.fn(),
  logSessionCreatedEvent: vi.fn().mockResolvedValue(undefined),
  logProjectSessionAddedEvent: vi.fn().mockResolvedValue(undefined),
  recordNotebookAddedToProjectActivity: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@aws-sdk/client-lambda', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  LambdaClient: class {
    send = async () => ({});
  },
}));
vi.mock('@bike4mind/server-utils/utils/agentExecutorFunctionName', () => ({
  resolveAgentExecutorFunctionName: () => 'agent-executor',
}));

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

type Handler = (req: unknown, res: unknown) => Promise<unknown>;

// A replica set because the delete routes run in a transaction.
let server: Awaited<ReturnType<typeof createMongoReplSet>>;
let v1SessionFiles: Handler;
let legacySessionFiles: Handler;
let v1QuestFiles: Handler;
let legacyQuestFiles: Handler;
let fileById: Handler;
let v1FileById: Handler;

beforeAll(async () => {
  server = await createMongoReplSet();
  await mongoose.connect(server.getUri(), { autoIndex: false });
  await AdminSettings.create({ settingName: 'EnableSpaces', settingValue: 'true' });
  v1SessionFiles = (await import('../../pages/api/v1/sessions/[id]/files')).default as unknown as Handler;
  legacySessionFiles = (await import('../../pages/api/sessions/[id]/files')).default as unknown as Handler;
  v1QuestFiles = (await import('../../pages/api/v1/quests/[id]/files')).default as unknown as Handler;
  legacyQuestFiles = (await import('../../pages/api/quests/[id]/files')).default as unknown as Handler;
  fileById = (await import('../../pages/api/files/[id]/index')).default as unknown as Handler;
  v1FileById = (await import('../../pages/api/v1/files/[id]/index')).default as unknown as Handler;
  await settleAutoIndexBuilds(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

afterEach(async () => {
  await Promise.all([User, Session, Quest, FabFile, Space].map(model => model.collection.deleteMany({})));
});

const createUser = async (name: string) =>
  (await User.create({ name, username: name, email: `${name}@example.com`, password: 'x' })).id as string;

const createFile = async (userId: string, overrides: Record<string, unknown> = {}) =>
  (
    await FabFile.create({
      userId,
      fileName: 'secret-plan.txt',
      mimeType: 'text/plain',
      type: KnowledgeType.FILE,
      filePath: 'plan.txt',
      fileSize: 4,
      moderationStatus: 'clean',
      tags: [{ name: 'private-tag', strength: 1 }],
      ...overrides,
    })
  ).id as string;

const createSession = async (userId: string, overrides: Record<string, unknown> = {}) =>
  (await Session.create({ name: 'n', userId, lastUpdated: new Date(), firstCreated: new Date(), ...overrides }))
    .id as string;

const createMessage = async (sessionId: string, fabFileIds: string[], attachmentsSentBy?: string) =>
  (
    await Quest.create({
      sessionId,
      type: 'message',
      prompt: 'p',
      timestamp: new Date(),
      fabFileIds,
      attachmentsSentBy,
    })
  ).id as string;

async function call(handler: Handler, userId: string, url: string, id: string, method: 'GET' | 'DELETE' = 'GET') {
  const { req, res } = createMocks({ method, url, query: { id } }, { eventEmitter: EventEmitter as never });
  Object.assign(req, { user: await User.findById(userId), logger: console });
  await handler(req, res);
  const body = res._getData() ? (res._getJSONData?.() ?? res._getData()) : undefined;
  return {
    status: res._getStatusCode(),
    body: typeof body === 'string' ? JSON.parse(body) : body,
    omitted: res.getHeader('X-Omitted-File-Count') as string | undefined,
    raw: JSON.stringify(res._getData()),
  };
}

/** Both public and browser routes of both lists, normalized to the file array. */
async function lists(userId: string, sessionId: string, questId: string) {
  const responses = [
    await call(v1SessionFiles, userId, `/api/v1/sessions/${sessionId}/files`, sessionId),
    await call(legacySessionFiles, userId, `/api/sessions/${sessionId}/files`, sessionId),
    await call(v1QuestFiles, userId, `/api/v1/quests/${questId}/files`, questId),
    await call(legacyQuestFiles, userId, `/api/quests/${questId}/files`, questId),
  ];
  return responses.map(r => ({
    ...r,
    files: (r.status === 200 ? (Array.isArray(r.body) ? r.body : r.body.files) : []) as Record<string, unknown>[],
  }));
}

/** The public quest route renames the fields (toPublicFile). */
const linkOf = (file: Record<string, unknown>) => file.fileUrl ?? file.download_url ?? null;

/** An owner's notebook with one message carrying the owner's file, shared read-only with a direct invitee. */
async function scene({ sentBy, fileOwner, file = {} }: { sentBy?: string; fileOwner?: string; file?: object } = {}) {
  const [owner, invitee, member, outsider, third] = await Promise.all(
    ['owner', 'invitee', 'member', 'outsider', 'third'].map(createUser)
  );
  const ids = { owner, invitee, member, outsider, third };
  const space = await Space.create({
    name: 'team',
    ownerUserId: owner,
    members: [{ userId: member, role: 'member', joinedVia: 'invite', joinedAt: new Date() }],
  });
  const sessionId = await createSession(owner, {
    users: [{ userId: invitee, permissions: ['read', 'update'] }],
    spaces: [{ spaceId: space.id, permissions: ['read'] }],
  });
  const who = (name: string | undefined) => (name ? ids[name as keyof typeof ids] : undefined);
  const fileId = await createFile(who(fileOwner ?? 'owner')!, file as Record<string, unknown>);
  const questId = await createMessage(sessionId, [fileId], who(sentBy));
  return { ...ids, spaceId: space.id as string, sessionId, questId, fileId };
}

const expectRefused = async (userId: string, sessionId: string, questId: string) => {
  for (const r of await lists(userId, sessionId, questId)) expect(r.status).toBe(404);
};

const expectOmitted = async (userId: string, sessionId: string, questId: string, count = 1) => {
  for (const r of await lists(userId, sessionId, questId)) {
    expect(r.status).toBe(200);
    expect(r.files).toEqual([]);
    expect(r.omitted).toBe(String(count));
    expect(r.raw).not.toContain('secret-plan');
  }
};

describe('files a notebook opens to its readers', () => {
  it.each(['invitee', 'member'] as const)("opens the owner's attachment to a %s in the reduced shape", async who => {
    const s = await scene({ sentBy: 'owner' });
    for (const r of await lists(s[who], s.sessionId, s.questId)) {
      expect(r.status).toBe(200);
      expect(r.omitted).toBe('0');
      expect(r.files).toHaveLength(1);
      expect(r.files[0].id).toBe(s.fileId);
      expect(linkOf(r.files[0])).toMatch(/^https:/);
      expect(r.files[0].fileUrlExpireAt ?? r.files[0].download_url_expires_at).toBeTruthy();
      for (const withheld of ['users', 'groups', 'tags', 'userId', 'filePath', 'isGlobalRead', 'primaryTag']) {
        expect(r.files[0]).not.toHaveProperty(withheld);
      }
    }
  });

  it("keeps today's full shape for the owner", async () => {
    const s = await scene({ sentBy: 'owner' });
    const [session] = await lists(s.owner, s.sessionId, s.questId);
    expect(session.files[0]).toHaveProperty('userId', s.owner);
    expect(session.files[0]).toHaveProperty('tags');
    expect(session.omitted).toBe('0');
  });

  it('404s an outsider', async () => {
    const s = await scene({ sentBy: 'owner' });
    await expectRefused(s.outsider, s.sessionId, s.questId);
  });

  it('404s a member removed from the Space', async () => {
    const s = await scene({ sentBy: 'owner' });
    await Space.updateOne({ _id: s.spaceId }, { $set: { members: [] } });
    await expectRefused(s.member, s.sessionId, s.questId);
  });

  it('404s a member of a deleted Space', async () => {
    const s = await scene({ sentBy: 'owner' });
    await Space.collection.updateMany({}, { $set: { deletedAt: new Date() } });
    await expectRefused(s.member, s.sessionId, s.questId);
  });

  it('404s an invitee whose share was removed', async () => {
    const s = await scene({ sentBy: 'owner' });
    await Session.updateOne({ _id: s.sessionId }, { $set: { users: [] } });
    await expectRefused(s.invitee, s.sessionId, s.questId);
  });

  it("does not open the owner's private file named by an editor's message", async () => {
    const s = await scene({ sentBy: 'invitee' });
    await expectOmitted(s.invitee, s.sessionId, s.questId);
    await expectOmitted(s.member, s.sessionId, s.questId);
  });

  it('does not open anything for a message with no attachmentsSentBy', async () => {
    const s = await scene();
    await expectOmitted(s.invitee, s.sessionId, s.questId);
    await expectOmitted(s.member, s.sessionId, s.questId);
  });

  it.each(['invitee', 'third'])('omits and counts a file owned by the %s, without its name', async fileOwner => {
    const s = await scene({ sentBy: 'owner', fileOwner });
    await expectOmitted(s.member, s.sessionId, s.questId);
  });

  it('does not open or count a deleted file', async () => {
    const s = await scene({ sentBy: 'owner', file: { deletedAt: new Date() } });
    for (const r of await lists(s.member, s.sessionId, s.questId)) {
      expect(r.files).toEqual([]);
      expect(r.omitted).toBe('0');
    }
  });

  it('counts a file pinned to the notebook without opening it', async () => {
    const s = await scene({ sentBy: 'owner' });
    const pinned = await createFile(s.owner, { fileName: 'pinned.txt' });
    await Session.updateOne({ _id: s.sessionId }, { $set: { knowledgeIds: [pinned] } });
    const [session] = await lists(s.member, s.sessionId, s.questId);
    expect(session.files.map(f => f.id)).toEqual([s.fileId]);
    expect(session.omitted).toBe('1');
  });

  it.each(['pending', 'blocked'])('returns no link for a %s image', async moderationStatus => {
    const s = await scene({ sentBy: 'owner', file: { mimeType: 'image/png', moderationStatus } });
    for (const r of await lists(s.member, s.sessionId, s.questId)) {
      expect(r.files).toHaveLength(1);
      expect(r.files[0].moderationStatus ?? r.files[0].moderation_status).toBe(moderationStatus);
      expect(linkOf(r.files[0])).toBeNull();
    }
  });

  it('keeps the single-file and delete routes closed to a reader', async () => {
    const s = await scene({ sentBy: 'owner' });
    for (const who of [s.invitee, s.member]) {
      for (const [handler, url] of [
        [fileById, `/api/files/${s.fileId}`],
        [v1FileById, `/api/v1/files/${s.fileId}`],
      ] as const) {
        expect((await call(handler, who, url, s.fileId)).status).toBe(404);
        const removal = await call(handler, who, url, s.fileId, 'DELETE');
        // The browser route answers 200 for a file it will not touch; its action says nothing was done.
        expect(handler === fileById ? removal.body.action : removal.status).toBe(
          handler === fileById ? 'not_found' : 404
        );
      }
    }
    expect(await FabFile.findById(s.fileId)).not.toBeNull();
    expect((await call(fileById, s.owner, `/api/files/${s.fileId}`, s.fileId)).status).toBe(200);
  });

  it("opens the owner's attachment from an agent run", async () => {
    const s = await scene({ sentBy: 'owner' });
    const find = vi.spyOn(agentExecutionRepository, 'findById').mockResolvedValue({
      sessionId: s.sessionId,
      userId: s.owner,
      query: 'q',
      messageFileIds: [s.fileId],
    } as never);
    await persistRunAsQuest('exec-1', 'reply', console as never);
    find.mockRestore();
    const quest = (await Quest.findOne({ agentExecutionId: 'exec-1' }))!;

    for (const r of await lists(s.member, s.sessionId, quest.id)) {
      expect(r.files).toHaveLength(1);
      expect(r.omitted).toBe('0');
    }
  });
});

const AGENT_MODEL = 'claude-opus-5';

async function chatSend(userId: string, sessionId: string, messageFileIds: string[], questId?: string) {
  const invoke = new ChatCompletionInvoke({
    db: {
      quests: questRepository,
      sessions: sessionRepository,
      organizations: organizationRepository,
      projects: { findAccessibleReferencing: async () => [] },
      adminSettings: {
        findAll: async () => [],
        getSettingsValue: async (key: string) =>
          key === 'defaultEmbeddingModel' ? 'text-embedding-ada-002' : undefined,
      },
      recordLimitEvent: async () => {},
    },
    logger: console,
    user: await User.findById(userId),
    invokeLambda: vi.fn(),
  } as unknown as ConstructorParameters<typeof ChatCompletionInvoke>[0]);
  // Preloaded so the send needs no provider keys or model catalog.
  Object.assign(invoke, {
    apiKeyTableCache: {},
    modelInfoCache: [{ id: 'gpt-4', type: 'text', name: 'GPT-4', max_tokens: 100, contextWindow: 1000, pricing: {} }],
  });
  const quest = await invoke.invoke({
    body: {
      sessionId,
      questId,
      historyCount: 1,
      fabFileIds: [],
      message: 'again',
      messageFileIds,
      params: { model: 'gpt-4' },
      queryComplexity: 'simple',
      promptMeta: {},
    } as never,
    userId,
    authOrigin: 'session',
  });
  return quest!.id as string;
}

async function agentStart(userId: string, sessionId: string, messageFileIds: string[], pinMessageFiles = false) {
  await startAgentExecution(
    {
      userId,
      sessionId,
      questId: sessionId,
      query: 'agent',
      model: AGENT_MODEL,
      connectionId: HEADLESS_CONNECTION_ID,
      apiKeyInfo: undefined,
      messageFileIds,
      pinMessageFiles,
    },
    console as never
  );
  return (await Quest.findOne({ sessionId, prompt: 'agent' }))!.id as string;
}

async function agentFallback(userId: string, sessionId: string, messageFileIds: string[]) {
  const find = vi
    .spyOn(agentExecutionRepository, 'findById')
    .mockResolvedValue({ sessionId, userId, query: 'q', messageFileIds } as never);
  await persistRunAsQuest('exec-fallback', 'reply', console as never);
  find.mockRestore();
  return (await Quest.findOne({ agentExecutionId: 'exec-fallback' }))!.id as string;
}

const senderOf = async (questId: string) => (await Quest.findById(questId))!.attachmentsSentBy;

const writers = {
  'new message (variation, model trial)': (userId: string, sessionId: string, ids: string[]) =>
    chatSend(userId, sessionId, ids),
  'agent run': agentStart,
  'agent run fallback': agentFallback,
};

const resends = {
  ...writers,
  'retry (try again, edit, re-prompt)': (userId: string, sessionId: string, ids: string[], source: string) =>
    chatSend(userId, sessionId, ids, source),
};

describe('who a sent file is recorded against', () => {
  it.each(Object.keys(resends))("owner's %s of an editor's message does not open the file it named", async kind => {
    const s = await scene({ sentBy: 'invitee' });

    const id = await resends[kind as keyof typeof resends](s.owner, s.sessionId, [s.fileId], s.questId);

    // A retry that adds no file keeps the editor as the sender; the other writers record none.
    expect(await senderOf(id)).toBe(kind.startsWith('retry') ? s.invitee : undefined);
    await expectOmitted(s.member, s.sessionId, id);
    await expectOmitted(s.invitee, s.sessionId, id);
  });

  it("keeps the owner's file open after an editor retries the owner's message", async () => {
    const s = await scene({ sentBy: 'owner' });

    await chatSend(s.invitee, s.sessionId, [s.fileId], s.questId);

    expect(await senderOf(s.questId)).toBe(s.owner);
    for (const r of await lists(s.member, s.sessionId, s.questId)) expect(r.files.map(f => f.id)).toEqual([s.fileId]);
  });

  it("does not open a file an editor's retry adds to the owner's message", async () => {
    const s = await scene({ sentBy: 'owner' });
    const added = await createFile(s.owner);
    await chatSend(s.invitee, s.sessionId, [s.fileId, added], s.questId);

    expect(await senderOf(s.questId)).toBeUndefined();
    await expectOmitted(s.member, s.sessionId, s.questId, 2);
  });

  it.each(Object.keys(resends))("owner's %s of their own message keeps the file open", async kind => {
    const s = await scene({ sentBy: 'owner' });

    const id = await resends[kind as keyof typeof resends](s.owner, s.sessionId, [s.fileId], s.questId);

    expect(await senderOf(id)).toBe(s.owner);
    for (const r of await lists(s.member, s.sessionId, id)) expect(r.files.map(f => f.id)).toEqual([s.fileId]);
  });

  it.each(Object.keys(writers))("records the sender of the owner's newly uploaded file: %s", async kind => {
    const s = await scene({ sentBy: 'invitee' });
    const fresh = await createFile(s.owner);

    const id = await writers[kind as keyof typeof writers](s.owner, s.sessionId, [fresh]);

    expect(await senderOf(id)).toBe(s.owner);
  });

  it.each(Object.keys(writers))('records no sender when one of the files is already named: %s', async kind => {
    const s = await scene({ sentBy: 'invitee' });
    const fresh = await createFile(s.owner);

    const id = await writers[kind as keyof typeof writers](s.owner, s.sessionId, [fresh, s.fileId]);

    expect(await senderOf(id)).toBeUndefined();
  });

  it('records no sender when an earlier message naming the file has none', async () => {
    const s = await scene();

    expect(await senderOf(await chatSend(s.owner, s.sessionId, [s.fileId]))).toBeUndefined();
  });

  it('still counts a deleted message that named the file', async () => {
    const s = await scene({ sentBy: 'invitee' });
    await Quest.updateOne({ _id: s.questId }, { $set: { deletedAt: new Date() } });

    expect(await senderOf(await chatSend(s.owner, s.sessionId, [s.fileId]))).toBeUndefined();
  });
});

describe('copies of a notebook', () => {
  const copyAdapters = {
    db: {
      users: userRepository,
      sessions: sessionRepository,
      fabFiles: fabFileRepository,
      organizations: organizationRepository,
      chatHistories: questRepository,
    },
    workspaceSurfaces: {},
    workspaceSessionSettings: {},
  } as unknown as Parameters<typeof sessionService.cloneSession>[2];

  const copies: Record<string, (userId: string, sessionId: string, messageId: string) => Promise<{ id: string }>> = {
    clone: (userId, id) => sessionService.cloneSession(userId, { id }, copyAdapters),
    fork: (userId, sessionId, messageId) =>
      sessionService.forkSession(userId, { sessionId, messageId }, copyAdapters as never),
    snip: (userId, sessionId, messageId) =>
      sessionService.snipSession(userId, { sessionId, messageId }, copyAdapters as never),
  };

  const questOf = async (sessionId: string) => (await Quest.findOne({ sessionId }))!;

  it.each(Object.keys(copies))("owner's %s carries the sender, so an editor's message stays closed", async kind => {
    const s = await scene({ sentBy: 'invitee' });
    const copy = await copies[kind](s.owner, s.sessionId, s.questId);
    await Session.updateOne({ _id: copy.id }, { $set: { users: [{ userId: s.third, permissions: ['read'] }] } });
    const quest = await questOf(copy.id);

    expect(quest.attachmentsSentBy).toBe(s.invitee);
    await expectOmitted(s.third, copy.id, quest.id);
  });

  it.each(Object.keys(copies))("owner's %s of their own message still opens to readers", async kind => {
    const s = await scene({ sentBy: 'owner' });
    const copy = await copies[kind](s.owner, s.sessionId, s.questId);
    await Session.updateOne({ _id: copy.id }, { $set: { users: [{ userId: s.third, permissions: ['read'] }] } });
    const quest = await questOf(copy.id);

    const [session] = await lists(s.third, copy.id, quest.id);
    expect(session.files.map(f => f.id)).toEqual([s.fileId]);
  });

  it("a reader's clone does not open the original owner's files", async () => {
    const s = await scene({ sentBy: 'owner' });
    const copy = await copies.clone(s.invitee, s.sessionId, s.questId);
    await Session.updateOne({ _id: copy.id }, { $set: { users: [{ userId: s.third, permissions: ['read'] }] } });
    const quest = await questOf(copy.id);

    await expectOmitted(s.invitee, copy.id, quest.id);
    await expectOmitted(s.third, copy.id, quest.id);
  });
});

type UpdateAdapters = Parameters<typeof sessionService.updateSession>[2];

const updatePins = async (userId: string, id: string, knowledgeIds: string[], knowledgeIdsMode?: 'add' | 'remove') =>
  sessionService.updateSession(
    (await User.findById(userId))!,
    { id, knowledgeIds, knowledgeIdsMode, propagateToProjects: false },
    {
      db: { sessions: sessionRepository, projects: {}, fabFiles: fabFileRepository, caches: {} },
      logger: console,
    } as unknown as UpdateAdapters
  );

/** The default send: this message's attachments are pinned to the notebook. */
const sendAttached = async (userId: string, messageFileIds: string[], sessionId?: string) =>
  (
    await getOrCreateSession({
      sessionId,
      user: (await User.findById(userId))!,
      messageFileIds,
      logger: console as never,
    })
  ).sessionId;

const marksOf = async (sessionId: string) => [...((await Session.findById(sessionId))!.ownerPinnedFileIds ?? [])];

const createPdf = (userId: string) => createFile(userId, { fileName: 'secret-plan.pdf', mimeType: 'application/pdf' });

async function sessionList(userId: string, sessionId: string) {
  const responses = [
    await call(v1SessionFiles, userId, `/api/v1/sessions/${sessionId}/files`, sessionId),
    await call(legacySessionFiles, userId, `/api/sessions/${sessionId}/files`, sessionId),
  ];
  expect(responses[0].status).toBe(responses[1].status);
  expect(responses[0].omitted).toBe(responses[1].omitted);
  const [{ status, omitted, raw, body }] = responses;
  const files = (status === 200 ? (Array.isArray(body) ? body : body.files) : []) as Record<string, unknown>[];
  return { status, omitted, raw, ids: files.map(f => f.id), files };
}

const expectCountedOnly = async (userId: string, sessionId: string, count = 1) => {
  const list = await sessionList(userId, sessionId);
  expect(list).toMatchObject({ status: 200, ids: [], omitted: String(count) });
  expect(list.raw).not.toContain('secret-plan');
};

/** An owner's empty notebook shared with an editor, a read-only invitee and a Space. */
async function notebook() {
  const s = await scene();
  await Quest.collection.deleteMany({});
  await Session.updateOne(
    { _id: s.sessionId },
    {
      $set: {
        users: [
          { userId: s.invitee, permissions: ['read', 'update'] },
          { userId: s.third, permissions: ['read'] },
        ],
      },
    }
  );
  const pdf = await createPdf(s.owner);
  // The editor can read the file itself, so their own pin of it is accepted.
  await FabFile.updateOne({ _id: pdf }, { $set: { users: [{ userId: s.invitee, permissions: ['read'] }] } });
  return { ...s, editor: s.invitee, reader: s.third, pdf };
}

describe('pinned files a notebook opens to its readers', () => {
  it.each(['reader', 'member', 'editor'] as const)("opens the owner's attached PDF to a %s", async who => {
    const s = await notebook();
    await sendAttached(s.owner, [s.pdf], s.sessionId);

    const list = await sessionList(s[who], s.sessionId);

    expect(list).toMatchObject({ status: 200, ids: [s.pdf], omitted: '0' });
    // An editor who can already read the file is listed it in full.
    if (who !== 'editor') expect(list.files[0]).not.toHaveProperty('userId');
  });

  it("opens the owner's PDF attached on a new notebook's first message", async () => {
    const s = await notebook();
    const sessionId = await sendAttached(s.owner, [s.pdf]);
    await Session.updateOne({ _id: sessionId }, { $set: { users: [{ userId: s.reader, permissions: ['read'] }] } });

    expect(await sessionList(s.reader, sessionId)).toMatchObject({ ids: [s.pdf], omitted: '0' });
  });

  it('opens a file the owner added to an existing notebook', async () => {
    const s = await notebook();
    await updatePins(s.owner, s.sessionId, [s.pdf], 'add');

    expect(await sessionList(s.member, s.sessionId)).toMatchObject({ ids: [s.pdf], omitted: '0' });
  });

  it('404s an outsider, a removed member and a removed share', async () => {
    const s = await notebook();
    await updatePins(s.owner, s.sessionId, [s.pdf], 'add');
    expect((await sessionList(s.outsider, s.sessionId)).status).toBe(404);

    await Space.updateOne({ _id: s.spaceId }, { $set: { members: [] } });
    expect((await sessionList(s.member, s.sessionId)).status).toBe(404);

    await Session.updateOne({ _id: s.sessionId }, { $set: { users: [] } });
    expect((await sessionList(s.reader, s.sessionId)).status).toBe(404);
  });

  it("does not open the owner's file that an editor pinned", async () => {
    const s = await notebook();
    await updatePins(s.editor, s.sessionId, [s.pdf], 'add');

    expect(await marksOf(s.sessionId)).toEqual([]);
    await expectCountedOnly(s.member, s.sessionId);
  });

  it("does not open an editor's own file", async () => {
    const s = await notebook();
    await updatePins(s.editor, s.sessionId, [await createPdf(s.editor)], 'add');

    expect(await marksOf(s.sessionId)).toEqual([]);
    await expectCountedOnly(s.member, s.sessionId);
  });

  it('does not open a file the owner marked but does not own', async () => {
    const s = await notebook();
    const theirs = await createPdf(s.editor);
    await Session.updateOne({ _id: s.sessionId }, { $set: { knowledgeIds: [theirs], ownerPinnedFileIds: [theirs] } });

    await expectCountedOnly(s.member, s.sessionId);
  });

  it('does not open a file that is marked but no longer pinned', async () => {
    const s = await notebook();
    await Session.updateOne({ _id: s.sessionId }, { $set: { knowledgeIds: [], ownerPinnedFileIds: [s.pdf] } });

    expect(await sessionList(s.member, s.sessionId)).toMatchObject({ ids: [], omitted: '0' });

    // Still listed through a message, so only the pin condition keeps it closed.
    await createMessage(s.sessionId, [s.pdf], s.editor);
    await expectCountedOnly(s.member, s.sessionId);
  });

  it('counts a file pinned without a record of who pinned it', async () => {
    const s = await notebook();
    await Session.updateOne({ _id: s.sessionId }, { $set: { knowledgeIds: [s.pdf] } });

    await expectCountedOnly(s.member, s.sessionId);
  });

  it('opens and removes a pin stored in the other hex case', async () => {
    const s = await notebook();
    await updatePins(s.owner, s.sessionId, [s.pdf], 'add');
    await Session.collection.updateMany({}, { $set: { knowledgeIds: [s.pdf.toUpperCase()] } });
    expect(await sessionList(s.member, s.sessionId)).toMatchObject({ ids: [s.pdf], omitted: '0' });

    await updatePins(s.owner, s.sessionId, [s.pdf], 'remove');
    expect(await marksOf(s.sessionId)).toEqual([]);
  });

  it('stays closed after the owner removes it and an editor adds it back', async () => {
    const s = await notebook();
    await updatePins(s.owner, s.sessionId, [s.pdf], 'add');
    await updatePins(s.owner, s.sessionId, [s.pdf], 'remove');
    await updatePins(s.editor, s.sessionId, [s.pdf], 'add');

    await expectCountedOnly(s.member, s.sessionId);
  });

  it("drops the record when an editor's full-list save removes the file", async () => {
    const s = await notebook();
    await updatePins(s.owner, s.sessionId, [s.pdf], 'add');
    await updatePins(s.editor, s.sessionId, []);
    await updatePins(s.editor, s.sessionId, [s.pdf], 'add');

    await expectCountedOnly(s.member, s.sessionId);
  });

  it("adds no record for an owner's full-list save", async () => {
    const s = await notebook();
    await updatePins(s.editor, s.sessionId, [s.pdf], 'add');
    await updatePins(s.owner, s.sessionId, [s.pdf, await createPdf(s.owner)]);

    expect(await marksOf(s.sessionId)).toEqual([]);
    await expectCountedOnly(s.member, s.sessionId, 2);
  });

  it.each([
    [
      'send (try again, edit, re-prompt)',
      async (u: string, id: string, ids: string[]) => void (await sendAttached(u, ids, id)),
    ],
    ['agent run', async (u: string, id: string, ids: string[]) => void (await agentStart(u, id, ids, true))],
  ])("does not open a file an editor's message named after the owner's %s", async (_kind, resend) => {
    const s = await notebook();
    await createMessage(s.sessionId, [s.pdf], s.editor);

    await resend(s.owner, s.sessionId, [s.pdf]);

    expect([...(await Session.findById(s.sessionId))!.knowledgeIds!]).toEqual([s.pdf]);
    expect(await marksOf(s.sessionId)).toEqual([]);
    await expectCountedOnly(s.member, s.sessionId);
  });

  it('records the agent run pin of a newly attached file', async () => {
    const s = await notebook();
    await agentStart(s.owner, s.sessionId, [s.pdf], true);

    expect(await marksOf(s.sessionId)).toEqual([s.pdf]);
  });

  it('opens nothing on a copy by an editor, and keeps the file open on a copy by the owner', async () => {
    const s = await notebook();
    await sendAttached(s.owner, [s.pdf], s.sessionId);
    const messageId = await createMessage(s.sessionId, []);
    const adapters = {
      db: {
        users: userRepository,
        sessions: sessionRepository,
        fabFiles: fabFileRepository,
        organizations: organizationRepository,
        chatHistories: questRepository,
      },
      workspaceSurfaces: {},
      workspaceSessionSettings: {},
    } as never;
    const shareWithMember = (id: string) =>
      Session.updateOne({ _id: id }, { $set: { users: [{ userId: s.member, permissions: ['read'] }] } });

    const theirs = await sessionService.cloneSession(s.editor, { id: s.sessionId }, adapters);
    expect(await marksOf(theirs.id)).toEqual([]);
    await shareWithMember(theirs.id);
    await expectCountedOnly(s.member, theirs.id);

    for (const copy of [
      await sessionService.cloneSession(s.owner, { id: s.sessionId }, adapters),
      await sessionService.forkSession(s.owner, { sessionId: s.sessionId, messageId }, adapters),
      await sessionService.snipSession(s.owner, { sessionId: s.sessionId, messageId }, adapters),
    ]) {
      await shareWithMember(copy.id);
      expect(await sessionList(s.member, copy.id)).toMatchObject({ ids: [s.pdf], omitted: '0' });
    }
  });
});
