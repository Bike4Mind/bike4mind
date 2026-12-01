import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { AdminAuditLogModel, FabFile, Quest, Session } from '@bike4mind/database';
import { ADMIN_ASSISTANT_SURFACE } from '@bike4mind/common';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../packages/database/src/__test__/createMongoServer';

const effects = vi.hoisted(() => ({ files: vi.fn(), media: vi.fn() }));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getFilesStorage: () => ({ delete: effects.files }),
  getGeneratedImageStorage: () => ({ delete: effects.media }),
}));
import { cleanupExpiredTemporarySessions } from './temporarySessionCleanup';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
const now = new Date('2026-11-30T12:00:00Z');
const expired = new Date('2026-10-30T12:00:00Z');
const recent = new Date('2026-11-29T12:00:00Z');
const ownerId = new mongoose.Types.ObjectId().toString();
const mediaKey = '12345678-1234-1234-1234-123456789abc.png';
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), log: vi.fn() };
let database: MongoMemoryReplSet;

async function notebook(createdAt: Date, retentionMode?: 'temporary') {
  const _id = new mongoose.Types.ObjectId();
  await Session.collection.insertOne({
    _id,
    userId: ownerId,
    name: 'disposable',
    surface: retentionMode ? ADMIN_ASSISTANT_SURFACE : undefined,
    ...(retentionMode ? { retentionMode } : {}),
    users: [],
    groups: [],
    createdAt,
    deletedAt: null,
  });
  return String(_id);
}

async function message(sessionId: string) {
  await Quest.collection.insertOne({
    sessionId,
    timestamp: expired,
    deletedAt: null,
    type: 'message',
    prompt: 'disposable',
    images: [mediaKey],
  });
}

async function attachment(sessionId: string) {
  const { insertedId } = await FabFile.collection.insertOne({
    userId: ownerId,
    sessionId,
    createdAt: expired,
    deletedAt: null,
    fileName: 'disposable.txt',
    filePath: `${new mongoose.Types.ObjectId()}.txt`,
    users: [],
    tags: [],
    fileSize: 10,
  });
  return insertedId;
}

const run = () => cleanupExpiredTemporarySessions({ now, deadline: Date.now() + 30_000, logger: logger as never });

beforeAll(async () => {
  database = await createMongoReplSet();
  await mongoose.connect(database.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await database?.stop();
});
beforeEach(async () => {
  vi.clearAllMocks();
  effects.files.mockReset().mockResolvedValue(undefined);
  effects.media.mockReset().mockResolvedValue(undefined);
  for (const model of [AdminAuditLogModel, FabFile, Quest, Session]) await model.collection.deleteMany({});
});

describe('cleanupExpiredTemporarySessions', () => {
  it('hard-deletes an expired temporary session with its messages, attachments and generated media', async () => {
    const id = await notebook(expired, 'temporary');
    await message(id);
    const fileId = await attachment(id);

    await expect(run()).resolves.toEqual({ deleted: 1, failed: 0 });

    expect(await Session.collection.countDocuments({ _id: new mongoose.Types.ObjectId(id) })).toBe(0);
    expect(await Quest.collection.countDocuments({ sessionId: id })).toBe(0);
    expect(await FabFile.collection.findOne({ _id: fileId })).toMatchObject({ deletedAt: expect.any(Date) });
    expect(effects.files).toHaveBeenCalled();
    expect(effects.media).toHaveBeenCalledWith(mediaKey);
  });

  it('also reaches a temporary session the admin already deleted', async () => {
    const id = await notebook(expired, 'temporary');
    await Session.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { deletedAt: recent } });

    await expect(run()).resolves.toEqual({ deleted: 1, failed: 0 });
    expect(await Session.collection.countDocuments({})).toBe(0);
  });

  it('keeps recent temporary sessions, every standard session and the admin audit log', async () => {
    const fresh = await notebook(recent, 'temporary');
    const standard = await notebook(expired);
    await message(standard);
    await AdminAuditLogModel.collection.insertOne({ action: 'disposable', timestamp: expired });

    await expect(run()).resolves.toEqual({ deleted: 0, failed: 0 });

    expect(await Session.collection.countDocuments({})).toBe(2);
    expect(await Session.collection.countDocuments({ _id: new mongoose.Types.ObjectId(fresh) })).toBe(1);
    expect(await Quest.collection.countDocuments({ sessionId: standard })).toBe(1);
    expect(await AdminAuditLogModel.collection.countDocuments({})).toBe(1);
    expect(effects.media).not.toHaveBeenCalled();
  });

  it('keeps the session for the next run when its generated media could not be removed', async () => {
    const id = await notebook(expired, 'temporary');
    await message(id);
    effects.media.mockRejectedValue(new Error('storage unavailable'));

    await expect(run()).resolves.toEqual({ deleted: 0, failed: 0 });

    expect(await Session.collection.countDocuments({ _id: new mongoose.Types.ObjectId(id) })).toBe(1);
    expect(await Quest.collection.countDocuments({ sessionId: id })).toBe(1);
  });
});
