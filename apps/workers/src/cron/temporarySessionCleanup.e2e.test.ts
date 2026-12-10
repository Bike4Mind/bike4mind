import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  AdminAuditLogModel,
  Artifact,
  ArtifactContent,
  ArtifactVersion,
  FabFile,
  Quest,
  Session,
} from '@bike4mind/database';
import { ADMIN_ASSISTANT_SURFACE, FabFileSourceType } from '@bike4mind/common';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../packages/database/src/__test__/createMongoServer';

const effects = vi.hoisted(() => ({ files: vi.fn(), media: vi.fn() }));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getFilesStorage: () => ({ delete: effects.files }),
  getGeneratedImageStorage: () => ({ delete: effects.media }),
  getPublishedArtifactsStorage: () => ({ deletePrefixPermanently: async () => undefined }),
}));
import { cleanupExpiredTemporarySessions } from './temporarySessionCleanup';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
const now = new Date('2026-11-30T12:00:00Z');
const expired = new Date('2026-10-30T12:00:00Z');
const recent = new Date('2026-11-29T12:00:00Z');
const closedPastGrace = new Date(now.getTime() - 2 * 3_600_000);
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

/** A user's own temporary chat (not the admin assistant's), last active at `updatedAt`. */
async function userTemporaryChat(updatedAt: Date, extra: Record<string, unknown> = {}) {
  const _id = new mongoose.Types.ObjectId();
  await Session.collection.insertOne({
    _id,
    userId: ownerId,
    name: 'disposable',
    retentionMode: 'temporary',
    users: [],
    groups: [],
    createdAt: updatedAt,
    updatedAt,
    deletedAt: null,
    ...extra,
  });
  return String(_id);
}

async function message(sessionId: string, extra: Record<string, unknown> = {}) {
  await Quest.collection.insertOne({
    sessionId,
    timestamp: expired,
    deletedAt: null,
    type: 'message',
    prompt: 'disposable',
    images: [mediaKey],
    ...extra,
  });
}

async function generatedFile(sessionId: string) {
  const { insertedId } = await FabFile.collection.insertOne({
    userId: ownerId,
    createdAt: expired,
    deletedAt: null,
    fileName: 'generated.png',
    filePath: `${new mongoose.Types.ObjectId()}.png`,
    sourceType: FabFileSourceType.TOOL_GENERATED,
    sourceMetadata: { sessionId, generatedCopyKey: mediaKey },
    users: [],
    tags: [],
    fileSize: 10,
  });
  return insertedId;
}

async function artifact(sessionId: string, extra: Record<string, unknown> = {}) {
  const id = `artifact-${new mongoose.Types.ObjectId()}`;
  await Artifact.collection.insertOne({
    id,
    sessionId,
    userId: ownerId,
    title: 'disposable',
    deletedAt: null,
    ...extra,
  });
  await ArtifactVersion.collection.insertOne({ artifactId: id, version: 1 });
  await ArtifactContent.collection.insertOne({ artifactId: id, version: 1, content: 'disposable' });
  return id;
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
  for (const model of [AdminAuditLogModel, Artifact, ArtifactContent, ArtifactVersion, FabFile, Quest, Session]) {
    await model.collection.deleteMany({});
  }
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

  // The web client soft-deletes a user's temporary chat as it is closed; the sweep erases it however new.
  it("erases a user's temporary chat once it is closed, with its messages and files", async () => {
    const closed = await userTemporaryChat(recent, { deletedAt: closedPastGrace });
    await message(closed);
    const fileId = await attachment(closed);

    await expect(run()).resolves.toEqual({ deleted: 1, failed: 0 });

    expect(await Session.collection.countDocuments({})).toBe(0);
    expect(await Quest.collection.countDocuments({ sessionId: closed })).toBe(0);
    expect(await FabFile.collection.findOne({ _id: fileId })).toMatchObject({ deletedAt: expect.any(Date) });
  });

  // Closing soft-deletes the attachment with the session (sessionService.deleteSession); its stored object must still go.
  it('removes the stored object of an attachment the close already soft-deleted', async () => {
    const closed = await userTemporaryChat(recent, { deletedAt: closedPastGrace });
    const fileId = await attachment(closed);
    await FabFile.collection.updateOne({ _id: fileId }, { $set: { deletedAt: closedPastGrace } });

    await expect(run()).resolves.toEqual({ deleted: 1, failed: 0 });

    expect(effects.files).toHaveBeenCalled();
  });

  it('keeps a just-closed chat until the grace period has passed, so in-flight work lands first', async () => {
    await userTemporaryChat(recent, { deletedAt: new Date(now.getTime() - 10 * 60_000) });

    await expect(run()).resolves.toEqual({ deleted: 0, failed: 0 });
    expect(await Session.collection.countDocuments({})).toBe(1);
  });

  // A tab that was killed never sends the close, so an idle chat goes after TEMPORARY_SESSION_IDLE_HOURS.
  it("erases a user's temporary chat left idle for a day, and keeps one in use", async () => {
    const idle = await userTemporaryChat(new Date(now.getTime() - 25 * 3_600_000));
    const inUse = await userTemporaryChat(new Date(now.getTime() - 3_600_000));

    await expect(run()).resolves.toEqual({ deleted: 1, failed: 0 });

    expect(await Session.collection.countDocuments({ _id: new mongoose.Types.ObjectId(idle) })).toBe(0);
    expect(await Session.collection.countDocuments({ _id: new mongoose.Types.ObjectId(inUse) })).toBe(1);
  });

  // The public API has no chat to close, so its temporary sessions keep the 30 days from creation.
  it.each([
    ['the public API', { channel: 'api', apiKeyId: 'key-1' }],
    ['the CLI', { channel: 'cli' }],
  ])('keeps a recent temporary session made through %s, deleted or idle, until its 30 days', async (_, origin) => {
    const api = { origin };
    await userTemporaryChat(recent, { ...api, deletedAt: closedPastGrace });
    await userTemporaryChat(new Date(now.getTime() - 25 * 3_600_000), api);
    const old = await userTemporaryChat(expired, api);

    await expect(run()).resolves.toEqual({ deleted: 1, failed: 0 });

    expect(await Session.collection.countDocuments({})).toBe(2);
    expect(await Session.collection.countDocuments({ _id: new mongoose.Types.ObjectId(old) })).toBe(0);
  });

  // The admin assistant keeps its own 30 days from creation, even once its session is deleted.
  it("keeps the admin assistant's recent sessions, closed or idle", async () => {
    const closed = await notebook(recent, 'temporary');
    await Session.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(closed) },
      { $set: { deletedAt: closedPastGrace } }
    );
    await notebook(new Date(now.getTime() - 25 * 3_600_000), 'temporary');

    await expect(run()).resolves.toEqual({ deleted: 0, failed: 0 });
    expect(await Session.collection.countDocuments({})).toBe(2);
  });

  it('keeps a closed user temporary chat under a legal hold', async () => {
    await userTemporaryChat(recent, { deletedAt: closedPastGrace, legalHold: true });

    await expect(run()).resolves.toEqual({ deleted: 0, failed: 0 });
    expect(await Session.collection.countDocuments({})).toBe(1);
  });

  it('keeps the session for the next run when its generated media could not be removed', async () => {
    const id = await notebook(expired, 'temporary');
    await message(id);
    effects.media.mockRejectedValue(new Error('storage unavailable'));

    await expect(run()).resolves.toEqual({ deleted: 0, failed: 0 });

    expect(await Session.collection.countDocuments({ _id: new mongoose.Types.ObjectId(id) })).toBe(1);
    expect(await Quest.collection.countDocuments({ sessionId: id })).toBe(1);
  });

  it("deletes the session's tool-generated files, so their media is purged too", async () => {
    const id = await notebook(expired, 'temporary');
    await message(id);
    const fileId = await generatedFile(id);

    await expect(run()).resolves.toEqual({ deleted: 1, failed: 0 });

    expect(await FabFile.collection.findOne({ _id: fileId })).toMatchObject({ deletedAt: expect.any(Date) });
    expect(effects.media).toHaveBeenCalledWith(mediaKey);
  });

  it("hard-deletes the session's artifacts with their versions and content", async () => {
    const id = await notebook(expired, 'temporary');
    const artifactId = await artifact(id, { retentionMode: 'temporary' });
    const kept = await artifact(await notebook(expired));

    await expect(run()).resolves.toEqual({ deleted: 1, failed: 0 });

    expect(await Artifact.collection.countDocuments({ id: artifactId })).toBe(0);
    expect(await ArtifactVersion.collection.countDocuments({ artifactId })).toBe(0);
    expect(await ArtifactContent.collection.countDocuments({ artifactId })).toBe(0);
    expect(await Artifact.collection.countDocuments({ id: kept })).toBe(1);
  });

  it('keeps a held session with its messages and files untouched', async () => {
    const id = await notebook(expired, 'temporary');
    await Session.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { legalHold: true } });
    await message(id);
    const fileId = await attachment(id);

    await expect(run()).resolves.toEqual({ deleted: 0, failed: 0 });

    expect(await Session.collection.countDocuments({ _id: new mongoose.Types.ObjectId(id) })).toBe(1);
    expect(await Quest.collection.countDocuments({ sessionId: id })).toBe(1);
    expect(await FabFile.collection.findOne({ _id: fileId })).toMatchObject({ deletedAt: null });
    expect(effects.files).not.toHaveBeenCalled();
    expect(effects.media).not.toHaveBeenCalled();
  });

  it('keeps the whole session when one of its messages is held', async () => {
    const id = await notebook(expired, 'temporary');
    await message(id, { legalHold: true });
    const fileId = await attachment(id);

    await expect(run()).resolves.toEqual({ deleted: 0, failed: 0 });

    expect(await Session.collection.countDocuments({ _id: new mongoose.Types.ObjectId(id) })).toBe(1);
    expect(await Quest.collection.countDocuments({ sessionId: id })).toBe(1);
    expect(await FabFile.collection.findOne({ _id: fileId })).toMatchObject({ deletedAt: null });
  });

  it('keeps the whole session when one of its attachments is held', async () => {
    const id = await notebook(expired, 'temporary');
    const fileId = await attachment(id);
    await FabFile.collection.updateOne({ _id: fileId }, { $set: { legalHold: true } });

    await expect(run()).resolves.toEqual({ deleted: 0, failed: 0 });

    expect(await Session.collection.countDocuments({ _id: new mongoose.Types.ObjectId(id) })).toBe(1);
    expect(await FabFile.collection.findOne({ _id: fileId })).toMatchObject({ deletedAt: null });
    expect(effects.files).not.toHaveBeenCalled();
  });

  it('keeps the whole session when one of its generated files is held', async () => {
    const id = await notebook(expired, 'temporary');
    const fileId = await generatedFile(id);
    await FabFile.collection.updateOne({ _id: fileId }, { $set: { legalHold: true } });

    await expect(run()).resolves.toEqual({ deleted: 0, failed: 0 });

    expect(await Session.collection.countDocuments({ _id: new mongoose.Types.ObjectId(id) })).toBe(1);
    expect(await FabFile.collection.findOne({ _id: fileId })).toMatchObject({ deletedAt: null });
    expect(effects.media).not.toHaveBeenCalled();
  });
});
