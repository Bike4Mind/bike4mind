import { afterEach, describe, expect, it, vi } from 'vitest';
import { PublishedArtifact } from '@bike4mind/database';
import migration from './20261229154141_ensure-published-artifact-team-share-index';

describe('published artifact team share index migration', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('builds the one index the schema declares for personal pages shown to a team', async () => {
    const createIndex = vi.spyOn(PublishedArtifact.collection, 'createIndex').mockResolvedValue('ok');

    await migration.up();

    const declared = PublishedArtifact.schema
      .indexes()
      .filter(([key, options]) => options.partialFilterExpression?.listedForTeam && 'teamOrganizationId' in key);
    expect(declared).toHaveLength(1);
    expect(createIndex).toHaveBeenCalledOnce();
    const [key, options] = createIndex.mock.calls[0];
    expect(Object.entries(key)).toEqual(Object.entries(declared[0][0]));
    expect(options).toEqual({
      partialFilterExpression: declared[0][1].partialFilterExpression,
      // Mongo's default name for the key, which is what the schema declaration gets.
      name: Object.entries(key)
        .map(([field, direction]) => `${field}_${direction}`)
        .join('_'),
    });
  });

  it('propagates a build failure so the migration is retried', async () => {
    vi.spyOn(PublishedArtifact.collection, 'createIndex').mockRejectedValue(new Error('index build failed'));
    await expect(migration.up()).rejects.toThrow('index build failed');
  });
});
