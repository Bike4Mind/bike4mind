/**
 * Same #3084 bug class as configs.ts, but this route queues real side effects (proactive-message
 * sends), so it's gated at write level: any owner or update-permission sharee may trigger it, a
 * read-only share may not, and a non-share gets 404 (never the old 401 that force-logs a caller out).
 *
 * Also pins that only the CALLER's OWN configs get queued: this endpoint bypasses the cron path's
 * activeHours/minIntervalHours eligibility gates entirely, so without an ownership filter a write
 * sharee could force another user's (e.g. the owner's) config to fire on demand and spend that
 * user's LLM keys/credits - a session-level write grant must not translate into that.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import type { Request, Response } from 'express';
import { NotFoundError } from '@bike4mind/utils';
import { insufficientCreditsError } from '@bike4mind/common';

type RouteHandler = (req: Request, res: Response) => unknown;

interface MockChain {
  post: (fn: RouteHandler) => MockChain;
}

const mockRefs = vi.hoisted(() => ({
  postHandler: null as null | RouteHandler,
  findById: vi.fn(),
  findBySessionId: vi.fn(),
  sendToQueue: vi.fn(),
  assertOwnerCanAfford: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => {
  const chain: MockChain = {
    post: fn => {
      mockRefs.postHandler = fn;
      return chain;
    },
  };
  return { baseApi: () => chain };
});

vi.mock('@bike4mind/database', () => ({
  sessionRepository: { findById: (...args: unknown[]) => mockRefs.findById(...args) },
  sessionAgentConfigRepository: { findBySessionId: (...args: unknown[]) => mockRefs.findBySessionId(...args) },
}));
// assertSessionAccess reads the session through the model subpath, so it has to see the same repository.
vi.mock('@bike4mind/database/models/auth/SessionModel', async () => ({
  sessionRepository: (await import('@bike4mind/database')).sessionRepository,
}));

vi.mock('@bike4mind/server-utils/utils/sqs', () => ({
  sendToQueue: (...args: unknown[]) => mockRefs.sendToQueue(...args),
}));
vi.mock('@bike4mind/server-utils/utils/dlqRegistry', () => ({ getSourceQueueUrl: () => 'queue-url' }));
vi.mock('@bike4mind/server-utils/billing/meterPlatformCompletion', () => ({
  assertOwnerCanAfford: (...args: unknown[]) => mockRefs.assertOwnerCanAfford(...args),
}));

// Import after mocks so the chain captures the handler; exercises the real assertSessionAccess.
import '../trigger-proactive-messages';

// node-mocks-http's mock doesn't structurally satisfy Express's Request/Response (the real
// handler signature, per baseApi's Req/Res generics) - one cast is unavoidable, kept to this
// single helper so every call site gets the real types back instead of `any`.
function invoke(userId: string, auth: object = {}): { req: Request; res: Response } {
  const { req, res } = createMocks({ method: 'POST', query: { id: 'aaaaaaaaaaaaaaaaaaaaaaaa' } });
  const typedReq = req as unknown as Request;
  typedReq.user = { id: userId, groups: [] } as Request['user'];
  typedReq.logger = { info: vi.fn(), error: vi.fn() } as unknown as Request['logger'];
  Object.assign(typedReq, auth);
  return { req: typedReq, res: res as unknown as Response };
}

describe('POST /api/sessions/[id]/agents/trigger-proactive-messages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRefs.sendToQueue.mockResolvedValue(undefined);
    mockRefs.assertOwnerCanAfford.mockResolvedValue(undefined);
  });

  it("queues the owner's own enabled config", async () => {
    mockRefs.findById.mockResolvedValue({ id: 'aaaaaaaaaaaaaaaaaaaaaaaa', userId: 'owner', users: [] });
    mockRefs.findBySessionId.mockResolvedValue([
      { id: 'cfg-1', agentId: 'agent-1', userId: 'owner', proactiveMessaging: { enabled: true } },
    ]);
    const { req, res } = invoke('owner');

    await mockRefs.postHandler!(req, res);

    expect(mockRefs.sendToQueue).toHaveBeenCalledWith('queue-url', { sessionAgentConfigId: 'cfg-1' });
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ success: true, triggeredCount: 1, totalEnabledAgents: 1 });
  });

  it.each([
    [['ai:chat'], true],
    [['admin:*'], false],
  ])('queues the API key signal and admin scope for %j', async (scopes, adminRoleWithheld) => {
    mockRefs.findById.mockResolvedValue({ id: 'aaaaaaaaaaaaaaaaaaaaaaaa', userId: 'owner', users: [] });
    mockRefs.findBySessionId.mockResolvedValue([
      { id: 'cfg-1', agentId: 'agent-1', userId: 'owner', proactiveMessaging: { enabled: true } },
    ]);
    const { req, res } = invoke('owner', { apiKeyInfo: { keyId: 'key-1', scopes } });

    await mockRefs.postHandler!(req, res);

    expect(mockRefs.sendToQueue).toHaveBeenCalledExactlyOnceWith('queue-url', {
      sessionAgentConfigId: 'cfg-1',
      viaApiKey: true,
      adminRoleWithheld,
    });
  });

  it('checks and queues the account selected in the web client', async () => {
    mockRefs.findById.mockResolvedValue({ id: 'aaaaaaaaaaaaaaaaaaaaaaaa', userId: 'owner', users: [] });
    mockRefs.findBySessionId.mockResolvedValue([
      { id: 'cfg-1', agentId: 'agent-1', userId: 'owner', proactiveMessaging: { enabled: true } },
    ]);
    const { req, res } = invoke('owner', { headers: { 'x-billing-account': 'personal' } });

    await mockRefs.postHandler!(req, res);

    expect(mockRefs.assertOwnerCanAfford).toHaveBeenCalledWith(expect.objectContaining({ id: 'owner' }), null);
    expect(mockRefs.sendToQueue).toHaveBeenCalledExactlyOnceWith('queue-url', {
      sessionAgentConfigId: 'cfg-1',
      billingOrganizationId: null,
    });
  });

  it('lets an update-permission sharee trigger their OWN config', async () => {
    mockRefs.findById.mockResolvedValue({
      id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      userId: 'owner',
      users: [{ userId: 'editor', permissions: ['read', 'update'] }],
    });
    mockRefs.findBySessionId.mockResolvedValue([
      { id: 'cfg-2', agentId: 'agent-2', userId: 'editor', proactiveMessaging: { enabled: true } },
    ]);
    const { req, res } = invoke('editor');

    await mockRefs.postHandler!(req, res);

    expect(mockRefs.sendToQueue).toHaveBeenCalledWith('queue-url', { sessionAgentConfigId: 'cfg-2' });
    expect(res._getJSONData()).toMatchObject({ success: true, triggeredCount: 1, totalEnabledAgents: 1 });
  });

  it("does NOT let a write sharee trigger the OWNER's config - only their own", async () => {
    mockRefs.findById.mockResolvedValue({
      id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      userId: 'owner',
      users: [{ userId: 'editor', permissions: ['read', 'update'] }],
    });
    mockRefs.findBySessionId.mockResolvedValue([
      { id: 'cfg-owner', agentId: 'agent-1', userId: 'owner', proactiveMessaging: { enabled: true } },
    ]);
    const { req, res } = invoke('editor');

    await mockRefs.postHandler!(req, res);

    expect(mockRefs.sendToQueue).not.toHaveBeenCalled();
    expect(res._getJSONData()).toMatchObject({ success: true, triggeredCount: 0, totalEnabledAgents: 0 });
  });

  it('404s a read-only sharee (write-level action, not a read)', async () => {
    mockRefs.findById.mockResolvedValue({
      id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      userId: 'owner',
      users: [{ userId: 'viewer', permissions: ['read'] }],
    });
    const { req, res } = invoke('viewer');

    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(NotFoundError);
    expect(mockRefs.findBySessionId).not.toHaveBeenCalled();
  });

  it('404s (not 401s) a caller with no share on the session', async () => {
    mockRefs.findById.mockResolvedValue({ id: 'aaaaaaaaaaaaaaaaaaaaaaaa', userId: 'owner', users: [] });
    const { req, res } = invoke('stranger');

    await expect(mockRefs.postHandler!(req, res)).rejects.toThrow(NotFoundError);
  });

  it('refuses a caller who cannot pay with 422 before queueing anything', async () => {
    mockRefs.findById.mockResolvedValue({ id: 'aaaaaaaaaaaaaaaaaaaaaaaa', userId: 'owner', users: [] });
    mockRefs.findBySessionId.mockResolvedValue([
      { id: 'cfg-1', agentId: 'agent-1', userId: 'owner', proactiveMessaging: { enabled: true } },
    ]);
    mockRefs.assertOwnerCanAfford.mockRejectedValue(insufficientCreditsError('Insufficient credits'));
    const { req, res } = invoke('owner');

    await expect(mockRefs.postHandler!(req, res)).rejects.toMatchObject({ statusCode: 422 });
    expect(mockRefs.assertOwnerCanAfford).toHaveBeenCalledWith(expect.objectContaining({ id: 'owner' }), undefined);
    expect(mockRefs.sendToQueue).not.toHaveBeenCalled();
  });
});
