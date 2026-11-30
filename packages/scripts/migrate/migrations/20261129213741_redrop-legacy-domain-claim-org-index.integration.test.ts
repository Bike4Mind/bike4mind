import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { OrgDomainClaim } from '@bike4mind/database';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../database/src/__test__/createMongoServer';
import migration from './20261129213741_redrop-legacy-domain-claim-org-index';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let database: Awaited<ReturnType<typeof createMongoReplSet>>;
const legacyName = 'organizationId_1_domain_1';

beforeAll(async () => {
  database = await createMongoReplSet();
  await mongoose.connect(database.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await database?.stop();
});
beforeEach(async () => {
  await OrgDomainClaim.collection.drop().catch(error => {
    if (!(error instanceof mongoose.mongo.MongoServerError) || error.code !== 26) throw error;
  });
});

const names = async () => (await OrgDomainClaim.collection.indexes()).map(index => index.name);

it('drops a legacy index that autoIndex rebuilt, and is a no-op on a second run', async () => {
  await OrgDomainClaim.collection.createIndex({ organizationId: 1, domain: 1 }, { unique: true, background: true });

  await migration.up();
  expect(await names()).not.toContain(legacyName);
  expect(await names()).toEqual(
    expect.arrayContaining(['org_domain_claim_org_domain', 'org_domain_claim_space_domain'])
  );

  await expect(migration.up()).resolves.toBeUndefined();
  expect(await names()).not.toContain(legacyName);
});
