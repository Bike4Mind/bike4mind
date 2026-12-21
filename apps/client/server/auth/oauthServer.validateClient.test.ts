import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ findByClientId: vi.fn() }));

vi.mock('@bike4mind/database/models/auth/OAuthClientModel', () => ({
  oauthClientRepository: { findByClientId: h.findByClientId },
}));
vi.mock('@bike4mind/database/models/auth/OAuthClientRoleAssignmentModel', () => ({}));
vi.mock('@bike4mind/database/models/auth/OAuthAuthorizationCodeModel', () => ({}));
vi.mock('@bike4mind/database/models/infra/security/SystemSecretsModel', () => ({}));
vi.mock('@bike4mind/server-utils/security/tokenEncryption', () => ({}));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: {} }));

import { validateClient } from './oauthServer';

const LOOPBACK = 'http://127.0.0.1:33418/callback';

describe('validateClient redirect matching', () => {
  beforeEach(() => h.findByClientId.mockReset());

  it('lets a registered MCP connector use its loopback redirect on any port', async () => {
    h.findByClientId.mockResolvedValue({ clientType: 'mcp-connector', redirectUris: [LOOPBACK] });
    expect(await validateClient('mcp_x', 'http://127.0.0.1:50123/callback')).not.toBeNull();
    expect(await validateClient('mcp_x', 'http://127.0.0.1:50123/other')).toBeNull();
    expect(await validateClient('mcp_x', 'http://localhost:50123/callback')).toBeNull();
  });

  it('keeps exact matching for every other client type', async () => {
    h.findByClientId.mockResolvedValue({ clientType: 'relying-party', redirectUris: [LOOPBACK] });
    expect(await validateClient('rp', LOOPBACK)).not.toBeNull();
    expect(await validateClient('rp', 'http://127.0.0.1:50123/callback')).toBeNull();
  });

  it('refuses an unknown client', async () => {
    h.findByClientId.mockResolvedValue(null);
    expect(await validateClient('nope', LOOPBACK)).toBeNull();
  });
});
