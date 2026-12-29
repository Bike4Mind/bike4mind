import { afterEach, describe, expect, it, vi } from 'vitest';
import { PublishedArtifact } from '@bike4mind/database';
import migration from './20261223175054_ensure-published-artifact-explore-public-indexes';

describe('published artifact explore public indexes migration', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('builds the newest-first and per-period Trending indexes, each matching one the schema declares', async () => {
    const createIndex = vi.spyOn(PublishedArtifact.collection, 'createIndex').mockResolvedValue('ok');

    await migration.up();

    const declared = PublishedArtifact.schema
      .indexes()
      .filter(([fields]) => Object.keys(fields)[0] === 'exploreAudience');
    expect(declared).toHaveLength(4);
    expect(createIndex).toHaveBeenCalledTimes(4);
    for (const [index, [key, options]] of createIndex.mock.calls.entries()) {
      expect(Object.entries(key)).toEqual(Object.entries(declared[index][0]));
      expect(options).toMatchObject({ partialFilterExpression: declared[index][1].partialFilterExpression });
      // Mongo's default name for the key, which is what the schema declaration gets.
      expect(options?.name).toBe(
        Object.entries(key)
          .map(([field, direction]) => `${field}_${direction}`)
          .join('_')
      );
    }
  });

  it('propagates a build failure so the migration is retried', async () => {
    vi.spyOn(PublishedArtifact.collection, 'createIndex').mockRejectedValue(new Error('index build failed'));
    await expect(migration.up()).rejects.toThrow('index build failed');
  });
});
