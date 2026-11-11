// @vitest-environment node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  ApiKeyScope,
  CONTRACTS,
  CONFINED_API_KEY_SCOPES,
  PREVIEW_OAUTH_CALLBACK_CONTRACTS,
  PreviewOAuthCallbackBodySchema,
  PreviewOAuthCallbackMutationResponseSchema,
  PreviewOAuthCallbackParamsSchema,
  PreviewOAuthCallbackQuerySchema,
  PreviewOAuthCallbackResponseSchema,
} from '@bike4mind/common';
import {
  ADMIN_ONLY_API_KEY_SCOPES,
  USER_API_KEY_SCOPES,
  isAdminProvisionedApiKeyScope,
} from '@bike4mind/server-utils/app/constants/apiKeyScopes';
import { decideScopeGate, parseStagedScopes } from '@bike4mind/server-utils/middlewares/apiKeyScopeGate';
import { resolvePreviewOAuthCallbackPolicy } from '@bike4mind/server-utils/oauth/previewOAuthCallbackPolicy';
import {
  CLIENT_DIR,
  deriveScopeEndpoints,
  gatesForRoute,
  listRoutes,
  scopesOpening,
} from '../../scripts/apiKeyScopeRoutes';

vi.mock('@bike4mind/services', () => ({}));
vi.mock('@server/auth/turnAuth', () => ({}));

const scope = ApiKeyScope.OAUTH_CALLBACKS_WRITE;
const callbackPath = '/api/v1/preview-oauth/callbacks/:prNumber';
const routeFile = path.join(CLIENT_DIR, 'pages/api/v1/preview-oauth/callbacks/[prNumber].ts');
const source = readFileSync(routeFile, 'utf8');

describe('preview OAuth callback capability closure', () => {
  it('derives exactly the three supported methods from the route and its internal contracts', () => {
    expect(deriveScopeEndpoints([scope]).get(scope)).toEqual([`GET|PUT|DELETE ${callbackPath}`]);
    const reachable = listRoutes().filter(route =>
      scopesOpening(gatesForRoute(route.method, route.path), [scope]).includes(scope)
    );
    expect(reachable).toEqual(['GET', 'PUT', 'DELETE'].map(method => ({ method, path: callbackPath })));
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const gates = gatesForRoute(method, callbackPath);
      expect(gates).toMatchObject({ doors: [new Set([scope])] });
      expect(scopesOpening(gates, [ApiKeyScope.ADMIN])).toEqual([]);
    }
    expect(source).toContain('dispatchByMethod({ GET: get, PUT: put, DELETE: remove })');
    expect(source).toContain("!['GET', 'PUT', 'DELETE'].includes(req.method)");
    expect(source).toContain("res.setHeader('Allow', 'GET, PUT, DELETE')");
  });

  it('refuses scope-less, admin, mint, rotate, secret and every other scope even during staging grace', () => {
    expect(CONFINED_API_KEY_SCOPES).toContain(scope);
    expect(parseStagedScopes(scope)).toEqual({ staged: new Set(), rejected: [scope] });
    const staged = new Set(Object.values(ApiKeyScope));
    expect(decideScopeGate(undefined, [scope], staged)).toEqual({ outcome: 'deny' });
    for (const other of Object.values(ApiKeyScope).filter(value => value !== scope)) {
      expect(decideScopeGate([other], [scope], staged)).toEqual({ outcome: 'deny' });
    }
    for (const route of [
      ['POST', '/api/user-api-keys'],
      ['POST', '/api/admin/users/:userId/generate-api-key'],
      ['POST', '/api/user-api-keys/:id/rotate'],
      ['POST', '/api/admin/oauth-clients/:id/rotate-secret'],
      ['POST', '/api/user-api-keys/:id/callback-secret'],
      ['POST', '/api/admin/user-api-keys/:id/rotate'],
    ]) {
      const gates = gatesForRoute(route[0], route[1]);
      expect(gates.key, `${route[0]} ${route[1]} must resolve`).toBeDefined();
      expect(scopesOpening(gates, [scope])).toEqual([]);
    }
  });

  it('is admin provisioned and absent from self-service and public API catalogues', () => {
    expect(isAdminProvisionedApiKeyScope(scope)).toBe(true);
    expect(ADMIN_ONLY_API_KEY_SCOPES.find(row => row.value === scope)?.endpoints).toEqual([
      `GET|PUT|DELETE ${callbackPath}`,
    ]);
    expect(USER_API_KEY_SCOPES.some(row => row.value === scope)).toBe(false);
    expect(CONTRACTS.some(contract => contract.scopes?.includes(scope))).toBe(false);
    expect(CONTRACTS.some(contract => contract.path.includes('/preview-oauth/'))).toBe(false);
    const openapi = readFileSync(path.join(CLIENT_DIR, 'public/openapi.json'), 'utf8');
    expect(openapi).not.toContain(scope);
    expect(openapi).not.toContain('/preview-oauth/');
  });

  it('uses the same strict input and projected response schemas as the live handler', () => {
    expect(PREVIEW_OAUTH_CALLBACK_CONTRACTS).toHaveLength(3);
    for (const contract of PREVIEW_OAUTH_CALLBACK_CONTRACTS) {
      expect(contract.scopes).toEqual([scope]);
      expect(contract.auth).toBe('apiKeyOrJwt');
      expect(contract.pathParams).toBe(PreviewOAuthCallbackParamsSchema);
      expect(contract.queryParams).toBe(PreviewOAuthCallbackQuerySchema);
      expect(contract.request).toBe(PreviewOAuthCallbackBodySchema);
      expect(contract.responses[200].schema).toBe(
        contract.method === 'get' ? PreviewOAuthCallbackResponseSchema : PreviewOAuthCallbackMutationResponseSchema
      );
      expect(source).toContain(`nextRouteForContract(${contract.operationId}Contract)`);
    }
    for (const name of [
      'PreviewOAuthCallbackParamsSchema',
      'PreviewOAuthCallbackQuerySchema',
      'PreviewOAuthCallbackBodySchema',
    ])
      expect(source).toContain(`${name}.safeParse(`);
    expect(source).toContain('PreviewOAuthCallbackResponseSchema.parse(');
    expect(source).toContain('PreviewOAuthCallbackMutationResponseSchema.parse(');
  });

  it('ships an absent policy as disabled and transports only optional server environment configuration', () => {
    for (const stage of ['staging', 'production', 'development', '']) {
      expect(resolvePreviewOAuthCallbackPolicy(undefined, stage)).toBeNull();
      expect(resolvePreviewOAuthCallbackPolicy('', stage)).toBeNull();
    }
    const config = readFileSync(path.join(CLIENT_DIR, '../../packages/server-utils/src/utils/config.ts'), 'utf8');
    expect(config).toContain("process.env.OAUTH_CALLBACK_POLICIES_JSON || ''");
    expect(config).toContain('Config.STAGE');
    const infra = readFileSync(path.join(CLIENT_DIR, '../../infra/web.ts'), 'utf8');
    expect(infra).toContain(
      "OAUTH_CALLBACK_POLICIES_JSON: $app.stage === 'staging' ? process.env.OAUTH_CALLBACK_POLICIES_JSON || '' : ''"
    );
  });
});
