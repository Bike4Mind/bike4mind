import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import { attachSpaceReach } from '@bike4mind/common';
import { createMongoServer } from '../../__test__/createMongoServer';
import { Agent, agentRepository } from './AgentModel';

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
  await Agent.syncIndexes();
});
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});
beforeEach(async () => {
  await Agent.deleteMany({}, { hardDelete: true });
});

const plain = { id: 'member-1', groups: [] as string[] };
const member = (spaceIds: string[], organizationIds: string[] = []) =>
  attachSpaceReach({ ...plain }, { spaceIds, organizationIds });

const makeAgent = (name: string, overrides: Record<string, unknown> = {}) =>
  Agent.create({
    name,
    description: `${name} description`,
    userId: 'owner-1',
    triggerWords: ['@help'],
    capabilities: ['{}'],
    ...overrides,
  });

const spaceShare = (spaceId = 'space-1') => ({ spaces: [{ spaceId, permissions: ['read'] }] });
const page = (user: typeof plain) => agentRepository.listAccessibleAfterId(user, { limit: 10 });
const search = (user: typeof plain) =>
  agentRepository.searchAccessible(user, '', {}, { page: 1, limit: 10 }, { by: 'createdAt', direction: 'asc' });

describe('Agent Space shares', () => {
  it('lists and opens an agent shared with a Space for a member with reach', async () => {
    const shared = await makeAgent('shared', spaceShare());
    expect((await page(member(['space-1']))).data.map(agent => String(agent.id))).toEqual([shared.id]);
    expect((await search(member(['space-1']))).data.map(agent => String(agent.id))).toEqual([shared.id]);
    expect((await agentRepository.shareable.findAccessibleById(member(['space-1']), shared.id))?.id).toBe(shared.id);
  });

  it('excludes it without reach, and for a different Space', async () => {
    const shared = await makeAgent('shared', spaceShare());
    expect((await page(plain)).data).toEqual([]);
    expect((await search(plain)).data).toEqual([]);
    expect(await agentRepository.shareable.findAccessibleById(plain, shared.id)).toBeNull();
    expect((await page(member(['space-2']))).data).toEqual([]);
  });

  it('grants no update or share access through a Space share', async () => {
    const shared = await makeAgent('shared', spaceShare());
    expect(await agentRepository.shareable.findUpdateAccessById(member(['space-1']), shared.id)).toBeNull();
    expect(await agentRepository.shareable.findShareAccessById(member(['space-1']), shared.id)).toBeNull();
  });

  it('keeps a soft-deleted agent out of the Space arm', async () => {
    const shared = await makeAgent('shared', spaceShare());
    await agentRepository.delete(shared.id);
    expect((await page(member(['space-1']))).data).toEqual([]);
  });

  it('stores only read on a Space share', async () => {
    await expect(makeAgent('bad', { spaces: [{ spaceId: 'space-1', permissions: ['update'] }] })).rejects.toThrow();
  });
});

describe('agentRepository.removeSpaceShares', () => {
  it('pulls only that Space from every agent and leaves updatedAt alone', async () => {
    const both = await makeAgent('both', {
      spaces: [
        { spaceId: 'space-1', permissions: ['read'] },
        { spaceId: 'space-2', permissions: ['read'] },
      ],
    });
    const other = await makeAgent('other', spaceShare('space-2'));
    const stored = async (id: string) => (await Agent.findById(id).lean())!;
    const before = (await stored(both.id)).updatedAt;
    await new Promise(resolve => setTimeout(resolve, 5));

    expect(await agentRepository.removeSpaceShares('space-1')).toBe(1);

    expect((await stored(both.id)).spaces?.map(row => row.spaceId)).toEqual(['space-2']);
    expect((await stored(other.id)).spaces?.map(row => row.spaceId)).toEqual(['space-2']);
    expect((await stored(both.id)).updatedAt).toEqual(before);
  });
});
