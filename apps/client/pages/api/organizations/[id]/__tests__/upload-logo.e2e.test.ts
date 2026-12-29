import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { createMocks } from 'node-mocks-http';
import {
  createMongoReplSet,
  MONGO_TEST_TIMEOUT_MS,
  settleAutoIndexBuilds,
} from '../../../../../../../packages/database/src/__test__/createMongoServer';

/**
 * Runs the real handler over a real replica set: MongoDB rejects parallel operations in one
 * transaction, which the mocked models in upload-logo.test.ts cannot show.
 */

const { storageDelete, storageGetSignedUrl } = vi.hoisted(() => ({
  storageDelete: vi.fn(),
  storageGetSignedUrl: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => ({ baseApi: () => ({ post: (handler: unknown) => handler }) }));
vi.mock('@server/middlewares/asyncHandler', () => ({ asyncHandler: (handler: unknown) => handler }));
vi.mock('@bike4mind/fab-pipeline', () => ({
  S3Storage: class {
    delete = storageDelete;
    getSignedUrl = storageGetSignedUrl;
  },
}));
vi.mock('sst', () => ({ Resource: { appFilesBucket: { name: 'test-bucket' } } }));
vi.mock('@server/utils/browserUploadUrl', () => ({
  resolveBrowserAppFileUploadUrl: (_id: string, url: string) => url,
}));
vi.mock('@bike4mind/server-utils/services/cdn/invalidateRouterCdn', () => ({
  appFileCdnPath: () => null,
  invalidateRouterPaths: vi.fn(),
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: vi.fn() }));

import { AppFile } from '@bike4mind/database/content';
import { Organization } from '@bike4mind/database/infra';
import handler from '../upload-logo';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let server: Awaited<ReturnType<typeof createMongoReplSet>>;
const ownerId = new mongoose.Types.ObjectId().toString();
const organizationId = new mongoose.Types.ObjectId().toString();

const uploadLogo = async (): Promise<{ fileId: string; fileKey: string }> => {
  const { req, res } = createMocks({
    method: 'POST',
    query: { id: organizationId },
    body: { fileName: 'logo.png', mimeType: 'image/png', fileSize: 1024 },
  });
  Object.assign(req, {
    user: { id: ownerId, isAdmin: false },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
  await (handler as unknown as (request: unknown, response: unknown) => Promise<unknown>)(req, res);
  expect(res._getStatusCode()).toBe(200);
  return res._getJSONData();
};

const currentLogoFileId = async () => {
  const organization = await Organization.findById(organizationId).orFail();
  return organization.logoFileId?.toString() ?? null;
};

beforeAll(async () => {
  server = await createMongoReplSet();
  await mongoose.connect(server.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
  // With one pooled connection the second of two parallel writes waits for a new one, and the
  // overlap this suite looks for never happens. Open several up front.
  await Promise.all(Array.from({ length: 5 }, () => AppFile.countDocuments()));
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(async () => {
  await Organization.collection.deleteMany({});
  await AppFile.collection.deleteMany({});
  await Organization.create({ _id: organizationId, name: 'Acme', userId: ownerId, personal: false });
  storageDelete.mockReset().mockResolvedValue(undefined);
  storageGetSignedUrl.mockReset().mockResolvedValue('https://signed.example/put');
});

describe('organization logo upload transaction', () => {
  it('stores the first logo of a team that has none', async () => {
    const { fileId, fileKey } = await uploadLogo();

    expect(await currentLogoFileId()).toBe(fileId);
    expect(await AppFile.findById(fileId).orFail()).toMatchObject({ path: fileKey, size: 1024, status: 'pending' });
  });

  it('replaces an existing logo and removes the old file', async () => {
    const first = await uploadLogo();
    const second = await uploadLogo();

    expect(await currentLogoFileId()).toBe(second.fileId);
    expect(await AppFile.findById(first.fileId)).toBeNull();
    expect(await AppFile.countDocuments()).toBe(1);
    expect(storageDelete).toHaveBeenCalledExactlyOnceWith(first.fileKey);
  });

  it('keeps neither write when a later step of the transaction fails', async () => {
    storageGetSignedUrl.mockRejectedValue(new Error('presign failed'));

    await expect(uploadLogo()).rejects.toThrow('presign failed');
    expect(await currentLogoFileId()).toBeNull();
    expect(await AppFile.countDocuments()).toBe(0);
  });
});
