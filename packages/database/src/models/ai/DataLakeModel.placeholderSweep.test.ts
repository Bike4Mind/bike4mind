import { describe, it, expect } from 'vitest';
import { DataLakeModel, dataLakeRepository } from './DataLakeModel';
import { setupMongoTest } from '../../__test__/utils';

const PLACEHOLDER = 'New GitHub data lake';
const day = 24 * 60 * 60 * 1000;

async function seed(slug: string, fields: Record<string, unknown> = {}, updatedAt = new Date('2026-01-01T00:00:00Z')) {
  const doc = await DataLakeModel.create({
    name: PLACEHOLDER,
    slug,
    datalakeTag: `datalake:${slug}`,
    fileTagPrefix: `${slug}:`,
    createdByUserId: 'owner-1',
    status: 'draft',
    pendingConnector: 'github',
    ...fields,
  });
  await DataLakeModel.collection.updateOne({ _id: doc._id }, { $set: { updatedAt } });
  return String(doc._id);
}

describe('DataLakeRepository.findPendingPlaceholderLakes', () => {
  setupMongoTest();
  const cutoff = new Date('2026-06-01T00:00:00Z');
  const find = (extra: { idleBefore?: Date; limit?: number } = {}) =>
    dataLakeRepository.findPendingPlaceholderLakes({ connector: 'github', placeholder: PLACEHOLDER, ...extra });

  it('matches only draft, connector-pending, placeholder-named lakes idle past the cutoff', async () => {
    const match = await seed('match');
    await seed('recent', {}, new Date(cutoff.getTime() + day));
    await seed('active', { status: 'active' });
    await seed('renamed', { name: 'My lake' });
    await seed('drive', { pendingConnector: 'googleDrive' });
    await seed('bound', { pendingConnector: undefined });

    const found = await find({ idleBefore: cutoff });
    expect(found.map(l => l.id)).toEqual([match]);
  });

  it('returns every age without a cutoff, oldest first, and respects the limit', async () => {
    const newest = await seed('newest', {}, new Date('2026-03-01T00:00:00Z'));
    const oldest = await seed('oldest', {}, new Date('2026-01-01T00:00:00Z'));
    const middle = await seed('middle', {}, new Date('2026-02-01T00:00:00Z'));

    expect((await find()).map(l => l.id)).toEqual([oldest, middle, newest]);
    expect((await find({ limit: 2 })).map(l => l.id)).toEqual([oldest, middle]);
  });
});
