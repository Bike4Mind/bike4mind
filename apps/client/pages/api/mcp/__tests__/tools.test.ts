// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';

type Mw = (req: Record<string, unknown>, res: unknown, next: (error?: unknown) => void) => unknown;

const h = vi.hoisted(() => ({
  baseApiOptions: [] as Array<Record<string, unknown> | undefined>,
  tools: [] as Record<string, unknown>[],
  access: vi.fn(),
}));

vi.mock('@bike4mind/server-utils/premium-generated/premiumMcpTools.generated', () => ({
  get premiumMcpTools() {
    return h.tools;
  },
}));
vi.mock('@server/entitlements/apiKeyScopeAccess', () => ({ resolveApiKeyScopeAccess: h.access }));
vi.mock('@server/middlewares/baseApi', async () => {
  const { decideScopeGate } = await import('@bike4mind/server-utils/middlewares/apiKeyScopeGate');
  const { ForbiddenError, UnauthorizedError } = await import('@bike4mind/common');
  return {
    baseApi: (options?: { requiredScopes?: string[] }) => {
      h.baseApiOptions.push(options);
      const chain: Record<string, unknown> = {};
      chain.get = (route: Mw) => async (req: Record<string, unknown>, res: unknown) => {
        if (!req.user) throw new UnauthorizedError('Unauthorized');
        const key = req.apiKeyInfo as { scopes: string[] } | undefined;
        if (key && decideScopeGate(options?.requiredScopes, key.scopes, new Set()).outcome !== 'allow') {
          throw new ForbiddenError('Insufficient API key permissions');
        }
        await route(req, res, () => {});
      };
      return chain;
    },
  };
});

const entry = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  title: name,
  description: `${name} tool`,
  method: 'GET',
  path: '/api/premium-example/items',
  requiredScopes: ['example:read'],
  params: [],
  ...extra,
});

const loadHandler = async (tools: Record<string, unknown>[]) => {
  vi.resetModules();
  h.baseApiOptions.length = 0;
  h.tools = tools;
  return (await import('../tools')).default as unknown as (req: unknown, res: unknown) => Promise<void>;
};

const call = async (
  handler: (req: unknown, res: unknown) => Promise<void>,
  caller: { user?: Record<string, unknown>; apiKeyInfo?: { scopes: string[] } }
) => {
  const { req, res } = createMocks({ method: 'GET' });
  Object.assign(req, caller);
  await handler(req, res);
  return { status: res._getStatusCode(), body: res._getJSONData() as { tools: { name: string }[] } };
};

const user = { id: 'u1' };

describe('GET /api/mcp/tools', () => {
  beforeEach(() => {
    h.access.mockReset();
    h.access.mockResolvedValue({ bypass: false, entitlements: new Set<string>() });
  });

  it('refuses an unauthenticated caller', async () => {
    const handler = await loadHandler([entry('example_read')]);
    await expect(call(handler, {})).rejects.toThrow('Unauthorized');
  });

  it('requires any scope an entry names, as the union across entries', async () => {
    await loadHandler([
      entry('example_read'),
      entry('example_write', { requiredScopes: ['example:write', 'example:read'] }),
    ]);
    expect(h.baseApiOptions[0]?.requiredScopes).toEqual(['example:read', 'example:write']);
  });

  it('answers an empty list to any authenticated caller when nothing is advertised', async () => {
    const handler = await loadHandler([]);
    expect(h.baseApiOptions[0]?.requiredScopes).toBeUndefined();
    expect(await call(handler, { user })).toEqual({ status: 200, body: { tools: [] } });
    expect((await call(handler, { user, apiKeyInfo: { scopes: ['notebooks:read'] } })).body).toEqual({ tools: [] });
    expect(h.access).not.toHaveBeenCalled();
  });

  it('lists only the entries an API key holds a scope for', async () => {
    const handler = await loadHandler([
      entry('example_read'),
      entry('example_write', { requiredScopes: ['example:write'] }),
      entry('example_either', { requiredScopes: ['example:write', 'example:read'] }),
    ]);
    const { status, body } = await call(handler, { user, apiKeyInfo: { scopes: ['example:read'] } });

    expect(status).toBe(200);
    expect(body.tools.map(t => t.name)).toEqual(['example_read', 'example_either']);
  });

  it('denies a key that holds none of the advertised scopes', async () => {
    const handler = await loadHandler([entry('example_read')]);
    await expect(call(handler, { user, apiKeyInfo: { scopes: ['notebooks:read'] } })).rejects.toThrow(
      'Insufficient API key permissions'
    );
  });

  it('gives a session caller every entry they are entitled to', async () => {
    const handler = await loadHandler([
      entry('example_read'),
      entry('example_write', { requiredScopes: ['example:write'] }),
    ]);
    const { body } = await call(handler, { user });
    expect(body.tools.map(t => t.name)).toEqual(['example_read', 'example_write']);
  });

  it('drops an entry whose entitlement the caller lacks', async () => {
    const handler = await loadHandler([
      entry('example_read'),
      entry('example_paid', { requiredEntitlement: 'example:pro' }),
    ]);
    const { body } = await call(handler, { user });

    expect(body.tools.map(t => t.name)).toEqual(['example_read']);
    expect(h.access).toHaveBeenCalledTimes(1);
  });

  it('hides an entry carrying an inherited entitlement from a session caller without it', async () => {
    const handler = await loadHandler([entry('example_inherited', { requiredEntitlement: 'example:scoped' })]);
    h.access.mockResolvedValue({ bypass: false, entitlements: new Set(['example:other']) });
    expect((await call(handler, { user })).body.tools).toEqual([]);
  });

  it('keeps an entitled entry for a holder and for the admin and developer bypass', async () => {
    const handler = await loadHandler([entry('example_paid', { requiredEntitlement: 'example:pro' })]);

    h.access.mockResolvedValue({ bypass: false, entitlements: new Set(['example:pro']) });
    expect((await call(handler, { user })).body.tools).toHaveLength(1);

    h.access.mockResolvedValue({ bypass: true, entitlements: new Set<string>() });
    expect((await call(handler, { user })).body.tools).toHaveLength(1);
  });

  it('checks the entitlement of a key by its own scopes first, so an out-of-scope entry is never resolved', async () => {
    const handler = await loadHandler([
      entry('example_read'),
      entry('example_paid', { requiredScopes: ['example:write'], requiredEntitlement: 'example:pro' }),
    ]);
    const { body } = await call(handler, { user, apiKeyInfo: { scopes: ['example:read'] } });

    expect(body.tools.map(t => t.name)).toEqual(['example_read']);
    expect(h.access).not.toHaveBeenCalled();
  });

  it('returns each entry as declared, with no fields added', async () => {
    const declared = entry('example_read', {
      params: [{ name: 'q', type: 'string', description: 'Q', required: false, in: 'query' }],
    });
    const handler = await loadHandler([declared]);
    expect((await call(handler, { user })).body.tools).toEqual([declared]);
  });
});
