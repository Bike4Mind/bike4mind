import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { EventEmitter } from 'events';
import type { Request } from 'express';

const h = vi.hoisted(() => ({
  resolve: vi.fn(),
  touchLastUsed: vi.fn(async () => undefined),
  logUsage: vi.fn(async () => undefined),
  resolveApiKeyAccessTier: vi.fn(async (): Promise<'full' | 'nonSpending' | 'none'> => 'full'),
  resolveUntrustedKeyLimits: vi.fn(async (_u: unknown, key: { rateLimit: unknown }) => ({
    rateLimit: key.rateLimit,
    ownerUntrusted: false,
  })),
}));

vi.mock('@server/auth/mcpConnector/accessToken', () => ({
  isConnectorAccessToken: (t: string) => t.startsWith('b4mc_'),
  resolveConnectorAccessToken: h.resolve,
}));
vi.mock('@bike4mind/server-utils/utils/apiKeyAccessGate', () => ({
  API_KEY_ACCESS_DENIED_MESSAGE: 'denied',
  resolveApiKeyAccessTier: h.resolveApiKeyAccessTier,
}));
vi.mock('@bike4mind/server-utils/utils/apiKeyTrust', () => ({
  resolveUntrustedKeyLimits: h.resolveUntrustedKeyLimits,
}));
vi.mock('@bike4mind/server-utils/auth/assertAccountStateUsable', () => ({ assertAccountStateUsable: vi.fn() }));
vi.mock('@bike4mind/database/models/auth/OAuthGrantModel', () => ({
  oauthGrantRepository: { touchLastUsed: h.touchLastUsed },
}));
vi.mock('@bike4mind/server-utils/managers/apiKeyUsageManager', () => ({
  ApiKeyUsageManager: { logUsage: h.logUsage },
}));
vi.mock('@bike4mind/server-utils/auth/ability', () => ({ default: () => ({ can: () => true }) }));

import { ApiKeyScope, ForbiddenError, MCP_CONNECTOR_RATE_LIMIT, UnauthorizedError } from '@bike4mind/common';
import { markInProcessDispatch } from '@server/mcp/hosted/dispatchMarker';
import { connectorGrantAuth } from './connectorGrantAuth';

const TOKEN = 'b4mc_fam1.secret';
const grant = () => ({
  user: { id: 'u1', isAdmin: true },
  clientId: 'https://claude.example/client.json',
  scopes: [ApiKeyScope.ME_READ, ApiKeyScope.READ_NOTEBOOKS],
  familyId: 'fam1',
  grantId: '64b000000000000000000001',
  grantCreatedAt: new Date(0),
  exposureCeiling: 'private',
  clientUnverified: false,
});

const request = (authorization?: string) =>
  ({ headers: authorization ? { authorization } : {}, logger: { warn: vi.fn() } }) as unknown as Request & {
    apiKeyFailureReason?: string;
  };

const response = () => Object.assign(new EventEmitter(), { statusCode: 200 });

const run = async (
  middleware: ReturnType<typeof connectorGrantAuth>,
  req: Request,
  res = response()
): Promise<{ error?: unknown; nexted: boolean }> => {
  const next = vi.fn();
  try {
    await middleware(req, res as never, next);
    return { nexted: next.mock.calls.length > 0 };
  } catch (error) {
    return { error, nexted: false };
  }
};

describe('connectorGrantAuth', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (h.resolveApiKeyAccessTier as Mock).mockResolvedValue('full');
    (h.resolve as Mock).mockResolvedValue({ ok: true, grant: grant() });
  });

  it('ignores any credential that is not a connector token', async () => {
    for (const header of [undefined, 'Bearer b4m_live_x', 'Bearer eyJ.a.b', 'ApiKey b4mc_x.y']) {
      const req = request(header);
      expect(await run(connectorGrantAuth({ acceptConnectorTokens: true }), req)).toEqual({ nexted: true });
      expect(req.user).toBeUndefined();
    }
    expect(h.resolve).not.toHaveBeenCalled();
  });

  it('refuses a connector token with a 401 on any route but the MCP endpoint', async () => {
    const result = await run(connectorGrantAuth({ requiredScopes: [ApiKeyScope.ME_READ] }), request(`Bearer ${TOKEN}`));
    expect(result.error).toBeInstanceOf(UnauthorizedError);
    expect(h.resolve).not.toHaveBeenCalled();
  });

  it('accepts a connector token on a request the MCP endpoint dispatches in-process', async () => {
    const req = request(`Bearer ${TOKEN}`);
    markInProcessDispatch(req);
    expect(await run(connectorGrantAuth({ requiredScopes: [ApiKeyScope.READ_NOTEBOOKS] }), req)).toEqual({
      nexted: true,
    });
    expect(req.user?.id).toBe('u1');
  });

  it('authenticates as a personal, explicit-scope-only, private-ceiling MCP credential limited per grant', async () => {
    const req = request(`Bearer ${TOKEN}`);
    await run(connectorGrantAuth({ requiredScopes: [ApiKeyScope.ME_READ], acceptConnectorTokens: true }), req);

    expect(req.apiKeyInfo).toEqual(
      expect.objectContaining({
        keyId: grant().grantId,
        scopes: grant().scopes,
        explicitScopeOnly: true,
        exposureCeiling: 'private',
        credentialKind: 'connector',
        billingOwnerType: 'User',
        rateLimit: { requestsPerMinute: 240, requestsPerDay: 5000 },
      })
    );
    expect(req.apiKeyInfo).not.toHaveProperty('oauthExchangeClientId');
    expect(req.apiKeyInfo).not.toHaveProperty('organizationId');
    // A connector never holds the admin scope, so an admin's grant acts as an ordinary user.
    expect((req.user as { isAdmin?: boolean }).isAdmin).toBe(false);
  });

  it("applies the grant's exposure ceiling", async () => {
    (h.resolve as Mock).mockResolvedValue({ ok: true, grant: { ...grant(), exposureCeiling: 'public' } });
    const req = request(`Bearer ${TOKEN}`);
    await run(connectorGrantAuth({ requiredScopes: [ApiKeyScope.ME_READ], acceptConnectorTokens: true }), req);
    expect(req.apiKeyInfo?.exposureCeiling).toBe('public');
  });

  it('caps the ceiling at private for an account without paid standing', async () => {
    (h.resolveApiKeyAccessTier as Mock).mockResolvedValue('nonSpending');
    (h.resolve as Mock).mockResolvedValue({ ok: true, grant: { ...grant(), exposureCeiling: 'public' } });
    const req = request(`Bearer ${TOKEN}`);
    await run(connectorGrantAuth({ requiredScopes: [ApiKeyScope.ME_READ], acceptConnectorTokens: true }), req);
    expect(req.apiKeyInfo?.exposureCeiling).toBe('private');
  });

  it('records grant use on the MCP request but not on the routes it dispatches', async () => {
    await run(
      connectorGrantAuth({ requiredScopes: [ApiKeyScope.ME_READ], acceptConnectorTokens: true }),
      request(`Bearer ${TOKEN}`)
    );
    expect(h.touchLastUsed).toHaveBeenCalledWith(grant().grantId);

    h.touchLastUsed.mockClear();
    const dispatched = request(`Bearer ${TOKEN}`);
    markInProcessDispatch(dispatched);
    expect(await run(connectorGrantAuth({ requiredScopes: [ApiKeyScope.READ_NOTEBOOKS] }), dispatched)).toEqual({
      nexted: true,
    });
    expect(h.touchLastUsed).not.toHaveBeenCalled();
  });

  it('logs a usage row under the grant id when the MCP response finishes, with the fields the route set', async () => {
    const res = response();
    const req = request(`Bearer ${TOKEN}`);
    await run(connectorGrantAuth({ requiredScopes: [ApiKeyScope.ME_READ], acceptConnectorTokens: true }), req, res);
    // The hosted route sets these while handling, after the middleware ran.
    Object.assign(req, {
      method: 'POST',
      mcpTool: 'get_live_artifact',
      mcpOutcome: 'tool_error',
      mcpErrorCause: 'not_found',
      mcpPage: 'aB3dE5gH7jK9',
    });
    expect(h.logUsage).not.toHaveBeenCalled();
    res.emit('finish');
    expect(h.logUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        keyId: grant().grantId,
        userId: 'u1',
        mcpTool: 'get_live_artifact',
        mcpOutcome: 'tool_error',
        mcpErrorCause: 'not_found',
        mcpPage: 'aB3dE5gH7jK9',
      })
    );
  });

  it('logs no usage row on a route that does not accept connector tokens, though it admits the dispatch', async () => {
    const dispatched = request(`Bearer ${TOKEN}`);
    markInProcessDispatch(dispatched);
    const inner = response();
    expect(await run(connectorGrantAuth({ requiredScopes: [ApiKeyScope.READ_NOTEBOOKS] }), dispatched, inner)).toEqual({
      nexted: true,
    });
    inner.emit('finish');
    expect(h.logUsage).not.toHaveBeenCalled();
  });

  it('still admits the request when recording use fails', async () => {
    h.touchLastUsed.mockRejectedValueOnce(new Error('write failed'));
    const req = request(`Bearer ${TOKEN}`);
    const result = await run(
      connectorGrantAuth({ requiredScopes: [ApiKeyScope.ME_READ], acceptConnectorTokens: true }),
      req
    );
    expect(result).toEqual({ nexted: true });
    await vi.waitFor(() =>
      expect(req.logger.warn).toHaveBeenCalledWith('Failed to record connector grant use', expect.anything())
    );
  });

  it('admits a grant only on a route naming a scope it holds', async () => {
    const middleware = (requiredScopes?: ApiKeyScope[]) =>
      connectorGrantAuth({ requiredScopes, acceptConnectorTokens: true });
    expect((await run(middleware([ApiKeyScope.WRITE_FILES]), request(`Bearer ${TOKEN}`))).error).toBeInstanceOf(
      ForbiddenError
    );
    expect((await run(middleware(undefined), request(`Bearer ${TOKEN}`))).error).toBeInstanceOf(ForbiddenError);
  });

  it('answers a revoked or expired token with a 401 and records why', async () => {
    (h.resolve as Mock).mockResolvedValue({ ok: false, reason: 'revoked' });
    const req = request(`Bearer ${TOKEN}`);
    const result = await run(connectorGrantAuth({ acceptConnectorTokens: true }), req);
    expect(result.error).toBeInstanceOf(UnauthorizedError);
    expect(req.apiKeyFailureReason).toBe('connector_token:revoked');
    expect(req.user).toBeUndefined();
  });

  it('applies the API-access setting the key path applies', async () => {
    (h.resolveApiKeyAccessTier as Mock).mockResolvedValueOnce('none');
    const result = await run(
      connectorGrantAuth({ requiredScopes: [ApiKeyScope.ME_READ], acceptConnectorTokens: true }),
      request(`Bearer ${TOKEN}`)
    );
    expect(result.error).toBeInstanceOf(ForbiddenError);
  });

  it('checks access and trust as a personal (User-billed) key with the MCP rate limits', async () => {
    const req = request(`Bearer ${TOKEN}`);
    await run(connectorGrantAuth({ requiredScopes: [ApiKeyScope.ME_READ], acceptConnectorTokens: true }), req);
    expect(h.resolveApiKeyAccessTier).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'u1' }),
      { billingOwnerType: 'User', explicitScopeOnly: true },
      req
    );
    expect(h.resolveUntrustedKeyLimits).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'u1' }),
      { rateLimit: { ...MCP_CONNECTOR_RATE_LIMIT }, billingOwnerType: 'User' },
      req
    );
  });

  it('does not carry the unpaid daily limit wording, which is about a key the user does not hold', async () => {
    const limits = { rateLimit: { requestsPerMinute: 5, requestsPerDay: 7 }, ownerUntrusted: true };
    (h.resolveUntrustedKeyLimits as Mock).mockResolvedValueOnce({
      ...limits,
      unpaidDailyLimit: { emailVerified: true },
    });
    const req = request(`Bearer ${TOKEN}`);
    await run(connectorGrantAuth({ requiredScopes: [ApiKeyScope.ME_READ], acceptConnectorTokens: true }), req);
    expect(req.apiKeyInfo).toMatchObject(limits);
    expect(req.apiKeyInfo).not.toHaveProperty('unpaidDailyLimit');
  });

  it('fails closed, never admitting the grant, when the access tier cannot be read', async () => {
    (h.resolveApiKeyAccessTier as Mock).mockRejectedValueOnce(new Error('db down'));
    const req = request(`Bearer ${TOKEN}`);
    const result = await run(
      connectorGrantAuth({ requiredScopes: [ApiKeyScope.ME_READ], acceptConnectorTokens: true }),
      req
    );
    expect(result.error).toBeInstanceOf(Error);
    expect((result.error as Error).message).toBe('db down');
    expect(req.apiKeyInfo).toBeUndefined();
  });

  describe('without paid standing', () => {
    beforeEach(() => {
      (h.resolveApiKeyAccessTier as Mock).mockResolvedValue('nonSpending');
      (h.resolve as Mock).mockResolvedValue({
        ok: true,
        grant: { ...grant(), scopes: [ApiKeyScope.ME_READ, ApiKeyScope.AI_CHAT] },
      });
    });

    it('narrows the grant to its non-spending scopes at request time', async () => {
      const req = request(`Bearer ${TOKEN}`);
      const result = await run(
        connectorGrantAuth({ requiredScopes: [ApiKeyScope.ME_READ], acceptConnectorTokens: true }),
        req
      );
      expect(result).toEqual({ nexted: true });
      expect(req.apiKeyInfo?.scopes).toEqual([ApiKeyScope.ME_READ]);
      expect(req.apiKeyInfo?.exposureCeiling).toBe('private');
      expect(req.apiKeyInfo?.nonSpending).toBe(true);
    });

    it('refuses a credit-spending route even when the grant holds a non-spending scope it accepts', async () => {
      const result = await run(
        connectorGrantAuth({ requiredScopes: [ApiKeyScope.ME_READ], spendsCredits: true, acceptConnectorTokens: true }),
        request(`Bearer ${TOKEN}`)
      );
      expect(result.error).toBeInstanceOf(ForbiddenError);
      expect((result.error as Error).message).toContain('requires an active paid subscription');
    });

    it('refuses a route that needs a scope the grant lost, with the paid-scope message', async () => {
      const result = await run(
        connectorGrantAuth({ requiredScopes: [ApiKeyScope.AI_CHAT], acceptConnectorTokens: true }),
        request(`Bearer ${TOKEN}`)
      );
      expect(result.error).toBeInstanceOf(ForbiddenError);
      expect((result.error as Error).message).toContain('require an active paid subscription');
      expect((result.error as Error).message).toContain(ApiKeyScope.AI_CHAT);
    });
  });

  describe('a grant to an unverified client of a paid account', () => {
    beforeEach(() => {
      (h.resolve as Mock).mockResolvedValue({
        ok: true,
        grant: {
          ...grant(),
          scopes: [ApiKeyScope.ME_READ, ApiKeyScope.AI_CHAT],
          exposureCeiling: 'public',
          clientUnverified: true,
        },
      });
    });

    it('is narrowed to its non-spending scopes and a private ceiling', async () => {
      const req = request(`Bearer ${TOKEN}`);
      const result = await run(
        connectorGrantAuth({ requiredScopes: [ApiKeyScope.ME_READ], acceptConnectorTokens: true }),
        req
      );
      expect(result).toEqual({ nexted: true });
      expect(req.apiKeyInfo?.scopes).toEqual([ApiKeyScope.ME_READ]);
      expect(req.apiKeyInfo?.exposureCeiling).toBe('private');
      expect(req.apiKeyInfo?.nonSpending).toBe(true);
    });

    it('is refused on a credit-spending route, naming the client rather than the plan', async () => {
      const result = await run(
        connectorGrantAuth({ requiredScopes: [ApiKeyScope.ME_READ], spendsCredits: true, acceptConnectorTokens: true }),
        request(`Bearer ${TOKEN}`)
      );
      expect(result.error).toBeInstanceOf(ForbiddenError);
      expect((result.error as Error).message).toContain('not verified');
    });

    it('is refused a route that needs a spending scope it holds', async () => {
      const result = await run(
        connectorGrantAuth({ requiredScopes: [ApiKeyScope.AI_CHAT], acceptConnectorTokens: true }),
        request(`Bearer ${TOKEN}`)
      );
      expect(result.error).toBeInstanceOf(ForbiddenError);
      expect((result.error as Error).message).toContain('not verified');
    });
  });

  it('admits a paid owner grant on a credit-spending route', async () => {
    const req = request(`Bearer ${TOKEN}`);
    const result = await run(
      connectorGrantAuth({ requiredScopes: [ApiKeyScope.ME_READ], spendsCredits: true, acceptConnectorTokens: true }),
      req
    );
    expect(result).toEqual({ nexted: true });
  });

  it('leaves a paid owner grant untouched, spending scopes included', async () => {
    (h.resolve as Mock).mockResolvedValue({
      ok: true,
      grant: { ...grant(), scopes: [ApiKeyScope.ME_READ, ApiKeyScope.AI_CHAT] },
    });
    const req = request(`Bearer ${TOKEN}`);
    await run(connectorGrantAuth({ requiredScopes: [ApiKeyScope.AI_CHAT], acceptConnectorTokens: true }), req);
    expect(req.apiKeyInfo?.scopes).toEqual([ApiKeyScope.ME_READ, ApiKeyScope.AI_CHAT]);
    expect(req.apiKeyInfo).not.toHaveProperty('nonSpending');
  });
});
