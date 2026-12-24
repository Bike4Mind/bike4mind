import { afterEach, describe, expect, it, vi } from 'vitest';
import { PublishedArtifact } from '@bike4mind/database';
import migration from './20261217012532_ensure-published-artifact-explore-index';

describe('published artifact explore index migration', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('builds exactly one index, matching one the schema declares', async () => {
    const createIndex = vi.spyOn(PublishedArtifact.collection, 'createIndex').mockResolvedValue('ok');

    await migration.up();

    expect(createIndex).toHaveBeenCalledOnce();
    const [key, options] = createIndex.mock.calls[0];
    const declared = PublishedArtifact.schema.indexes().find(([fields]) => 'listedInExplore' in fields);
    expect(Object.entries(key)).toEqual(Object.entries(declared![0]));
    expect(options).toMatchObject({ partialFilterExpression: declared![1].partialFilterExpression });
    // Mongo's default name for the key, which is what the schema declaration gets.
    expect(options?.name).toBe(
      Object.entries(key)
        .map(([field, direction]) => `${field}_${direction}`)
        .join('_')
    );
  });

  it('propagates a build failure so the migration is retried', async () => {
    vi.spyOn(PublishedArtifact.collection, 'createIndex').mockRejectedValue(new Error('index build failed'));
    await expect(migration.up()).rejects.toThrow('index build failed');
  });
});
