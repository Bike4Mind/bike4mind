import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../__test__/createMongoServer';
import { SkillListingProposal } from './SkillListingProposalModel';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
  await SkillListingProposal.syncIndexes();
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

beforeEach(async () => {
  await SkillListingProposal.collection.deleteMany({});
});

const proposal = (over: Record<string, unknown> = {}) => ({
  listingId: 'l1',
  proposerUserId: 'u1',
  skillId: 's1',
  baseVersionId: 'v1',
  snapshot: { name: 'foo', description: 'd', body: 'b' },
  contentHash: 'h',
  ...over,
});

describe('SkillListingProposal indexes', () => {
  it('allows one open proposal per (listing, proposer)', async () => {
    await SkillListingProposal.create(proposal());
    await expect(SkillListingProposal.create(proposal())).rejects.toMatchObject({ code: 11000 });
    await expect(SkillListingProposal.create(proposal({ proposerUserId: 'u2' }))).resolves.toBeTruthy();
    await expect(SkillListingProposal.create(proposal({ listingId: 'l2' }))).resolves.toBeTruthy();
  });

  it('lets a proposer open a new one once the earlier one is decided', async () => {
    for (const status of ['accepted', 'declined', 'withdrawn', 'closed']) {
      await SkillListingProposal.create(proposal({ status }));
    }
    await expect(SkillListingProposal.create(proposal())).resolves.toBeTruthy();
    expect(await SkillListingProposal.countDocuments({ status: 'open' })).toBe(1);
  });

  it('declares the unique partial index and both listing and proposer lookups', async () => {
    const indexes = await SkillListingProposal.collection.indexes();
    const open = indexes.find(i => i.unique && i.key.listingId === 1 && i.key.proposerUserId === 1);
    expect(open?.partialFilterExpression).toEqual({ status: 'open' });
    expect(
      indexes.some(i => JSON.stringify(i.key) === JSON.stringify({ listingId: 1, status: 1, createdAt: -1 }))
    ).toBe(true);
    expect(indexes.some(i => JSON.stringify(i.key) === JSON.stringify({ proposerUserId: 1, createdAt: -1 }))).toBe(
      true
    );
  });

  it('caps the note at 2000 characters', async () => {
    await expect(SkillListingProposal.create(proposal({ note: 'x'.repeat(2001) }))).rejects.toThrow(/note/i);
  });
});
