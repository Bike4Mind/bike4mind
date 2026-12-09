import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ecosystemProductFile } from '@bike4mind/common/status';

const mocks = vi.hoisted(() => ({
  siteConfigured: vi.fn(() => false),
  enabled: vi.fn((): unknown => true),
  findOne: vi.fn(),
  connectDB: vi.fn(async () => undefined),
}));

vi.mock('@bike4mind/database/connect', () => ({ connectDB: mocks.connectDB }));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ adminSettingsRepository: {} }));
vi.mock('@bike4mind/database/models/infra/ops/StatusSnapshotModel', () => ({
  StatusSnapshot: { findOne: mocks.findOne },
}));
vi.mock('@bike4mind/utils/settings', () => ({
  getSettingsMap: async () => ({}),
  getSettingsValue: () => mocks.enabled(),
}));
vi.mock('@bike4mind/server-utils/status/config', () => ({ statusSiteConfigured: mocks.siteConfigured }));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { MONGODB_URI: 'mongodb://x/%STAGE%', STAGE: 't' } }));

import { summaryBody } from '../../pages/api/status/__tests__/harness';
import { readProductPreview } from './productPreview';

const bodyFor = (bodies: Record<string, unknown>) => (query: { key: string }) => ({
  select: () => ({
    lean: async () => (query.key in bodies ? { body: JSON.stringify(bodies[query.key]) } : null),
  }),
});

describe('readProductPreview', () => {
  beforeEach(() => {
    mocks.siteConfigured.mockReturnValue(false);
    mocks.enabled.mockReturnValue(true);
    mocks.findOne.mockReset();
    mocks.connectDB.mockClear();
  });

  it('refuses a slug outside the public pattern without touching the database', async () => {
    for (const slug of ['..', 'Example-App', 'ex', '../summary']) {
      expect(await readProductPreview(slug)).toBeNull();
    }
    expect(mocks.connectDB).not.toHaveBeenCalled();
  });

  it('returns null when a status site is configured', async () => {
    mocks.siteConfigured.mockReturnValue(true);
    expect(await readProductPreview('example-app')).toBeNull();
    expect(mocks.connectDB).not.toHaveBeenCalled();
  });

  it('returns null when the public page is switched off', async () => {
    mocks.enabled.mockReturnValue(false);
    expect(await readProductPreview('example-app')).toBeNull();
    expect(mocks.findOne).not.toHaveBeenCalled();
  });

  it('returns null when the product file is missing or malformed', async () => {
    mocks.findOne.mockImplementation(bodyFor({ 'ecosystem/products/example-app.json': { product: 'nope' } }));
    expect(await readProductPreview('example-app')).toBeNull();
    mocks.findOne.mockImplementation(bodyFor({}));
    expect(await readProductPreview('example-app')).toBeNull();
  });

  it('reads the product from the key the public route serves it under', async () => {
    const product = {
      schemaVersion: 1,
      seq: 1,
      generatedAt: '2026-11-23T10:00:00.000Z',
      product: {
        slug: 'example-app',
        name: 'Example App',
        description: null,
        url: null,
        order: 1,
        state: 'operational',
        dependsOn: ['chat'],
        sites: [],
      },
    };
    mocks.findOne.mockImplementation(
      bodyFor({ [ecosystemProductFile('example-app')]: product, 'summary.json': summaryBody() })
    );
    const preview = await readProductPreview('example-app');
    expect(preview?.file.product.name).toBe('Example App');
    expect(preview?.page.title).toBe('Example Status');
  });

  it('gives up at the deadline rather than holding the page render', async () => {
    vi.useFakeTimers();
    try {
      mocks.findOne.mockImplementation(() => ({ select: () => ({ lean: () => new Promise(() => undefined) }) }));
      const pending = readProductPreview('example-app');
      await vi.advanceTimersByTimeAsync(2_500);
      expect(await pending).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
