import { describe, expect, it } from 'vitest';
import { ApiKeyScope } from '../../types/entities/UserApiKeyTypes';
import { assertContractConventions } from '../assertContractConventions';
import { CONTRACTS, PREVIEW_OAUTH_CALLBACK_CONTRACTS } from './index';
import {
  getPreviewOAuthCallbackContract,
  putPreviewOAuthCallbackContract,
  deletePreviewOAuthCallbackContract,
} from './previewOAuthCallbacks.contract';

const contracts = [
  getPreviewOAuthCallbackContract,
  putPreviewOAuthCallbackContract,
  deletePreviewOAuthCallbackContract,
];

describe('preview OAuth callback contracts', () => {
  it('declares only the three explicit sole-scope contracts', () => {
    expect(contracts.map(c => [c.operationId, c.method, c.path, c.auth, c.scopes, c.validationErrorStatus])).toEqual(
      ['get', 'put', 'delete'].map(method => [
        `${method}PreviewOAuthCallback`,
        method,
        '/api/v1/preview-oauth/callbacks/{prNumber}',
        'apiKeyOrJwt',
        ['oauth-callbacks:write'],
        400,
      ])
    );
    expect(ApiKeyScope.OAUTH_CALLBACKS_WRITE).toBe('oauth-callbacks:write');
    expect(PREVIEW_OAUTH_CALLBACK_CONTRACTS).toEqual(contracts);
    for (const contract of contracts) expect(CONTRACTS).not.toContain(contract);
  });

  it('rejects query and body targeting while preserving the path parameter', () => {
    for (const contract of contracts) {
      expect(contract.pathParams!.parse({ prNumber: '340' })).toEqual({ prNumber: '340' });
      expect(contract.queryParams!.safeParse({}).success).toBe(true);
      expect(contract.queryParams!.safeParse({ uri: 'https://other.example.test' }).success).toBe(false);
      expect(contract.pathParams!.safeParse({ prNumber: ['340'] }).success).toBe(false);
      expect(contract.request!.safeParse(undefined).success).toBe(true);
      expect(contract.request!.safeParse({ clientId: 'other' }).success).toBe(false);
      expect(contract.requestBodyRequired).toBe(false);
    }
  });

  it('provides valid projected success examples and safe standard errors', () => {
    for (const contract of contracts) {
      expect(contract.responses[200].schema!.safeParse(contract.responses[200].example).success).toBe(true);
      expect(contract.emitsRateLimitHeaders).toBe(true);
      for (const status of [400, 401, 403, 404, 409, 429, 500]) expect(contract.responses[status]).toBeDefined();
      expect(() => assertContractConventions([contract])).not.toThrow();
    }
    expect(
      getPreviewOAuthCallbackContract.responses[200].schema!.safeParse({
        ...(getPreviewOAuthCallbackContract.responses[200].example as object),
        auditId: 'audit-sample',
      }).success
    ).toBe(false);
  });
});
