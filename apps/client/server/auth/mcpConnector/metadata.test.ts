import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAuthorizationServerMetadata, getMcpProtectedResourceMetadata } from './metadata';
import { mcpAuthChallenge } from './resource';

const APP_URL = 'https://app.example';

describe('MCP connector metadata', () => {
  beforeEach(() => vi.stubEnv('APP_URL', APP_URL));
  afterEach(() => vi.unstubAllEnvs());

  it('describes /mcp as a protected resource whose authorization server is this app (RFC 9728)', () => {
    const metadata = getMcpProtectedResourceMetadata();
    expect(metadata).toMatchObject({
      resource: `${APP_URL}/mcp`,
      authorization_servers: [APP_URL],
      bearer_methods_supported: ['header'],
    });
    expect(metadata.scopes_supported).toContain('me:read');
    expect(metadata.scopes_supported).not.toContain('admin:*');
  });

  it('advertises Client ID Metadata Documents, iss in responses and no registration endpoint (RFC 8414)', () => {
    const metadata = getAuthorizationServerMetadata();
    expect(metadata).toMatchObject({
      issuer: APP_URL,
      authorization_endpoint: `${APP_URL}/oauth/authorize`,
      token_endpoint: `${APP_URL}/api/oauth/token`,
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
      code_challenge_methods_supported: ['S256'],
    });
    expect(metadata).not.toHaveProperty('registration_endpoint');
    expect(metadata.token_endpoint_auth_methods_supported).toContain('none');
  });

  it('points the 401 challenge at the protected-resource metadata', () => {
    expect(mcpAuthChallenge()).toBe(`Bearer resource_metadata="${APP_URL}/.well-known/oauth-protected-resource/mcp"`);
  });
});
