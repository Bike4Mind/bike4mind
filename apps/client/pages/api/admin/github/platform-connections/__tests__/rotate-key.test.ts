// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NON_ADMIN, call, baseApiOptions } from './harness';

const h = vi.hoisted(() => ({
  byApp: vi.fn(),
  update: vi.fn(),
  audit: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', async () => (await import('./harness')).baseApiMock);
vi.mock(
  '@bike4mind/server-utils/middlewares/rateLimit',
  async () => await import('./harness').then(m => m.noopRateLimit)
);
vi.mock('@bike4mind/observability', async () => await import('./harness').then(m => m.loggerMock));
vi.mock('@bike4mind/database', () => ({
  orgGitHubConnectionRepository: { findPlatformConnectionsByAppId: h.byApp, update: h.update },
  withTransaction: (fn: () => Promise<unknown>) => fn(),
}));
vi.mock('@bike4mind/server-utils/security/secretEncryption', () => ({ encryptSecret: () => 'encrypted-blob' }));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { SECRET_ENCRYPTION_KEY: 'test-key' } }));
vi.mock('@bike4mind/server-utils/utils/validators', () => ({ validatePrivateKeyFormat: () => true }));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: h.audit }));

import handler from '../rotate-key';

const PRIVATE_KEY = '-----BEGIN RSA PRIVATE KEY-----\nplaintext\n-----END RSA PRIVATE KEY-----';
const body = { appId: '123', privateKey: PRIVATE_KEY };

beforeEach(() => {
  vi.clearAllMocks();
  h.byApp.mockResolvedValue([
    { id: 'conn-1', name: 'A', appId: '123' },
    { id: 'conn-2', name: 'B', appId: '123' },
  ]);
  h.update.mockResolvedValue({ id: 'x' });
  h.audit.mockResolvedValue(null);
});

describe('POST /api/admin/github/platform-connections/rotate-key', () => {
  it('requires JWT-only auth', () => {
    expect(baseApiOptions.last?.auth).toBe('jwtOnly');
  });

  it('refuses a non-admin caller', async () => {
    await expect(call(handler, { method: 'POST', body, user: NON_ADMIN })).rejects.toMatchObject({ statusCode: 403 });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('rotates every named row for the appId, clears cached tokens and audits each row', async () => {
    const { res } = await call(handler, { method: 'POST', body });

    expect(res._getStatusCode()).toBe(200);
    expect(h.update).toHaveBeenCalledTimes(2);
    expect(h.update).toHaveBeenCalledWith(
      { id: 'conn-2', privateKey: 'encrypted-blob' },
      { unset: ['cachedAccessToken', 'tokenExpiresAt', 'tokenCachedAt'] }
    );
    expect(h.audit).toHaveBeenCalledTimes(2);
    expect(h.audit.mock.calls[0][1]).toMatchObject({
      action: 'integration.github_connection.key_rotated',
      details: { platformConnection: true, appId: '123' },
    });
    const serialized = JSON.stringify(h.audit.mock.calls.map(c => c[1])) + res._getData();
    expect(serialized).not.toContain('PRIVATE KEY');
    expect(serialized).not.toContain('encrypted-blob');
  });

  it('answers 404 when no named row has the appId', async () => {
    h.byApp.mockResolvedValue([]);

    await expect(call(handler, { method: 'POST', body })).rejects.toMatchObject({ statusCode: 404 });
    expect(h.update).not.toHaveBeenCalled();
  });
});
