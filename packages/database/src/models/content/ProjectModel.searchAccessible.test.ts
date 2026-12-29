import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer } from '../../__test__/createMongoServer';
import { Project, projectRepository } from './ProjectModel';

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
  await Project.syncIndexes();
});
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});
beforeEach(async () => {
  await Project.deleteMany({}, { hardDelete: true });
});

const OWNER = 'user-owner';
const OTHER = 'user-other';

const makeProject = (name: string, overrides: Record<string, unknown> = {}) =>
  Project.create({
    name,
    description: `${name} description`,
    userId: OWNER,
    sessionIds: [],
    fileIds: [],
    systemPrompts: [],
    users: [],
    groups: [],
    isGlobalRead: false,
    isGlobalWrite: false,
    ...overrides,
  });

const search = (limit = 10) =>
  projectRepository.searchAccessible(OWNER, '', {}, { page: 1, limit }, { by: 'name', direction: 'asc' });

const names = (result: Awaited<ReturnType<typeof search>>) => result.data.map(project => project.name);

describe('ProjectRepository.searchAccessible total', () => {
  it('counts live projects', async () => {
    await makeProject('a');
    await makeProject('b');

    const result = await search();

    expect(names(result)).toEqual(['a', 'b']);
    expect(result.total).toBe(2);
  });

  it('counts older projects stored without a deletedAt field', async () => {
    const legacy = await makeProject('legacy');
    await Project.collection.updateOne({ _id: legacy._id }, { $unset: { deletedAt: 1 } });
    await makeProject('new');

    const result = await search();

    expect(names(result)).toEqual(['legacy', 'new']);
    expect(result.total).toBe(2);
  });

  it('does not count a soft-deleted project', async () => {
    await makeProject('live');
    const deleted = await makeProject('deleted');
    await Project.deleteOne({ _id: deleted._id });
    expect((await Project.collection.findOne({ _id: deleted._id }))?.deletedAt).toBeInstanceOf(Date);

    const result = await search();

    expect(names(result)).toEqual(['live']);
    expect(result.total).toBe(1);
  });

  it('counts a project shared with the user, but not one that is not', async () => {
    await makeProject('mine');
    await makeProject('shared', { userId: OTHER, users: [{ userId: OWNER, permissions: ['read'] }] });
    await makeProject('unshared', { userId: OTHER });

    const result = await search();

    expect(names(result)).toEqual(['mine', 'shared']);
    expect(result.total).toBe(2);
  });

  it('returns the full count when limit is smaller than the number of matches', async () => {
    for (const name of ['a', 'b', 'c']) await makeProject(name);

    const result = await search(2);

    expect(names(result)).toEqual(['a', 'b']);
    expect(result.hasMore).toBe(true);
    expect(result.total).toBe(3);
  });
});
