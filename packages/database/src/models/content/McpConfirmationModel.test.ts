import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../__test__/createMongoServer';
import { MCP_CONFIRMATION_TTL_MS, McpConfirmationModel, mcpConfirmationRepository } from './McpConfirmationModel';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let server: Awaited<ReturnType<typeof createMongoServer>>;
beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
  await McpConfirmationModel.init();
}, MONGO_TEST_TIMEOUT_MS);
afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});
beforeEach(async () => {
  await McpConfirmationModel.deleteMany({});
});

const NOW = new Date('2026-11-18T00:00:00.000Z');
const LATER = new Date(NOW.getTime() + MCP_CONFIRMATION_TTL_MS + 1);
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const create = () =>
  mcpConfirmationRepository.create(
    {
      userId: 'owner',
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

  it('lets exactly one of two concurrent claims win', async () => {
    const { _id } = await create();
    const results = await Promise.all([
      mcpConfirmationRepository.claim(_id, 'owner', NOW),
      mcpConfirmationRepository.claim(_id, 'owner', NOW),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results.find(Boolean)?.status).toBe('executing');
  });

  it('refuses a claim after expiry or by another user', async () => {
    const { _id } = await create();
    expect(await mcpConfirmationRepository.claim(_id, 'owner', LATER)).toBeNull();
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
    expect((await mcpConfirmationRepository.withdraw(b._id, { userId: 'owner' }, NOW))?.status).toBe('withdrawn');
  });

  it('declines a pending action once, for its owner only', async () => {
    const { _id } = await create();
    expect(await mcpConfirmationRepository.decline(_id, 'someone-else', NOW)).toBeNull();
    const declined = await mcpConfirmationRepository.decline(_id, 'owner', NOW);
    expect(declined?.status).toBe('declined');
    expect(declined?.decidedAt?.getTime()).toBe(NOW.getTime());
    expect(await mcpConfirmationRepository.decline(_id, 'owner', NOW)).toBeNull();
    expect(await mcpConfirmationRepository.claim(_id, 'owner', NOW)).toBeNull();
  });

  it('settles only an executing action', async () => {
    const { _id } = await create();
    await mcpConfirmationRepository.settle(_id, { status: 'approved', result: { public_id: 'pg1' } });
    expect((await mcpConfirmationRepository.findById(_id))?.status).toBe('pending');

    await mcpConfirmationRepository.claim(_id, 'owner', NOW);
    await mcpConfirmationRepository.settle(_id, { status: 'failed', error: 'confirmation_stale' });
    const settled = await mcpConfirmationRepository.findById(_id);
    expect(settled?.status).toBe('failed');
    expect(settled?.error).toBe('confirmation_stale');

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
});
