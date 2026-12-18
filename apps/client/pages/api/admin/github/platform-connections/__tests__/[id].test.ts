// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NON_ADMIN, call, baseApiOptions } from './harness';

const h = vi.hoisted(() => ({
  findById: vi.fn(),
  findWithCreds: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  audit: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', async () => (await import('./harness')).baseApiMock);
vi.mock(
  '@bike4mind/server-utils/middlewares/rateLimit',
  async () => await import('./harness').then(m => m.noopRateLimit)
);
vi.mock('@bike4mind/observability', async () => await import('./harness').then(m => m.loggerMock));
vi.mock('@bike4mind/database', () => ({
  orgGitHubConnectionRepository: {
    findPlatformConnectionById: h.findById,
    findPlatformConnectionByIdWithCredentials: h.findWithCreds,
    update: h.update,
    delete: h.remove,
  },
  withTransaction: (fn: () => Promise<unknown>) => fn(),
}));
vi.mock('@bike4mind/server-utils/security/secretEncryption', () => ({ isEncrypted: () => true }));
vi.mock('@bike4mind/server-utils/security/tokenEncryption', () => ({ decryptStoredSecret: () => 'plain-secret-9999' }));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: h.audit }));

import handler from '../[id]';

const row = {
  id: 'conn-1',
  name: 'Platform A',
  organizationId: null,
  connectionType: 'github_app',
  appId: '123',
  installationId: '999',
  allowedRepositories: [],
  enabled: true,
  isSystemDefault: false,
  connectedBy: 'admin-1',
  connectedAt: new Date('2024-01-01T00:00:00.000Z'),
};
const query = { id: 'conn-1' };

beforeEach(() => {
  vi.clearAllMocks();
  h.findById.mockResolvedValue(row);
  h.findWithCreds.mockResolvedValue({ ...row, privateKey: 'encrypted-blob' });
  h.update.mockResolvedValue({ ...row, enabled: false });
  h.remove.mockResolvedValue({});
  h.audit.mockResolvedValue(null);
});

describe('/api/admin/github/platform-connections/[id]', () => {
  it('requires JWT-only auth', () => {
    expect(baseApiOptions.last?.auth).toBe('jwtOnly');
  });

  it('refuses a non-admin caller', async () => {
    await expect(call(handler, { method: 'DELETE', query, user: NON_ADMIN })).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('returns a redacted connection', async () => {
    const { res } = await call(handler, { method: 'GET', query });

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData();
    expect(data).not.toContain('plain-secret-9999');
    expect(JSON.parse(data).connection.privateKeyMasked).toBe('*************9999');
  });

  it('answers 404 for the system default or an org row on every method', async () => {
    h.findById.mockResolvedValue(null);
    for (const method of ['GET', 'PUT', 'DELETE']) {
      await expect(call(handler, { method, query, body: { enabled: false } })).rejects.toMatchObject({
        statusCode: 404,
      });
    }
    expect(h.update).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
  });

  it('updates and audits the changed fields', async () => {
    const { res } = await call(handler, { method: 'PUT', query, body: { enabled: false } });

    expect(res._getStatusCode()).toBe(200);
    expect(h.audit.mock.calls[0][1]).toMatchObject({
      action: 'integration.github_connection.updated',
      target: { id: 'conn-1' },
      details: { platformConnection: true },
      changes: [{ field: 'enabled', before: true, after: false }],
    });
  });

  it('deletes and audits', async () => {
    const { res } = await call(handler, { method: 'DELETE', query });

    expect(res._getStatusCode()).toBe(200);
    expect(h.remove).toHaveBeenCalledWith('conn-1');
    expect(h.audit.mock.calls[0][1]).toMatchObject({
      action: 'integration.github_connection.deleted',
      details: { platformConnection: true, name: 'Platform A' },
    });
  });
});
