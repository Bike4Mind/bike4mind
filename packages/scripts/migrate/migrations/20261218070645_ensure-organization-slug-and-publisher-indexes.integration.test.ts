import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { Organization } from '@bike4mind/database';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../database/src/__test__/createMongoServer';
import migration from './20261218070645_ensure-organization-slug-and-publisher-indexes';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let server: Awaited<ReturnType<typeof createMongoServer>>;
beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri(), { autoIndex: false });
  await Organization.createCollection();
});
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

describe('organization slug and publisher index migration', () => {
  it('builds both indexes, idempotently, with the declared names and options', async () => {
    await migration.up();
    await migration.up();

    const indexes = await Organization.collection.indexes();
    const slug = indexes.find(index => index.name === 'organization_slug_unique');
    expect(slug).toMatchObject({
      key: { slug: 1 },
      unique: true,
      partialFilterExpression: { slug: { $type: 'string' } },
    });
    expect(indexes.map(index => JSON.stringify(index.key))).toContain(JSON.stringify({ publisherUserIds: 1 }));
  });

  it('matches the indexes the Organization schema declares', () => {
    const declared = Organization.schema.indexes();
    const slug = declared.find(([, options]) => options?.name === 'organization_slug_unique');
    expect(slug?.[0]).toEqual({ slug: 1 });
    expect(slug?.[1]).toMatchObject({ unique: true, partialFilterExpression: { slug: { $type: 'string' } } });
    expect(declared.map(([key]) => JSON.stringify(key))).toContain(JSON.stringify({ publisherUserIds: 1 }));
  });
});
