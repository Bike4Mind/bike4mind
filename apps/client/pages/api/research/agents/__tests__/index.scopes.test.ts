import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import { ApiKeyScope } from '@bike4mind/common';

type Handler = (req: Request, res: Response) => Promise<unknown>;

const refs = vi.hoisted(() => ({
  options: undefined as unknown,
  handlers: {} as Record<string, Handler>,
  create: vi.fn(),
}));

// Captures the baseApi options and each method's handler; the real assertApiKeyScope runs.
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: unknown) => {
    refs.options = options;
    const chain = {
      get: (handler: Handler) => ((refs.handlers.get = handler), chain),
      post: (handler: Handler) => ((refs.handlers.post = handler), chain),
    };
    return chain;
  },
}));
vi.mock('@server/middlewares/asyncHandler', () => ({ asyncHandler: (handler: Handler) => handler }));
vi.mock('@bike4mind/services', () => ({ researchAgentService: { list: vi.fn(), create: refs.create } }));
vi.mock('@bike4mind/database', () => ({ researchAgentRepository: {} }));

import '../index';

const CURRENT = new Date('2026-12-01T00:00:00.000Z');
const LEGACY = new Date('2024-01-01T00:00:00.000Z');

const post = (apiKeyInfo?: { scopes: string[]; createdAt: Date }) => {
  const req = { user: { id: 'u1' }, body: { name: 'n', description: 'd' }, apiKeyInfo } as unknown as Request;
  const res = { json: vi.fn() } as unknown as Response;
  return refs.handlers.post(req, res);
};

beforeEach(() => refs.create.mockReset().mockResolvedValue({ id: 'agent-1' }));

describe('/api/research/agents API key scopes', () => {
  it('admits agents:read, agents:write or admin at the baseApi door and grandfathers legacy keys', () => {
    expect(refs.options).toEqual({
      requiredScopes: [ApiKeyScope.READ_AGENTS, ApiKeyScope.WRITE_AGENTS, ApiKeyScope.ADMIN],
      grandfatherLegacyKeys: true,
    });
  });

  it('refuses POST with 403 for a current agents:read key and creates nothing', async () => {
    await expect(post({ scopes: [ApiKeyScope.READ_AGENTS], createdAt: CURRENT })).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(refs.create).not.toHaveBeenCalled();
  });

  it.each([ApiKeyScope.WRITE_AGENTS, ApiKeyScope.ADMIN])('creates for a current key holding %s', async scope => {
    await post({ scopes: [scope], createdAt: CURRENT });
    expect(refs.create).toHaveBeenCalledOnce();
  });

  it('creates for a legacy agents:read key inside the grandfather window', async () => {
    await post({ scopes: [ApiKeyScope.READ_AGENTS], createdAt: LEGACY });
    expect(refs.create).toHaveBeenCalledOnce();
  });

  it('creates for a session caller with no API key', async () => {
    await post();
    expect(refs.create).toHaveBeenCalledOnce();
  });
});
