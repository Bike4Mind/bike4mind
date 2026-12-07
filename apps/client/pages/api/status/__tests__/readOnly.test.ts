import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ALLOWED_NAMES, call, snapshotDoc, stored } from './harness';

const mocks = vi.hoisted(() => ({
  findOne: vi.fn(),
  write: vi.fn(),
  forbidden: (name: string) => () => {
    throw new Error(`${name} must not be loaded by the public status route`);
  },
}));

vi.mock('@bike4mind/server-utils/status/tick', mocks.forbidden('tick'));
vi.mock('@bike4mind/server-utils/status/snapshot', mocks.forbidden('snapshot'));
vi.mock('@bike4mind/server-utils/status/mongoPublisher', mocks.forbidden('mongoPublisher'));
vi.mock('@bike4mind/database', () => ({
  StatusSnapshot: {
    findOne: (query: { key: string }) => ({ select: () => ({ lean: async () => mocks.findOne(query.key) }) }),
    updateOne: mocks.write,
    create: mocks.write,
    findOneAndUpdate: mocks.write,
    deleteOne: mocks.write,
    bulkWrite: mocks.write,
  },
  adminSettingsRepository: {},
}));
vi.mock('@bike4mind/database/connect', () => ({ connectDB: async () => undefined }));
vi.mock('@bike4mind/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils')>()),
  getSettingsMap: async () => ({ statusPagePublicEnabled: 'true' }),
}));
vi.mock('@bike4mind/observability', () => ({
  Logger: class {
    warn = vi.fn();
  },
}));
vi.mock('@bike4mind/server-utils/utils/config', () => ({
  Config: { MONGODB_URI: 'mongodb://db.invalid/%STAGE%', STAGE: 'test' },
}));

describe('public status route is read-only', () => {
  beforeEach(() => {
    vi.stubEnv('APP_URL', 'https://app.example.com');
    vi.stubEnv('STATUS_PAGE_URL', '');
    mocks.write.mockReset();
    const docs = stored();
    mocks.findOne
      .mockReset()
      .mockImplementation(async (key: string) => (key in docs ? snapshotDoc(key, docs[key]) : null));
    vi.resetModules();
  });

  it('serves every allowlisted file without loading the tick, snapshot or publisher and without a write', async () => {
    const handler = (await import('../[file]')).default as Parameters<typeof call>[0];
    for (const [name] of ALLOWED_NAMES) {
      const reply = await call(handler, name);
      expect(reply.status, name).toBe(200);
    }
    expect(mocks.write).not.toHaveBeenCalled();
  });
});
