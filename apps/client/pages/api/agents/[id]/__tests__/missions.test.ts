import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

type Handler = (req: unknown, res: unknown) => unknown;

const mockRefs = vi.hoisted(() => ({
  getHandler: null as null | Handler,
  postHandler: null as null | Handler,
}));

vi.mock('@server/middlewares/baseApi', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const chain: any = {
    use: () => chain,
    get: (fn: Handler) => {
      mockRefs.getHandler = fn;
      return chain;
    },
    post: (fn: Handler) => {
      mockRefs.postHandler = fn;
      return chain;
    },
  };
  return { baseApi: () => chain };
});
vi.mock('@server/middlewares/perUserRateLimit', () => ({ blockedAtZeroTierLimit: (n: number) => n }));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const agentFindById = vi.hoisted(() => vi.fn());
const userFindById = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/database', () => ({
  agentRepository: { findById: agentFindById },
  userRepository: { findById: userFindById },
}));
const { assertOwnerCanAfford, resolveMissionPayer, MissionPayerLostError } = vi.hoisted(() => ({
  resolveMissionPayer: vi.fn(async (_owner: unknown, named: unknown) => (named === undefined ? 'saved-org' : named)),
  assertOwnerCanAfford: vi.fn(),
  MissionPayerLostError: class extends Error {},
}));
vi.mock('@bike4mind/server-utils/deepAgent/wakeMetering', () => ({
  assertOwnerCanFundWake: assertOwnerCanAfford,
  resolveMissionPayer,
  isInsufficientCredits: () => false,
  MissionModelRefusedError: class extends Error {},
  MissionPayerLostError,
}));

const resolveSelectedBillingOrgId = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/billing/resolveRequestPayer', () => ({ resolveSelectedBillingOrgId }));

const enrollMissionForAgent = vi.hoisted(() => vi.fn());
const listMissionsForAgent = vi.hoisted(() => vi.fn());
const discardEnrolledMission = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/deepAgent/missions', () => ({
  enrollMissionForAgent,
  listMissionsForAgent,
  discardEnrolledMission,
}));
vi.mock('@bike4mind/server-utils/deepAgent/store', () => ({ MongoDeepAgentStore: class MongoDeepAgentStore {} }));
const runMissionFirstWake = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/deepAgent/firstWake', () => ({ runMissionFirstWake }));
const recordRequestFeatureUsed = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/analytics/featureUsed', () => ({ recordRequestFeatureUsed }));
const onFeatureUsed = vi.hoisted(() => vi.fn());
const createTurnFeatureReporter = vi.hoisted(() =>
  vi.fn((_origin: unknown, _logger: unknown) => ({ onFeatureUsed, flush: async () => {} }))
);
vi.mock('@bike4mind/server-utils/analytics/featureOperations', () => ({ createTurnFeatureReporter }));

vi.mock('@server/agents/agentScopes', async importOriginal => {
  const actual = await importOriginal<typeof import('@server/agents/agentScopes')>();
  return {
    ...actual,
    assertAgentsReadScope: vi.fn(actual.assertAgentsReadScope),
    assertAgentsWriteScope: vi.fn(actual.assertAgentsWriteScope),
  };
});

import '@pages/api/agents/[id]/missions';
import { ApiKeyScope, MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE, spendFrozenError } from '@bike4mind/common';
import { ForbiddenError } from '@bike4mind/utils';
import { AI_ACCESS_PENDING_REVIEW_MESSAGE } from '@bike4mind/services/userService/accountState';
import { assertAgentsReadScope, assertAgentsWriteScope } from '@server/agents/agentScopes';

const SHARED_AGENT = { id: 'a1', userId: 'owner', users: [{ userId: 'u1', permissions: ['read'] }] };
const OWNED_AGENT = { id: 'a1', userId: 'u1', users: [] };
const NOT_FOUND_BODY = { error: 'Agent not found' };

function invoke(
  method: 'GET' | 'POST',
  user: Record<string, unknown>,
  query: Record<string, unknown> = { id: 'a1' },
  extra: Record<string, unknown> = {}
) {
  const { req, res } = createMocks({ method, query, body: { goal: 'ship it' } });
  Object.assign(req, { user, ...extra });
  const handler = method === 'GET' ? mockRefs.getHandler! : mockRefs.postHandler!;
  return { req, res, run: () => handler(req, res) };
}

const developer = { id: 'u1', isAdmin: false, tags: ['developer'] };

// Every wrong-scope test below needs the gate un-staged so the scope actually enforces.
const originalStaging = process.env.API_KEY_SCOPE_STAGING;

beforeEach(() => {
  delete process.env.API_KEY_SCOPE_STAGING;
});

afterEach(() => {
  if (originalStaging === undefined) delete process.env.API_KEY_SCOPE_STAGING;
  else process.env.API_KEY_SCOPE_STAGING = originalStaging;
});

describe('GET /api/agents/[id]/missions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listMissionsForAgent.mockResolvedValue([]);
  });

  it('asserts the agents:read scope with the request', async () => {
    agentFindById.mockResolvedValue(OWNED_AGENT);
    const { req, run } = invoke('GET', developer);
    await run();
    expect(assertAgentsReadScope).toHaveBeenCalledWith(req);
  });

  it('refuses a key holding only agents:write before any repository read', async () => {
    const { run } = invoke('GET', developer, { id: 'a1' }, { apiKeyInfo: { scopes: [ApiKeyScope.WRITE_AGENTS] } });
    await expect(run()).rejects.toBeInstanceOf(ForbiddenError);
    expect(agentFindById).not.toHaveBeenCalled();
    expect(listMissionsForAgent).not.toHaveBeenCalled();
  });

  it('answers a stranger and a missing id with the same status and body', async () => {
    agentFindById.mockResolvedValueOnce(SHARED_AGENT);
    const stranger = invoke('GET', { id: 'stranger', isAdmin: false });
    await stranger.run();

    agentFindById.mockResolvedValueOnce(null);
    const missing = invoke('GET', { id: 'stranger', isAdmin: false });
    await missing.run();

    expect(stranger.res._getStatusCode()).toBe(404);
    expect(missing.res._getStatusCode()).toBe(404);
    expect(stranger.res._getJSONData()).toEqual(NOT_FOUND_BODY);
    expect(stranger.res._getData()).toBe(missing.res._getData());
    expect(listMissionsForAgent).not.toHaveBeenCalled();
  });

  it('lets a user the agent is shared with read the roster', async () => {
    agentFindById.mockResolvedValue(SHARED_AGENT);
    const { res, run } = invoke('GET', developer);
    await run();
    expect(res._getStatusCode()).toBe(200);
    expect(listMissionsForAgent).toHaveBeenCalledWith('a1');
  });

  it('lets an admin read any existing agent but still 404s a missing one', async () => {
    agentFindById.mockResolvedValueOnce(SHARED_AGENT);
    const existing = invoke('GET', { id: 'admin', isAdmin: true });
    await existing.run();
    expect(existing.res._getStatusCode()).toBe(200);

    agentFindById.mockResolvedValueOnce(null);
    const missing = invoke('GET', { id: 'admin', isAdmin: true });
    await missing.run();
    expect(missing.res._getStatusCode()).toBe(404);
    expect(missing.res._getJSONData()).toEqual(NOT_FOUND_BODY);
  });
});

describe('POST /api/agents/[id]/missions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    agentFindById.mockResolvedValue(OWNED_AGENT);
    userFindById.mockReset().mockResolvedValue(null);
    resolveSelectedBillingOrgId.mockReset().mockResolvedValue(undefined);
    discardEnrolledMission.mockReset().mockResolvedValue(undefined);
  });

  it('refuses a key holding only agents:read before any repository read', async () => {
    const { run } = invoke('POST', developer, { id: 'a1' }, { apiKeyInfo: { scopes: [ApiKeyScope.READ_AGENTS] } });
    await expect(run()).rejects.toBeInstanceOf(ForbiddenError);
    expect(agentFindById).not.toHaveBeenCalled();
    expect(enrollMissionForAgent).not.toHaveBeenCalled();
  });

  it('lets an admin create a mission on an agent shared with others and passes the admin flag on', async () => {
    agentFindById.mockResolvedValue(SHARED_AGENT);
    userFindById.mockResolvedValue({ id: 'owner' });
    enrollMissionForAgent.mockResolvedValue({ missionId: 'm1' });
    runMissionFirstWake.mockResolvedValue({
      episode: { id: 'e1', policyDecision: 'ok', actionsTaken: [], reflection: '', scopeLocks: [], tokensSpent: 0 },
      handoff: { wakeCount: 1, nextIntendedAction: 'next' },
    });
    const { res, run } = invoke('POST', { id: 'admin', isAdmin: true });
    await run();
    expect(res._getStatusCode()).toBe(200);
    expect(enrollMissionForAgent).toHaveBeenCalledWith(
      expect.objectContaining({ callerIsAdmin: true }),
      expect.anything()
    );
    // Counted for the admin who started it, not the agent's owner.
    expect(recordRequestFeatureUsed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ user: { id: 'admin', isAdmin: true } }),
      'deep_agent_run'
    );
    expect(createTurnFeatureReporter).toHaveBeenCalledWith({ userId: 'admin', client: 'web' }, expect.anything());
    expect(runMissionFirstWake).toHaveBeenCalledWith(
      'm1',
      expect.objectContaining({ onFeatureUsed, startedBy: { userId: 'admin', client: 'web' } })
    );
  });

  it.each([
    ['a scoped key', { apiKeyInfo: { scopes: [ApiKeyScope.WRITE_AGENTS] } }, { adminRoleWithheld: true }],
    [
      'an admin key',
      { apiKeyInfo: { scopes: [ApiKeyScope.ADMIN, ApiKeyScope.WRITE_AGENTS] } },
      { adminRoleWithheld: false },
    ],
    ['a session', {}, undefined],
  ])('records the model admission context of %s', async (_label, extra, apiKeyModelAdmission) => {
    enrollMissionForAgent.mockRejectedValue(new Error('no agent x'));
    await invoke('POST', developer, { id: 'a1' }, extra).run();
    expect(enrollMissionForAgent).toHaveBeenCalledWith(
      expect.objectContaining({ apiKeyModelAdmission }),
      expect.anything()
    );
  });

  it.each([
    ['org-1', 'org-1'],
    [null, null],
    [undefined, 'saved-org'],
  ])("checks and stores the payer for the caller's selected account %s on their own agent", async (selected, payer) => {
    resolveSelectedBillingOrgId.mockResolvedValue(selected);
    enrollMissionForAgent.mockRejectedValue(new Error('no agent x'));
    const { req, run } = invoke('POST', developer);
    await run();
    expect(resolveSelectedBillingOrgId).toHaveBeenCalledExactlyOnceWith(req);
    expect(assertOwnerCanAfford).toHaveBeenCalledWith(developer, expect.anything(), payer, undefined);
    expect(enrollMissionForAgent.mock.calls[0][0].billingOrganizationId).toBe(payer);
  });

  it("does not apply an admin's selected account to a mission for someone else's agent", async () => {
    agentFindById.mockResolvedValue(SHARED_AGENT);
    userFindById.mockResolvedValue({ id: 'owner' });
    resolveSelectedBillingOrgId.mockResolvedValue('admin-org');
    enrollMissionForAgent.mockRejectedValue(new Error('no agent x'));
    await invoke('POST', { id: 'admin', isAdmin: true }).run();
    expect(resolveSelectedBillingOrgId).not.toHaveBeenCalled();
    expect(assertOwnerCanAfford).toHaveBeenCalledWith({ id: 'owner' }, expect.anything(), 'saved-org', undefined);
    expect(enrollMissionForAgent.mock.calls[0][0]).toMatchObject({
      expectedOwnerUserId: 'owner',
      billingOrganizationId: 'saved-org',
    });
    expect(resolveMissionPayer).toHaveBeenCalledWith({ id: 'owner' }, undefined);
  });

  it('refuses enrollment when the agent has an owner who no longer exists', async () => {
    agentFindById.mockResolvedValue(SHARED_AGENT);
    const { res, run } = invoke('POST', { id: 'admin', isAdmin: true });
    await run();
    expect(res._getStatusCode()).toBe(404);
    expect(enrollMissionForAgent).not.toHaveBeenCalled();
  });

  it('uses the saved payer for an admin creating a mission on an agent with no user owner', async () => {
    agentFindById.mockResolvedValue({ id: 'a1', users: [] });
    const admin = { id: 'admin', isAdmin: true };
    enrollMissionForAgent.mockRejectedValue(new Error('no agent x'));
    await invoke('POST', admin).run();
    expect(resolveSelectedBillingOrgId).not.toHaveBeenCalled();
    expect(assertOwnerCanAfford).toHaveBeenCalledWith(admin, expect.anything(), 'saved-org', undefined);
  });

  it('refuses the first wake and discards enrollment if the stored payer is no longer eligible', async () => {
    enrollMissionForAgent.mockResolvedValue({ missionId: 'm1' });
    const message = 'The mission owner can no longer use the billing organization.';
    runMissionFirstWake.mockRejectedValueOnce(new MissionPayerLostError(message));
    const { res, run } = invoke('POST', developer);
    await run();
    expect(res._getStatusCode()).toBe(403);
    expect(res._getJSONData()).toEqual({ error: message });
    expect(discardEnrolledMission).toHaveBeenCalledExactlyOnceWith('m1');
  });

  it('refuses a selected organization the caller cannot use before enrolling', async () => {
    resolveSelectedBillingOrgId.mockRejectedValueOnce(new ForbiddenError('not a member'));
    await expect(invoke('POST', developer).run()).rejects.toBeInstanceOf(ForbiddenError);
    expect(enrollMissionForAgent).not.toHaveBeenCalled();
  });

  it('asserts the agents:write scope with the request', async () => {
    enrollMissionForAgent.mockRejectedValue(new Error('no agent x'));
    const { req, run } = invoke('POST', developer);
    await run();
    expect(assertAgentsWriteScope).toHaveBeenCalledWith(req);
  });

  it.each(['not your agent', 'no agent x'])('maps an enroll failure "%s" to the generic 404', async message => {
    enrollMissionForAgent.mockRejectedValue(new Error(message));
    const { res, run } = invoke('POST', developer);
    await run();
    expect(res._getStatusCode()).toBe(404);
    expect(res._getJSONData()).toEqual(NOT_FOUND_BODY);
  });

  it('discards the enrolled mission when its first wake fails, keeping the error mapping', async () => {
    enrollMissionForAgent.mockResolvedValue({ missionId: 'm1' });
    discardEnrolledMission.mockResolvedValue(undefined);
    runMissionFirstWake.mockRejectedValue(new Error('model exploded'));
    const { res, run } = invoke('POST', developer);
    await run();
    expect(discardEnrolledMission).toHaveBeenCalledWith('m1');
    expect(res._getStatusCode()).toBe(500);
    expect(recordRequestFeatureUsed).not.toHaveBeenCalled();
  });

  it('keeps the first-wake error when discarding the mission also fails', async () => {
    enrollMissionForAgent.mockResolvedValue({ missionId: 'm1' });
    discardEnrolledMission.mockRejectedValue(new Error('db down'));
    runMissionFirstWake.mockRejectedValue(new Error('model exploded'));
    const { res, run } = invoke('POST', developer);
    await run();
    expect(res._getStatusCode()).toBe(500);
  });

  it('lets a first wake refused by a spend freeze reach the shared 403 handler, discarding the mission', async () => {
    enrollMissionForAgent.mockResolvedValue({ missionId: 'm1' });
    discardEnrolledMission.mockResolvedValue(undefined);
    runMissionFirstWake.mockRejectedValue(
      spendFrozenError({ scopeType: 'User', frozenAt: new Date('2026-11-16T00:00:00Z') })
    );
    const { run } = invoke('POST', developer);
    await expect(run()).rejects.toMatchObject({ statusCode: 403, additionalInfo: { errorCode: 'spend_frozen' } });
    expect(discardEnrolledMission).toHaveBeenCalledWith('m1');
  });

  it('passes a first-wake subscription refusal to the shared handler after discarding the mission', async () => {
    enrollMissionForAgent.mockResolvedValue({ missionId: 'm1' });
    discardEnrolledMission.mockResolvedValue(undefined);
    const error = new ForbiddenError('Plan required for this model', {
      errorCode: MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE,
      reason: 'api_key_requires_subscription',
    });
    runMissionFirstWake.mockRejectedValue(error);

    const { run } = invoke('POST', developer);
    await expect(run()).rejects.toBe(error);
    expect(discardEnrolledMission).toHaveBeenCalledWith('m1');
  });

  it("answers a restricted owner's first-wake refusal with its 403, not a 500", async () => {
    enrollMissionForAgent.mockResolvedValue({ missionId: 'm1' });
    discardEnrolledMission.mockResolvedValue(undefined);
    runMissionFirstWake.mockRejectedValue(new ForbiddenError(AI_ACCESS_PENDING_REVIEW_MESSAGE));
    const { res, run } = invoke('POST', developer);
    await run();
    expect(discardEnrolledMission).toHaveBeenCalledWith('m1');
    expect(res._getStatusCode()).toBe(403);
    expect(res._getJSONData()).toEqual({ error: AI_ACCESS_PENDING_REVIEW_MESSAGE });
  });

  it('answers an unrelated enroll failure with a 500', async () => {
    enrollMissionForAgent.mockRejectedValue(new Error('database exploded'));
    const { res, run } = invoke('POST', developer);
    await run();
    expect(res._getStatusCode()).toBe(500);
  });

  it('refuses an out-of-credits agent owner before enrolling, so no orphan mission is left', async () => {
    agentFindById.mockResolvedValue(SHARED_AGENT);
    userFindById.mockResolvedValue({ id: 'owner' });
    assertOwnerCanAfford.mockRejectedValueOnce(Object.assign(new Error('Insufficient credits'), { statusCode: 422 }));
    const { run } = invoke('POST', { id: 'admin', isAdmin: true });
    await expect(run()).rejects.toMatchObject({ statusCode: 422 });
    expect(assertOwnerCanAfford).toHaveBeenCalledWith({ id: 'owner' }, expect.anything(), 'saved-org', undefined);
    expect(enrollMissionForAgent).not.toHaveBeenCalled();
    expect(runMissionFirstWake).not.toHaveBeenCalled();
  });

  it('rejects a shared viewer with 403 before enrolling', async () => {
    agentFindById.mockResolvedValue(SHARED_AGENT);
    const { res, run } = invoke('POST', developer);
    await run();
    expect(res._getStatusCode()).toBe(403);
    expect(res._getJSONData()).toEqual({ error: "You don't have permission to create missions for this agent" });
    expect(enrollMissionForAgent).not.toHaveBeenCalled();
  });

  it('answers a stranger and a missing agent with the same 404 before enrolling', async () => {
    agentFindById.mockResolvedValueOnce(SHARED_AGENT);
    const stranger = invoke('POST', { id: 'stranger', isAdmin: false, tags: ['developer'] });
    await stranger.run();

    agentFindById.mockResolvedValueOnce(null);
    const missing = invoke('POST', { id: 'stranger', isAdmin: false, tags: ['developer'] });
    await missing.run();

    expect(stranger.res._getStatusCode()).toBe(404);
    expect(stranger.res._getData()).toBe(missing.res._getData());
    expect(stranger.res._getJSONData()).toEqual(NOT_FOUND_BODY);
    expect(enrollMissionForAgent).not.toHaveBeenCalled();
  });

  it('answers an admin with a missing agent with 404 before enrolling', async () => {
    agentFindById.mockResolvedValue(null);
    const { res, run } = invoke('POST', { id: 'admin', isAdmin: true });
    await run();
    expect(res._getStatusCode()).toBe(404);
    expect(enrollMissionForAgent).not.toHaveBeenCalled();
  });
});
