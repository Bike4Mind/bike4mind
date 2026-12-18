import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { createMongoServer } from '../../../../__test__/createMongoServer';
import { OrgGitHubConnection, orgGitHubConnectionRepository as repo } from '../OrgGitHubConnectionModel';

describe('OrgGitHubConnectionModel', () => {
  let mongoServer: MongoMemoryServer;

  beforeAll(async () => {
    mongoServer = await createMongoServer();
    await mongoose.connect(mongoServer.getUri());
    await OrgGitHubConnection.createIndexes();
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  afterEach(async () => {
    await OrgGitHubConnection.deleteMany({});
  });

  const base = {
    connectionType: 'github_app' as const,
    appId: 'app-1',
    installationId: 'inst-1',
    privateKey: 'encrypted-key',
    allowedRepositories: [],
    connectedBy: 'user-1',
    connectedAt: new Date(),
    enabled: true,
  };
  const systemDefault = () => repo.create({ ...base, organizationId: null, isSystemDefault: true });
  const named = (name: string, overrides: Record<string, unknown> = {}) =>
    repo.create({ ...base, organizationId: null, isSystemDefault: false, name, ...overrides });

  describe('organization lookups never match a null-org row', () => {
    it('return null for null, undefined and empty ids even when a system default exists', async () => {
      await systemDefault();
      await named('Platform A');

      for (const id of [null, undefined, ''] as unknown as string[]) {
        expect(await repo.findByOrganizationId(id)).toBeNull();
        expect(await repo.findByOrganizationIdAny(id)).toBeNull();
        expect(await repo.findByOrganizationIdWithCredentials(id)).toBeNull();
        expect(await repo.findByOrganizationIdAnyWithCredentials(id)).toBeNull();
        expect(await repo.findOneAndUpdate({ organizationId: id }, { enabled: false })).toBeNull();
      }
      expect(await repo.findSystemDefault()).not.toBeNull();
    });

    it('still finds a row for a real organization id', async () => {
      await repo.create({ ...base, organizationId: 'org-1', isSystemDefault: false });
      expect(await repo.findByOrganizationId('org-1')).not.toBeNull();
    });
  });

  describe('platform connections', () => {
    it('lists named rows only, without credentials, including disabled ones', async () => {
      await systemDefault();
      await repo.create({ ...base, organizationId: 'org-1', isSystemDefault: false, name: 'org row' });
      await repo.create({ ...base, organizationId: null, isSystemDefault: false });
      await repo.create({ ...base, organizationId: null, isSystemDefault: false, name: '' });
      await named('Platform A');
      await named('Platform B', { enabled: false, installationId: 'inst-2' });

      const rows = await repo.listPlatformConnections();

      expect(rows.map(r => r.name)).toEqual(['Platform A', 'Platform B']);
      expect(rows.every(r => r.privateKey === undefined)).toBe(true);
    });

    it('finds a named row by id and returns null for the system default, org rows and junk ids', async () => {
      const sys = await systemDefault();
      const org = await repo.create({ ...base, organizationId: 'org-1', isSystemDefault: false, name: 'org row' });
      const platform = await named('Platform A');

      expect((await repo.findPlatformConnectionById(platform.id))?.name).toBe('Platform A');
      expect((await repo.findPlatformConnectionById(platform.id))?.privateKey).toBeUndefined();
      expect((await repo.findPlatformConnectionByIdWithCredentials(platform.id))?.privateKey).toBe('encrypted-key');

      for (const id of [sys.id, org.id, 'not-an-object-id']) {
        expect(await repo.findPlatformConnectionById(id)).toBeNull();
        expect(await repo.findPlatformConnectionByIdWithCredentials(id)).toBeNull();
      }
    });

    it('finds named rows by app id with credentials and skips the system default', async () => {
      await systemDefault();
      await named('Platform A');
      await named('Platform B', { installationId: 'inst-2' });
      await named('Other app', { appId: 'app-2', installationId: 'inst-3' });

      const rows = await repo.findPlatformConnectionsByAppId('app-1');

      expect(rows.map(r => r.name).sort()).toEqual(['Platform A', 'Platform B']);
      expect(rows.every(r => r.privateKey === 'encrypted-key')).toBe(true);
      expect(await repo.findPlatformConnectionsByAppId('')).toEqual([]);
    });

    it('leaves the system default lookup unchanged', async () => {
      await named('Platform A');
      expect(await repo.findSystemDefault()).toBeNull();
      const sys = await systemDefault();
      expect((await repo.findSystemDefault())?.id).toBe(sys.id);
    });
  });
});
