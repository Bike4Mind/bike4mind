import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { User } from '../auth/UserModel';
import { createMongoReplSet, settleAutoIndexBuilds, MONGO_TEST_TIMEOUT_MS } from '../../__test__/createMongoServer';
import {
  MCP_CONFIRMATION_EXECUTION_BOUND_MS,
  MCP_CONFIRMATION_OUTCOME_UNKNOWN,
  MCP_CONFIRMATION_TTL_MS,
  McpConfirmationModel,
  mcpConfirmationRepository,
} from './McpConfirmationModel';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let server: Awaited<ReturnType<typeof createMongoReplSet>>;
beforeAll(async () => {
  server = await createMongoReplSet();
  await mongoose.connect(server.getUri());
  await settleAutoIndexBuilds(mongoose);
  await McpConfirmationModel.init();
}, MONGO_TEST_TIMEOUT_MS);
afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});
const OWNER = '65a000000000000000000001';
beforeEach(async () => {
  await McpConfirmationModel.deleteMany({});
  await User.deleteMany({ _id: OWNER });
  await User.collection.insertOne({
    _id: new mongoose.Types.ObjectId(OWNER),
    username: 'confirmation-owner',
    email: 'confirmation-owner@example.test',
    __v: 0,
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

const NOW = new Date('2026-11-18T00:00:00.000Z');
const LATER = new Date(NOW.getTime() + MCP_CONFIRMATION_TTL_MS + 1);
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const create = (userId = OWNER) =>
  mcpConfirmationRepository.create(
    {
      userId,
      credentialKeyId: 'key-1',
      operation: 'updateSettings',
      publicId: 'pg1',
      frozen: { params: { patch: { visibility: 'public' } } },
      summary: { title: 'Page', from: 'private', to: 'public' },
      allowanceActionId: 'action-1',
    },
    NOW
  );

describe('mcpConfirmationRepository', () => {
  it('creates a pending action that expires in an hour and is purged a week later', async () => {
    const doc = await create();
    expect(doc.status).toBe('pending');
    expect(doc.expiresAt.getTime()).toBe(NOW.getTime() + MCP_CONFIRMATION_TTL_MS);
    expect(doc.purgeAt.getTime()).toBe(doc.expiresAt.getTime() + WEEK_MS);
    expect(doc.allowanceActionId).toBe('action-1');
    expect(doc._id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('persists the canonical creator key used by account erasure', async () => {
    const doc = await create(OWNER.toUpperCase());
    expect(doc.userId).toBe(OWNER);
    expect(await McpConfirmationModel.countDocuments({ userId: OWNER })).toBe(1);
  });

  it('refuses a missing or purge-started creator without inserting confirmation data', async () => {
    await User.updateOne({ _id: OWNER }, { $set: { 'deletion.purgeStartedAt': new Date() } });
    await expect(create()).rejects.toThrow('The account is unavailable');
    expect(await McpConfirmationModel.countDocuments({})).toBe(0);
    await User.deleteOne({ _id: OWNER });
    await expect(create()).rejects.toThrow('The account is unavailable');
    expect(await McpConfirmationModel.countDocuments({})).toBe(0);
  });

  it('rolls back the inserted action and creator fence if create loses its acknowledgement', async () => {
    const originalCreate = McpConfirmationModel.create;
    vi.spyOn(McpConfirmationModel, 'create').mockImplementationOnce(async (...args) => {
      await originalCreate.apply(McpConfirmationModel, args);
      throw new Error('injected create acknowledgement failure');
    });
    await expect(create()).rejects.toThrow('injected create acknowledgement failure');
    expect(await McpConfirmationModel.countDocuments({})).toBe(0);
    expect(await User.collection.findOne({ _id: new mongoose.Types.ObjectId(OWNER) })).toMatchObject({ __v: 0 });
  });

  it('lets exactly one of two concurrent claims win', async () => {
    const { _id } = await create();
    const results = await Promise.all([
      mcpConfirmationRepository.claim(_id, OWNER, NOW),
      mcpConfirmationRepository.claim(_id, OWNER, NOW),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results.find(Boolean)?.status).toBe('executing');
  });

  it('refuses a claim after expiry or by another user', async () => {
    const { _id } = await create();
    expect(await mcpConfirmationRepository.claim(_id, OWNER, LATER)).toBeNull();
    expect(await mcpConfirmationRepository.claim(_id, 'someone-else', NOW)).toBeNull();
    expect((await mcpConfirmationRepository.findById(_id))?.status).toBe('pending');
  });

  it('withdraws only for the key that asked, or the owner', async () => {
    const a = await create();
    expect(await mcpConfirmationRepository.withdraw(a._id, { credentialKeyId: 'key-2' }, NOW)).toBeNull();
    expect((await mcpConfirmationRepository.withdraw(a._id, { credentialKeyId: 'key-1' }, NOW))?.status).toBe(
      'withdrawn'
    );
    const b = await create();
    expect(await mcpConfirmationRepository.withdraw(b._id, { userId: 'someone-else' }, NOW)).toBeNull();
    expect((await mcpConfirmationRepository.withdraw(b._id, { userId: OWNER }, NOW))?.status).toBe('withdrawn');
  });

  it('declines a pending action once, for its owner only', async () => {
    const { _id } = await create();
    expect(await mcpConfirmationRepository.decline(_id, 'someone-else', NOW)).toBeNull();
    const declined = await mcpConfirmationRepository.decline(_id, OWNER, NOW);
    expect(declined?.status).toBe('declined');
    expect(declined?.decidedAt?.getTime()).toBe(NOW.getTime());
    expect(await mcpConfirmationRepository.decline(_id, OWNER, NOW)).toBeNull();
    expect(await mcpConfirmationRepository.claim(_id, OWNER, NOW)).toBeNull();
  });

  it('settles only an executing action', async () => {
    const { _id } = await create();
    await mcpConfirmationRepository.settle(_id, { status: 'approved', result: { public_id: 'pg1' } });
    expect((await mcpConfirmationRepository.findById(_id))?.status).toBe('pending');

    await mcpConfirmationRepository.claim(_id, OWNER, NOW);
    await mcpConfirmationRepository.settle(_id, {
      status: 'failed',
      errorCode: 'confirmation_stale',
      error: 'The page changed',
    });
    const settled = await mcpConfirmationRepository.findById(_id);
    expect(settled).toMatchObject({ status: 'failed', errorCode: 'confirmation_stale', error: 'The page changed' });

    await mcpConfirmationRepository.settle(_id, { status: 'approved', result: {} });
    expect((await mcpConfirmationRepository.findById(_id))?.status).toBe('failed');
  });

  it('expires a due action for exactly one of two concurrent callers', async () => {
    const { _id } = await create();
    expect(await mcpConfirmationRepository.expireIfDue(_id, NOW)).toBeNull();
    const results = await Promise.all([
      mcpConfirmationRepository.expireIfDue(_id, LATER),
      mcpConfirmationRepository.expireIfDue(_id, LATER),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await mcpConfirmationRepository.findById(_id))?.status).toBe('expired');
  });

  it('fails an action stuck executing past the bound, once, with an unknown outcome', async () => {
    const { _id } = await create();
    await mcpConfirmationRepository.claim(_id, OWNER, NOW);
    const justInside = new Date(NOW.getTime() + MCP_CONFIRMATION_EXECUTION_BOUND_MS - 1);
    expect(await mcpConfirmationRepository.failIfStuck(_id, justInside)).toBeNull();

    const past = new Date(NOW.getTime() + MCP_CONFIRMATION_EXECUTION_BOUND_MS);
    const results = await Promise.all([
      mcpConfirmationRepository.failIfStuck(_id, past),
      mcpConfirmationRepository.failIfStuck(_id, past),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await mcpConfirmationRepository.findById(_id)).toMatchObject({
      status: 'failed',
      errorCode: MCP_CONFIRMATION_OUTCOME_UNKNOWN,
    });
    // A late settle from the request that died does not overwrite it.
    await mcpConfirmationRepository.settle(_id, { status: 'approved', result: {} });
    expect((await mcpConfirmationRepository.findById(_id))?.status).toBe('failed');
  });

  it('reports an allowance entry in use while a live pending sibling holds it', async () => {
    const c1 = await create();
    const c2 = await create();
    const inUse = (at: Date) => mcpConfirmationRepository.allowanceInUse(OWNER, 'action-1', c2._id, at);
    expect(await inUse(NOW)).toBe(true);
    expect(await inUse(LATER)).toBe(false);
    await mcpConfirmationRepository.decline(c1._id, OWNER, NOW);
    expect(await inUse(NOW)).toBe(false);
  });

  it('reports an allowance entry in use while a sibling holding it ran, runs or may have run', async () => {
    const c1 = await create();
    const c2 = await create();
    await mcpConfirmationRepository.withdraw(c2._id, { credentialKeyId: 'key-1' }, NOW);
    const inUse = () => mcpConfirmationRepository.allowanceInUse(OWNER, 'action-1', c2._id, LATER);
    await mcpConfirmationRepository.claim(c1._id, OWNER, NOW);
    expect(await inUse()).toBe(true);
    await mcpConfirmationRepository.settle(c1._id, { status: 'approved', result: {} });
    expect(await inUse()).toBe(true);
    expect(await mcpConfirmationRepository.allowanceInUse(OWNER, 'action-1', c1._id, LATER)).toBe(false);
    expect(await mcpConfirmationRepository.allowanceInUse(OWNER, 'action-2', c2._id, LATER)).toBe(false);
    expect(await mcpConfirmationRepository.allowanceInUse('someone-else', 'action-1', c2._id, LATER)).toBe(false);

    await McpConfirmationModel.updateOne(
      { _id: c1._id },
      { $set: { status: 'failed', errorCode: MCP_CONFIRMATION_OUTCOME_UNKNOWN } }
    );
    expect(await inUse()).toBe(true);
    await McpConfirmationModel.updateOne({ _id: c1._id }, { $set: { errorCode: 'confirmation_stale' } });
    expect(await inUse()).toBe(false);
  });
});
