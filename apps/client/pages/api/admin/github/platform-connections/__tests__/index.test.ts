// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ADMIN, NON_ADMIN, call, baseApiOptions } from './harness';

const h = vi.hoisted(() => ({
  list: vi.fn(),
  byApp: vi.fn(),
  create: vi.fn(),
  audit: vi.fn(),
  decrypt: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', async () => (await import('./harness')).baseApiMock);
vi.mock(
  '@bike4mind/server-utils/middlewares/rateLimit',
  async () => await import('./harness').then(m => m.noopRateLimit)
);
vi.mock('@bike4mind/observability', async () => await import('./harness').then(m => m.loggerMock));
vi.mock('@bike4mind/database', () => ({
  orgGitHubConnectionRepository: {
    listPlatformConnections: h.list,
    findPlatformConnectionsByAppId: h.byApp,
    create: h.create,
  },
  withTransaction: (fn: () => Promise<unknown>) => fn(),
}));
vi.mock('@bike4mind/server-utils/security/secretEncryption', () => ({ encryptSecret: () => 'encrypted-blob' }));
vi.mock('@bike4mind/server-utils/security/tokenEncryption', () => ({ decryptStoredSecret: h.decrypt }));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { SECRET_ENCRYPTION_KEY: 'test-key' } }));
vi.mock('@bike4mind/server-utils/utils/validators', () => ({ validatePrivateKeyFormat: () => true }));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: h.audit }));

import handler from '../index';

const PRIVATE_KEY = '-----BEGIN RSA PRIVATE KEY-----\nplaintext\n-----END RSA PRIVATE KEY-----';
const body = { name: 'Platform A', appId: '123', installationId: '999', privateKey: PRIVATE_KEY };
const row = {
  id: 'conn-1',
  name: 'Platform A',
  organizationId: null,
  connectionType: 'github_app',
  appId: '123',
  installationId: '999',
  privateKey: 'encrypted-blob',
  allowedRepositories: [],
  enabled: true,
  isSystemDefault: false,
  connectedBy: 'admin-1',
  connectedAt: new Date('2024-01-01T00:00:00.000Z'),
};

beforeEach(() => {
  vi.clearAllMocks();
  h.list.mockResolvedValue([]);
  h.byApp.mockResolvedValue([]);
  h.create.mockResolvedValue(row);
  h.audit.mockResolvedValue(null);
  h.decrypt.mockReturnValue(PRIVATE_KEY);
});

describe('/api/admin/github/platform-connections', () => {
  it('requires JWT-only auth', () => {
    expect(baseApiOptions.last?.auth).toBe('jwtOnly');
  });

  it('refuses a non-admin caller', async () => {
    await expect(call(handler, { method: 'POST', body, user: NON_ADMIN })).rejects.toMatchObject({ statusCode: 403 });
    await expect(call(handler, { method: 'GET', user: NON_ADMIN })).rejects.toMatchObject({ statusCode: 403 });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('lists named connections without secrets', async () => {
    h.list.mockResolvedValue([row]);
    const { res } = await call(handler, { method: 'GET', user: ADMIN });

    expect(res._getStatusCode()).toBe(200);
    const serialized = res._getData();
    expect(serialized).not.toContain('encrypted-blob');
    expect(JSON.parse(serialized).connections[0]).toMatchObject({ id: 'conn-1', name: 'Platform A' });
  });

  it('creates a named connection and audits it without key material', async () => {
    const { req, res } = await call(handler, { method: 'POST', body });

    expect(res._getStatusCode()).toBe(201);
    expect(h.create).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: null,
        isSystemDefault: false,
        connectionType: 'github_app',
        name: 'Platform A',
        privateKey: 'encrypted-blob',
      })
    );
    expect(h.audit.mock.calls[0][0]).toBe(req);
    expect(h.audit.mock.calls[0][1]).toMatchObject({
      action: 'integration.github_connection.created',
      details: { platformConnection: true, name: 'Platform A' },
    });
    const serialized = JSON.stringify(h.audit.mock.calls[0][1]) + res._getData();
    expect(serialized).not.toContain('PRIVATE KEY');
    expect(serialized).not.toContain('encrypted-blob');
  });

  it('accepts a second installation of an app when the private key matches', async () => {
    h.byApp.mockResolvedValue([{ ...row, installationId: '111' }]);
    const { res } = await call(handler, { method: 'POST', body });
    expect(res._getStatusCode()).toBe(201);
  });

  it('treats the same key with CRLF and a trailing newline as matching', async () => {
    h.byApp.mockResolvedValue([{ ...row, installationId: '111' }]);
    h.decrypt.mockReturnValue(PRIVATE_KEY.replace(/\n/g, '\r\n') + '\r\n');
    const { res } = await call(handler, { method: 'POST', body });
    expect(res._getStatusCode()).toBe(201);
  });

  it('answers 409 when the appId exists with a different private key', async () => {
    h.byApp.mockResolvedValue([row]);
    h.decrypt.mockReturnValue('some other key');

    await expect(call(handler, { method: 'POST', body })).rejects.toMatchObject({ statusCode: 409 });
    expect(h.create).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
  });

  it('answers 409 for a duplicate installationId among named rows', async () => {
    h.list.mockResolvedValue([{ ...row, appId: '456' }]);

    await expect(call(handler, { method: 'POST', body })).rejects.toMatchObject({ statusCode: 409 });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('rejects an empty name', async () => {
    await expect(call(handler, { method: 'POST', body: { ...body, name: '  ' } })).rejects.toMatchObject({
      statusCode: 400,
    });
  });
});
