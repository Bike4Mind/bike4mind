import { describe, expect, it } from 'vitest';
import type { Request } from 'express';
import { ApiKeyScope, CreditHolderType } from '@bike4mind/common';
import { withholdAdminRole } from '@bike4mind/server-utils/auth/apiKeyAdminScope';
import { authorizePreviewOAuthCallback } from './previewCallbackAccess';

const policy = {
  clientId: 'b4m_sample_1234abcd',
  ownerUserId: '65b000000000000000000001',
  hostPrefix: 'sample-pr-',
  hostSuffix: '.apps.example.test',
  callbackPath: '/api/auth/callback/provider',
};
const request = (key = {}, user = {}) =>
  ({
    user: withholdAdminRole({ id: policy.ownerUserId, isAdmin: true, ...user }),
    apiKeyInfo: {
      keyId: 'key-1',
      scopes: [ApiKeyScope.OAUTH_CALLBACKS_WRITE],
      billingOwnerType: CreditHolderType.User,
      expiresAt: new Date(Date.now() + 60_000),
      oauthCallbackClientId: policy.clientId,
      ...key,
    },
  }) as unknown as Pick<Request, 'user' | 'apiKeyInfo'>;

describe('authorizePreviewOAuthCallback', () => {
  it('admits only the configured capability without restoring admin authority', () => {
    const req = request();
    expect(authorizePreviewOAuthCallback(req, policy, '340')).toEqual({
      clientId: policy.clientId,
      prNumber: '340',
      callbackUri: 'https://sample-pr-340.apps.example.test/api/auth/callback/provider',
    });
    expect(req.user.isAdmin).toBe(false);
  });

  it.each([
    { scopes: undefined },
    { scopes: { length: 1, 0: ApiKeyScope.OAUTH_CALLBACKS_WRITE } },
    { keyId: 12 },
    { scopes: [] },
    { scopes: ['unknown'] },
    { scopes: [ApiKeyScope.ADMIN] },
    { scopes: [ApiKeyScope.OAUTH_CALLBACKS_WRITE, ApiKeyScope.ADMIN] },
    { scopes: [ApiKeyScope.OAUTH_CALLBACKS_WRITE, ApiKeyScope.OAUTH_CALLBACKS_WRITE] },
    { oauthCallbackClientId: undefined },
    { oauthCallbackClientId: '' },
    { oauthCallbackClientId: 'b4m_other_1234abcd' },
    { billingOwnerType: undefined },
    { billingOwnerType: CreditHolderType.Organization },
    { organizationId: '' },
    { productId: '' },
    { preauthorizedLakeIds: [] },
    { expiresAt: undefined },
    { expiresAt: new Date(NaN) },
    { expiresAt: new Date(0) },
    { expiresAt: '2099-01-01' },
    { keyId: '' },
    { agentId: 'agent' },
    { allowedOrigins: [] },
    { identifiedClientIds: [] },
    { branding: {} },
    { spendCap: 0 },
    { metadata: { createdFrom: 'oauth-exchange' } },
    { metadata: { oauthClientId: 'other' } },
  ])('refuses malformed projected keys %j', key => {
    expect(() => authorizePreviewOAuthCallback(request(key), policy, '340')).toThrow('Callback capability denied');
  });

  it.each([
    { id: '65b000000000000000000002' },
    { isAdmin: false },
    { isBanned: true },
    { disputePending: true },
    { moderation: { status: 'suspended' } },
    { impersonatedBy: policy.ownerUserId },
    { oauthGrant: { clientId: 'other' } },
  ])('refuses wrong, demoted or unusable owners %j', user => {
    expect(() => authorizePreviewOAuthCallback(request({}, user), policy, '340')).toThrow('Callback capability denied');
  });

  it('refuses JWT/browser contexts and disabled policy', () => {
    expect(() => authorizePreviewOAuthCallback({ user: request().user }, policy, '340')).toThrow();
    expect(() => authorizePreviewOAuthCallback(request(), null, '340')).toThrow();
    expect(() => authorizePreviewOAuthCallback({} as Request, policy, '340')).toThrow();
  });

  it.each(['0', '0340', '１', '1e2', '-1', '1234567890123', '340/1', ['340']])('refuses noncanonical PR %j', pr => {
    expect(() => authorizePreviewOAuthCallback(request(), policy, pr as string)).toThrow();
  });
});
