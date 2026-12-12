/** @vitest-environment node */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AUTH_NETWORK_HEADERS, AUTH_NETWORK_PATHS } from '../authNetworkForwarding';
import { MCP_CHALLENGE_PATHS, MCP_CHALLENGE_RESPONSE_HEADERS_POLICY_ARGS } from '../mcpAuthChallenge';

const mocks = vi.hoisted(() => {
  const defaultBehavior = {
    targetOriginId: 'default',
    originRequestPolicyId: 'managed-except-host',
    cachePolicyId: 'server-cache',
    allowedMethods: ['GET', 'HEAD', 'POST'],
    functionAssociations: [{ eventType: 'viewer-request', functionArn: 'router-request' }],
    lambdaFunctionAssociations: [{ eventType: 'origin-request', lambdaArn: 'existing-signer' }],
  };
  type CdnConfig = {
    defaultCacheBehavior: typeof defaultBehavior;
    orderedCacheBehaviors?: (typeof defaultBehavior & { pathPattern: string; responseHeadersPolicyId?: string })[];
  };
  const cdn: CdnConfig = { defaultCacheBehavior: defaultBehavior };
  const output = { apply: (callback: (value: string) => string) => callback('https://example.test/') };
  const policy = vi.fn(function (_name: string, _args: unknown) {
    return { id: 'auth-network-policy' };
  });
  const responseHeadersPolicy = vi.fn(function (_name: string, _args: unknown) {
    return { id: 'mcp-challenge-policy' };
  });
  const router = vi.fn(function (_name: string, args: { transform: { cdn: (config: CdnConfig) => void } }) {
    args.transform.cdn(cdn);
    return { url: output };
  });
  Object.assign(router, { get: () => ({ url: output }) });
  return { cdn, defaultBehavior, policy, responseHeadersPolicy, router };
});

vi.mock('../waf', () => ({ wafWebAcl: undefined }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function loadRouter(
  shared = false,
  prodCachePolicyId = '',
  sharedOriginRequestPolicyId = '',
  stage = 'production',
  sharedResponseFunctionArn = '',
  sharedMcpChallengePolicyId = ''
) {
  vi.resetModules();
  mocks.cdn.defaultCacheBehavior = mocks.defaultBehavior;
  delete mocks.cdn.orderedCacheBehaviors;
  vi.stubEnv('DEV_ROUTER_DISTRIBUTION_ID', shared ? 'shared-router' : '');
  vi.stubEnv('PROD_CACHE_POLICY_ID', prodCachePolicyId);
  vi.stubEnv('STAGING_CACHE_POLICY_ID', '');
  vi.stubEnv('AUTH_NETWORK_ORIGIN_REQUEST_POLICY_ID', sharedOriginRequestPolicyId);
  vi.stubEnv('SERVER_DOMAIN', 'example.test');
  vi.stubEnv('APP_CERT_ARN', '');
  vi.stubEnv('IS_PREVIEW', '');
  vi.stubEnv('PREVIEW_SHARED_RESPONSE_FUNCTION_ARN', sharedResponseFunctionArn);
  vi.stubEnv('MCP_CHALLENGE_RESPONSE_HEADERS_POLICY_ID', sharedMcpChallengePolicyId);
  vi.stubGlobal('$app', { stage });
  vi.stubGlobal('$output', <T>(value: T) => ({ apply: <R>(callback: (resolved: T) => R) => callback(value) }));
  vi.stubGlobal('$dev', shared);
  vi.stubGlobal('$transform', vi.fn());
  vi.stubGlobal('$util', { runtime: { registerStackTransformation: vi.fn() } });
  vi.stubGlobal('$interpolate', (parts: TemplateStringsArray, ...values: unknown[]) =>
    parts.reduce((result, part, index) => result + part + (values[index] ?? ''), '')
  );
  vi.stubGlobal('aws', {
    cloudfront: {
      OriginRequestPolicy: mocks.policy,
      ResponseHeadersPolicy: mocks.responseHeadersPolicy,
      Function: {},
    },
  });
  vi.stubGlobal('random', {
    RandomPassword: class {
      result = 'synthetic-secret';
    },
  });
  vi.stubGlobal('sst', { aws: { Router: mocks.router, dns: vi.fn() }, Linkable: class {} });
  await import('../router');
}

const AUTH_PATTERNS: readonly string[] = AUTH_NETWORK_PATHS;
const MCP_PATTERNS: readonly string[] = MCP_CHALLENGE_PATHS;
const authBehaviors = () =>
  (mocks.cdn.orderedCacheBehaviors ?? []).filter(behavior => AUTH_PATTERNS.includes(behavior.pathPattern));
const mcpBehaviors = () =>
  (mocks.cdn.orderedCacheBehaviors ?? []).filter(behavior => MCP_PATTERNS.includes(behavior.pathPattern));

describe('authentication connection metadata forwarding', () => {
  it('requests CloudFront-generated JA4 and network metadata while preserving viewer auth inputs', async () => {
    await loadRouter();
    expect(mocks.policy).toHaveBeenCalledWith('AuthNetworkOriginRequestPolicy', {
      comment: 'Forward trusted connection metadata on authentication requests',
      headersConfig: {
        headerBehavior: 'allViewerAndWhitelistCloudFront',
        headers: { items: AUTH_NETWORK_HEADERS },
      },
      cookiesConfig: { cookieBehavior: 'all' },
      queryStringsConfig: { queryStringBehavior: 'all' },
    });
    expect(AUTH_NETWORK_HEADERS).toContain('cloudfront-viewer-ja4-fingerprint');
  });

  it('covers sign-in, signup and checkout routes without changing the S3/default policy', async () => {
    await loadRouter();
    expect(authBehaviors().map(behavior => behavior.pathPattern)).toEqual([
      '/api/auth/*',
      '/api/otc/*',
      '/api/oauth/*',
      '/api/subscriptions/*',
      '/api/organizations/subscriptions/*',
      '/api/stripe/*',
    ]);
    expect(mocks.cdn.defaultCacheBehavior).toEqual(mocks.defaultBehavior);
    for (const behavior of authBehaviors()) {
      expect(behavior).toEqual({
        ...mocks.defaultBehavior,
        pathPattern: behavior.pathPattern,
        originRequestPolicyId: 'auth-network-policy',
      });
    }
  });

  it('carries the shared cache policy override onto the authentication behaviors', async () => {
    await loadRouter(false, 'shared-prod-cache');
    expect(mocks.cdn.defaultCacheBehavior.cachePolicyId).toBe('shared-prod-cache');
    expect(authBehaviors()).toHaveLength(AUTH_NETWORK_PATHS.length);
    for (const behavior of authBehaviors()) {
      expect(behavior.cachePolicyId).toBe('shared-prod-cache');
    }
  });

  it('attaches the account-level policy instead of creating one when its id is configured', async () => {
    await loadRouter(false, '', 'shared-auth-network-policy');
    expect(mocks.policy).not.toHaveBeenCalled();
    expect(authBehaviors()).toHaveLength(AUTH_NETWORK_PATHS.length);
    for (const behavior of authBehaviors()) {
      expect(behavior.originRequestPolicyId).toBe('shared-auth-network-policy');
    }
  });

  it("keeps the preview's shared viewer-response function on the authentication behaviors", async () => {
    await loadRouter(false, '', '', 'pr123', 'shared-response-function');
    const sharedResponse = { eventType: 'viewer-response', functionArn: 'shared-response-function' };
    expect(mocks.cdn.defaultCacheBehavior.functionAssociations).toContainEqual(sharedResponse);
    expect(authBehaviors()).toHaveLength(AUTH_NETWORK_PATHS.length);
    for (const behavior of authBehaviors()) {
      expect(behavior.functionAssociations).toEqual(mocks.cdn.defaultCacheBehavior.functionAssociations);
    }
  });

  it("does not provision or change policies when using another stage's shared router", async () => {
    await loadRouter(true);
    expect(mocks.policy).not.toHaveBeenCalled();
    expect(mocks.router).not.toHaveBeenCalled();
  });
});

describe('MCP endpoint WWW-Authenticate challenge', () => {
  it('restores the Bearer challenge the function URL remaps, without overriding an origin value', async () => {
    await loadRouter();
    expect(mocks.responseHeadersPolicy).toHaveBeenCalledWith(
      'McpChallengeResponseHeadersPolicy',
      MCP_CHALLENGE_RESPONSE_HEADERS_POLICY_ARGS
    );
    expect(MCP_CHALLENGE_RESPONSE_HEADERS_POLICY_ARGS.customHeadersConfig.items).toEqual([
      { header: 'WWW-Authenticate', value: 'Bearer', override: false },
    ]);
    expect(MCP_CHALLENGE_RESPONSE_HEADERS_POLICY_ARGS.removeHeadersConfig.items).toEqual([
      { header: 'x-amzn-remapped-www-authenticate' },
    ]);
  });

  it('covers the bare /mcp rewrite and every /api/mcp route, as copies of the default behavior', async () => {
    await loadRouter(false, 'shared-prod-cache', '', 'pr123', 'shared-response-function');
    expect(mcpBehaviors().map(behavior => behavior.pathPattern)).toEqual(['/mcp', '/api/mcp', '/api/mcp/*']);
    for (const behavior of mcpBehaviors()) {
      expect(behavior).toEqual({
        ...mocks.cdn.defaultCacheBehavior,
        pathPattern: behavior.pathPattern,
        responseHeadersPolicyId: 'mcp-challenge-policy',
      });
    }
    expect(mocks.cdn.defaultCacheBehavior).not.toHaveProperty('responseHeadersPolicyId');
    for (const behavior of authBehaviors()) expect(behavior).not.toHaveProperty('responseHeadersPolicyId');
  });

  it('attaches the account-level policy instead of creating one when its id is configured', async () => {
    await loadRouter(false, '', '', 'production', '', 'shared-mcp-policy');
    expect(mocks.responseHeadersPolicy).not.toHaveBeenCalled();
    expect(mcpBehaviors()).toHaveLength(MCP_CHALLENGE_PATHS.length);
    for (const behavior of mcpBehaviors()) expect(behavior.responseHeadersPolicyId).toBe('shared-mcp-policy');
  });

  it("does not provision a policy when using another stage's shared router", async () => {
    await loadRouter(true);
    expect(mocks.responseHeadersPolicy).not.toHaveBeenCalled();
  });
});
