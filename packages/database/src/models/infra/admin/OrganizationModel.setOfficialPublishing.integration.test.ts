import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer } from '../../../__test__/createMongoServer';
import { Organization, organizationRepository } from './OrganizationModel';

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
  await Organization.syncIndexes();
}, 60000);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
}, 60000);

afterEach(async () => {
  await Organization.deleteMany({}, { hardDelete: true } as mongoose.QueryOptions);
});

describe('OrganizationModel.setOfficialPublishing', () => {
  it('stores the address and the state together', async () => {
    const org = await Organization.create({ name: 'Org', userId: 'owner' });
    const verifiedAt = new Date('2026-12-01T00:00:00Z');

    await organizationRepository.setOfficialPublishing(org.id, { enabled: true, slug: 'acme', verifiedAt });

    const after = await Organization.findById(org.id).lean();
    expect(after?.slug).toBe('acme');
    expect(after?.officialPublishing).toEqual({ enabled: true, verifiedAt });
  });

  it('rejects a second org with the same address using Mongo code 11000', async () => {
    const first = await Organization.create({ name: 'One', userId: 'owner' });
    const second = await Organization.create({ name: 'Two', userId: 'owner' });
    await organizationRepository.setOfficialPublishing(first.id, {
      enabled: true,
      slug: 'acme',
      verifiedAt: new Date(),
    });

    await expect(
      organizationRepository.setOfficialPublishing(second.id, { enabled: true, slug: 'acme', verifiedAt: new Date() })
    ).rejects.toMatchObject({ code: 11000 });
  });

  it('lets many orgs without an address coexist', async () => {
    await Organization.create({ name: 'One', userId: 'owner' });
    await expect(Organization.create({ name: 'Two', userId: 'owner' })).resolves.toBeDefined();
  });

  it('defaults publisherUserIds to empty and leaves officialPublishing absent', async () => {
    const org = await Organization.create({ name: 'One', userId: 'owner' });
    const raw = await Organization.collection.findOne({ _id: org._id });
    expect(raw?.publisherUserIds).toEqual([]);
    expect(raw).not.toHaveProperty('officialPublishing');
    expect(raw).not.toHaveProperty('slug');
  });
});

describe('OrganizationModel.delete', () => {
  it('frees the address and turns official publishing off in the same write', async () => {
    const org = await Organization.create({ name: 'Org', userId: 'owner' });
    const verifiedAt = new Date('2026-12-01T00:00:00Z');
    await organizationRepository.setOfficialPublishing(org.id, { enabled: true, slug: 'acme', verifiedAt });

    await organizationRepository.delete(org.id);

    const raw = await Organization.collection.findOne({ _id: org._id });
    expect(raw?.deletedAt).toBeInstanceOf(Date);
    expect(raw).not.toHaveProperty('slug');
    expect(raw?.officialPublishing?.enabled).toBe(false);
  });

  it('lets another org take the address of a deleted one', async () => {
    const first = await Organization.create({ name: 'One', userId: 'owner' });
    const second = await Organization.create({ name: 'Two', userId: 'owner' });
    await organizationRepository.setOfficialPublishing(first.id, { enabled: true, slug: 'acme', verifiedAt: null });
    await organizationRepository.delete(first.id);

    await expect(
      organizationRepository.setOfficialPublishing(second.id, { enabled: true, slug: 'acme', verifiedAt: null })
    ).resolves.toBeUndefined();
  });
});
