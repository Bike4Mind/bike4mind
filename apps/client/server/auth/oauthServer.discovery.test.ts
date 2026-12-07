import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { OAUTH_RSA_PRIVATE_KEY: 'not-configured' } }));
vi.mock('@bike4mind/database/models/auth/OAuthClientModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    oauthClientRepository: root.oauthClientRepository,
  };
});
vi.mock('@bike4mind/database/models/auth/OAuthClientRoleAssignmentModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    oauthClientRoleAssignmentRepository: root.oauthClientRoleAssignmentRepository,
  };
});
vi.mock('@bike4mind/database/models/auth/OAuthAuthorizationCodeModel', async importOriginal => {
  const root = await import('@bike4mind/database');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    oauthAuthorizationCodeRepository: root.oauthAuthorizationCodeRepository,
  };
});
vi.mock('@bike4mind/database', () => ({
  oauthClientRepository: {},
  oauthAuthorizationCodeRepository: {},
  oauthClientRoleAssignmentRepository: {},
}));

import { getOidcDiscovery } from './oauthServer';

const APP_URL = 'https://app.example-b4m.test';

describe('getOidcDiscovery', () => {
  const previous = process.env.APP_URL;
  beforeEach(() => {
    process.env.APP_URL = APP_URL;
  });
  afterEach(() => {
    process.env.APP_URL = previous;
  });

  it('publishes the JWKS URI explicitly, so a federated client never has to derive it', () => {
    // A client registered with B4M as its trusted issuer must copy this value into its
    // federatedIdp.jwksUri; the aws-jwt-verify default derives Cognito's
    // `/.well-known/jwks.json`, which does not exist here.
    expect(getOidcDiscovery().jwks_uri).toBe(`${APP_URL}/api/oauth/jwks`);
  });

  it('advertises RS256 ID tokens from the same issuer', () => {
    const discovery = getOidcDiscovery();
    expect(discovery.issuer).toBe(APP_URL);
    expect(discovery.id_token_signing_alg_values_supported).toContain('RS256');
  });

  it('advertises the RP-Initiated Logout page as the end_session_endpoint', () => {
    expect(getOidcDiscovery().end_session_endpoint).toBe(`${APP_URL}/oauth/logout`);
  });

  it('advertises the roles scope and claim', () => {
    const discovery = getOidcDiscovery();
    expect(discovery.scopes_supported).toContain('roles');
    expect(discovery.claims_supported).toContain('roles');
  });

  it('advertises offline_access and the refresh_token grant', () => {
    const discovery = getOidcDiscovery();
    expect(discovery.scopes_supported).toContain('offline_access');
    expect(discovery.grant_types_supported).toEqual(['authorization_code', 'refresh_token']);
  });
});
