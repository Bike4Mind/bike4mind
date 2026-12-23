import { crc32 } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import {
  createMongoReplSet,
  MONGO_TEST_TIMEOUT_MS,
  settleAutoIndexBuilds,
} from '../../../../packages/database/src/__test__/createMongoServer';

/**
 * Runs the real handler and importer over a real replica set: MongoDB rejects parallel operations
 * in one transaction, which the mocked suites cannot show.
 * Consumes the built dist, so `pnpm turbo:core:build` must be current.
 */

const h = vi.hoisted(() => ({ zip: Buffer.alloc(0) as Buffer, deleteObject: vi.fn() }));

vi.mock('./utils', () => ({ withContext: (fn: unknown) => fn }));
vi.mock('@bike4mind/fab-pipeline', () => ({
  S3Storage: class {
    getMetadata = async () => ({ size: h.zip.length });
    delete = h.deleteObject;
  },
}));
vi.mock('@bike4mind/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils')>()),
  S3Storage: class {
    getContentAsBuffer = async () => h.zip;
  },
}));
vi.mock('../websocket/utils', () => ({ sendToClient: vi.fn() }));
vi.mock('sst', () => ({
  Resource: { historyImportBucket: { name: 'history-bucket' }, websocket: { managementEndpoint: 'wss://test' } },
}));

import { importHistoryJobRepository, Quest, Session, User } from '@bike4mind/database';
import { dispatch } from './historyUploadComplete';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const BATCH_SIZE = 50;

/** A one-entry zip, stored uncompressed. */
const zipConversations = (conversations: unknown[]): Buffer => {
  const name = Buffer.from('conversations.json');
  const data = Buffer.from(JSON.stringify(conversations));
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt32LE(crc32(data), 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  local.copy(central, 16, 14, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + data.length, 16);
  return Buffer.concat([local, name, data, central, name, end]);
};

const CREATED_AT = '2025-01-01T00:00:00.000Z';

const claudeConversation = (index: number) => {
  const message = (sender: 'human' | 'assistant', text: string) => ({
    uuid: randomUUID(),
    text,
    content: [{ type: 'text', text }],
    sender,
    created_at: CREATED_AT,
    updated_at: CREATED_AT,
    attachments: [],
    files: [],
  });
  return {
    uuid: randomUUID(),
    name: `Conversation ${index}`,
    created_at: CREATED_AT,
    updated_at: CREATED_AT,
    account: { uuid: randomUUID() },
    chat_messages: [message('human', `question ${index}`), message('assistant', `answer ${index}`)],
  };
};

const openaiConversation = (index: number) => {
  const node = (id: string, parent: string | null, children: string[], role: string, text: string) => ({
    id,
    parent,
    children,
    message: {
      id,
      create_time: 1735689600,
      update_time: null,
      author: { role, name: null, metadata: {} },
      content: { content_type: 'text', parts: [text] },
      status: 'finished_successfully',
      end_turn: null,
      metadata: {},
      recipient: 'all',
    },
  });
  const [questionId, answerId] = [randomUUID(), randomUUID()];
  return {
    id: randomUUID(),
    title: `Conversation ${index}`,
    create_time: 1735689600,
    update_time: 1735689600,
    mapping: {
      [questionId]: node(questionId, null, [answerId], 'user', `question ${index}`),
      [answerId]: node(answerId, questionId, [], 'assistant', `answer ${index}`),
    },
  };
};

const listOf = <T>(count: number, build: (index: number) => T): T[] =>
  Array.from({ length: count }, (_, index) => build(index));

let server: Awaited<ReturnType<typeof createMongoReplSet>>;
let userId: string;

const importConversations = async (source: 'Claude' | 'OpenAI', conversations: unknown[]) => {
  h.zip = zipConversations(conversations);
  const key = `${userId}/${source}/${randomUUID()}.zip`;
  const event = { Records: [{ s3: { bucket: { name: 'history-bucket' }, object: { key } } }] };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  await (dispatch as unknown as (e: unknown, c: unknown, l: unknown) => Promise<void>)(event, {}, logger);
  return importHistoryJobRepository.findByS3Key(key);
};

const expectEveryConversationSaved = async (count: number) => {
  const sessions = await Session.find({ userId });
  expect(sessions.map(session => session.name).sort()).toEqual(listOf(count, i => `Conversation ${i}`).sort());
  for (const session of sessions) {
    const index = session.name.split(' ')[1];
    const quests = await Quest.find({ sessionId: session.id });
    expect(quests.map(quest => ({ prompt: quest.prompt, replies: [...(quest.replies ?? [])] }))).toEqual([
      { prompt: `question ${index}`, replies: [`answer ${index}`] },
    ]);
  }
};

beforeAll(async () => {
  server = await createMongoReplSet();
  await mongoose.connect(server.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
  // With one pooled connection the second of two parallel writes waits for a new one, and the
  // overlap this suite looks for never happens. Open several up front.
  await Promise.all(Array.from({ length: 10 }, () => Session.countDocuments()));
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

beforeEach(async () => {
  await Promise.all([User, Session, Quest].map(model => model.collection.deleteMany({})));
  h.deleteObject.mockReset().mockResolvedValue(undefined);
  const user = await User.create({ username: 'importer', name: 'Importer' });
  userId = user.id;
});

afterEach(() => {
  vi.restoreAllMocks();
});

// No retries: the integration lane's default of 2 could hide an intermittent transaction error.
describe('history import transaction', { retry: 0 }, () => {
  it.each<['Claude' | 'OpenAI', (index: number) => unknown]>([
    ['Claude', claudeConversation],
    ['OpenAI', openaiConversation],
  ])('saves every conversation of a multi-conversation %s export', async (source, build) => {
    const job = await importConversations(source, listOf(5, build));

    expect(job?.errorMessage).toBeUndefined();
    expect(job).toMatchObject({ status: 'completed', processedItems: 5, totalItems: 5 });
    await expectEveryConversationSaved(5);
  });

  it('saves an export larger than one batch', async () => {
    const count = BATCH_SIZE + 2;

    const job = await importConversations('Claude', listOf(count, claudeConversation));

    expect(job?.errorMessage).toBeUndefined();
    expect(job).toMatchObject({ status: 'completed', processedItems: count });
    await expectEveryConversationSaved(count);
  });

  it('keeps no conversation of a batch when one of them fails', async () => {
    const realBulkWrite = Quest.bulkWrite.bind(Quest);
    let writes = 0;
    vi.spyOn(Quest, 'bulkWrite').mockImplementation((async (...args: Parameters<typeof realBulkWrite>) => {
      writes++;
      if (writes === 3) throw new Error('message write failed');
      return realBulkWrite(...args);
    }) as typeof Quest.bulkWrite);

    const job = await importConversations('Claude', listOf(3, claudeConversation));

    expect(job).toMatchObject({ status: 'failed', errorMessage: 'message write failed' });
    expect(await Session.countDocuments({ userId })).toBe(0);
    expect(await Quest.countDocuments()).toBe(0);
  });
});
