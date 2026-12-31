import { beforeEach, describe, expect, it, vi } from 'vitest';

const models = vi.hoisted(() => ({ createIndex: vi.fn() }));
vi.mock('@bike4mind/database', () => ({ PublishedArtifact: { collection: { createIndex: models.createIndex } } }));
import migration from './20261229040048_ensure-published-artifact-former-address-index';

describe('published artifact former address index migration', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('builds only the partial former-address index', async () => {
    await migration.up();
    expect(models.createIndex).toHaveBeenCalledExactlyOnceWith(
      { 'previousAddresses.scopeId': 1, 'previousAddresses.slug': 1, 'previousAddresses.tier': 1 },
      {
        name: 'previousAddresses.scopeId_1_previousAddresses.slug_1_previousAddresses.tier_1',
        partialFilterExpression: { 'previousAddresses.slug': { $type: 'string' } },
      }
    );
  });

  it('propagates an index build failure so the migration remains retryable', async () => {
    models.createIndex.mockRejectedValueOnce(new Error('index build failed'));
    await expect(migration.up()).rejects.toThrow('index build failed');
  });

  it('does not drop the index on rollback', async () => {
    await migration.down();
    expect(models.createIndex).not.toHaveBeenCalled();
  });
});
