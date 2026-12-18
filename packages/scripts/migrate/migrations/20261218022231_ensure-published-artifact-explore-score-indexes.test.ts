import { afterEach, describe, expect, it, vi } from 'vitest';
import { PublishedArtifact } from '@bike4mind/database';
import migration from './20261218022231_ensure-published-artifact-explore-score-indexes';

describe('published artifact explore score indexes migration', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('builds one index per Trending period, each matching one the schema declares', async () => {
    const createIndex = vi.spyOn(PublishedArtifact.collection, 'createIndex').mockResolvedValue('ok');

    await migration.up();

    const declared = PublishedArtifact.schema
      .indexes()
      .filter(([fields]) => Object.keys(fields).some(field => field.startsWith('exploreStats.')));
    expect(declared).toHaveLength(3);
    expect(createIndex).toHaveBeenCalledTimes(3);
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
