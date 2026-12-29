import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExploreDailyTotal } from '@bike4mind/database';
import migration from './20261228132019_ensure-explore-daily-total-index';

describe('explore daily total index migration', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('builds the one unique index the schema declares', async () => {
    const createIndex = vi.spyOn(ExploreDailyTotal.collection, 'createIndex').mockResolvedValue('ok');

    await migration.up();

    const declared = ExploreDailyTotal.schema.indexes();
    expect(declared).toHaveLength(1);
    expect(declared[0][1].unique).toBe(true);
    expect(createIndex).toHaveBeenCalledOnce();
    const [key, options] = createIndex.mock.calls[0];
    expect(Object.entries(key)).toEqual(Object.entries(declared[0][0]));
    // Mongo's default name for the key, which is what the schema declaration gets.
    const name = Object.entries(key)
      .map(([field, direction]) => `${field}_${direction}`)
      .join('_');
    expect(options).toEqual({ unique: true, name });
  });

  it('propagates a build failure so the migration is retried', async () => {
    vi.spyOn(ExploreDailyTotal.collection, 'createIndex').mockRejectedValue(new Error('index build failed'));
    await expect(migration.up()).rejects.toThrow('index build failed');
  });
});
