import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { createMongoServer } from '../../../../__test__/createMongoServer';
import {
  IntegrationAuditLogModel,
  integrationAuditLogRepository,
  CORE_INTEGRATION_AUDIT_INTEGRATION_NAMES,
  isIntegrationAuditName,
  listIntegrationAuditNames,
  registerIntegrationAuditNames,
  resetContributedIntegrationAuditNames,
  type CreateIntegrationAuditLogInput,
} from '../IntegrationAuditLogModel';

const baseLog = (overrides: Partial<CreateIntegrationAuditLogInput> = {}): CreateIntegrationAuditLogInput => ({
  entityType: 'webhook',
  integrationName: 'github',
  action: 'webhook_run.completed',
  requestId: 'req-1',
  sourceIp: '127.0.0.1',
  userAgent: 'test',
  outcome: 'success',
  durationMs: 0,
  ...overrides,
});

describe('registerIntegrationAuditNames', () => {
  afterEach(() => resetContributedIntegrationAuditNames());

  it('adds a valid name once and reports re-registration as a no-op', () => {
    expect(registerIntegrationAuditNames(['acme_webhook'])).toEqual({ invalid: 0, added: ['acme_webhook'] });
    expect(registerIntegrationAuditNames(['acme_webhook', 'github'])).toEqual({ invalid: 0, added: [] });
    expect(isIntegrationAuditName('acme_webhook')).toBe(true);
    expect(listIntegrationAuditNames()).toEqual([...CORE_INTEGRATION_AUDIT_INTEGRATION_NAMES, 'acme_webhook']);
  });

  it('counts and skips every malformed entry', () => {
    const edge = ['', ' ', 'A', 'a'.repeat(65), 'acme-hook', '1acme', 1, null, undefined, {}];
    expect(registerIntegrationAuditNames(edge)).toEqual({ invalid: edge.length, added: [] });
    expect(listIntegrationAuditNames()).toEqual([...CORE_INTEGRATION_AUDIT_INTEGRATION_NAMES]);
  });

  it('accepts a 64-character name at the length bound', () => {
    expect(registerIntegrationAuditNames(['a'.repeat(64)]).added).toHaveLength(1);
  });

  it('forgets contributed names on reset but keeps core', () => {
    registerIntegrationAuditNames(['acme_webhook']);
    resetContributedIntegrationAuditNames();
    expect(isIntegrationAuditName('acme_webhook')).toBe(false);
    expect(isIntegrationAuditName('github')).toBe(true);
  });
});

describe('IntegrationAuditLogModel', () => {
  let mongoServer: MongoMemoryServer;

  beforeAll(async () => {
    mongoServer = await createMongoServer();
    await mongoose.connect(mongoServer.getUri());
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  afterEach(async () => {
    resetContributedIntegrationAuditNames();
    await IntegrationAuditLogModel.deleteMany({});
  });

  it('accepts every core name', async () => {
    for (const name of CORE_INTEGRATION_AUDIT_INTEGRATION_NAMES) {
      const log = await integrationAuditLogRepository.createLog(baseLog({ integrationName: name }));
      expect(log.integrationName).toBe(name);
    }
  });

  it("accepts a 'custom_mcp' connection event", async () => {
    const log = await integrationAuditLogRepository.createLog(
      baseLog({
        integrationName: 'custom_mcp',
        entityType: 'mcp_connection',
        action: 'connection_created',
        metadata: { connectionId: 'c1', host: 'mcp.example.com', slug: 'example' },
      })
    );
    expect(log).toMatchObject({ integrationName: 'custom_mcp', entityType: 'mcp_connection' });
  });

  it('rejects an unregistered integrationName', async () => {
    await expect(integrationAuditLogRepository.createLog(baseLog({ integrationName: 'bogus' }))).rejects.toThrow(
      /not a registered integration audit name/
    );
  });

  it('accepts a name once it is registered', async () => {
    await expect(integrationAuditLogRepository.createLog(baseLog({ integrationName: 'acme_webhook' }))).rejects.toThrow(
      /not a registered integration audit name/
    );
    registerIntegrationAuditNames(['acme_webhook']);
    const log = await integrationAuditLogRepository.createLog(baseLog({ integrationName: 'acme_webhook' }));
    expect(log.integrationName).toBe('acme_webhook');
  });

  it('still reads a stored row whose name is no longer registered', async () => {
    await IntegrationAuditLogModel.collection.insertOne({
      ...baseLog({ integrationName: 'retired_provider' }),
      metadata: {},
      createdAt: new Date(),
    });

    const byIntegration = await integrationAuditLogRepository.findByIntegration('retired_provider');
    expect(byIntegration.map(l => l.integrationName)).toEqual(['retired_provider']);

    const byRange = await integrationAuditLogRepository.findByDateRange(new Date(0), new Date());
    expect(byRange.map(l => l.integrationName)).toEqual(['retired_provider']);
  });
});
