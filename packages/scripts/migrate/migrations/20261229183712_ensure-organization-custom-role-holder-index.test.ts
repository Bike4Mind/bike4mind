import { beforeEach, describe, expect, it, vi } from 'vitest';

const models = vi.hoisted(() => ({ createIndex: vi.fn() }));
vi.mock('@bike4mind/database', () => ({ Organization: { collection: { createIndex: models.createIndex } } }));
import migration from './20261229183712_ensure-organization-custom-role-holder-index';

describe('organization custom role holder index migration', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('builds only the custom-role holder index', async () => {
    await migration.up();
    expect(models.createIndex).toHaveBeenCalledExactlyOnceWith({ 'customRoles.memberUserIds': 1 });
  });

  it('propagates an index build failure so the migration remains retryable', async () => {
    models.createIndex.mockRejectedValueOnce(new Error('index build failed'));
    await expect(migration.up()).rejects.toThrow('index build failed');
  });
});
