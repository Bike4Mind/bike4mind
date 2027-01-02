import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';

const mocks = vi.hoisted(() => ({
  denial: vi.fn(),
  meter: vi.fn(),
  pause: vi.fn(),
  selected: vi.fn(),
  resolvePayer: vi.fn(),
  MissionPayerLostError: class extends Error {},
  loadCharter: vi.fn(),
  enroll: vi.fn(),
  resolveBackend: vi.fn(),
  runWakeCycle: vi.fn(),
  recordRequestFeatureUsed: vi.fn(),
  createTurnFeatureReporter: vi.fn(),
  onFeatureUsed: vi.fn(),
  flush: vi.fn(),
  materializer: vi.fn(),
}));

vi.mock('@bike4mind/server-utils/analytics/featureUsed', () => ({
  recordRequestFeatureUsed: mocks.recordRequestFeatureUsed,
}));
vi.mock('@bike4mind/server-utils/analytics/featureOperations', () => ({
  createTurnFeatureReporter: mocks.createTurnFeatureReporter,
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const h: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign(
      async (req: unknown, res: unknown) => h[(req as { method?: string }).method ?? 'GET']?.(req, res),
      {
        use: () => chain,
        post: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((h.POST = fns[fns.length - 1]), chain),
      }
    );
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({ rateLimit: () => () => undefined }));
vi.mock('@bike4mind/server-utils/deepAgent/contributedToolbelts', () => ({}));
vi.mock('@bike4mind/server-utils/deepAgent/wakeMetering', () => ({
  userAiAccessDenial: mocks.denial,
  missionWakeMeter: mocks.meter,
  pauseMission: mocks.pause,
  resolveMissionPayer: mocks.resolvePayer,
  MISSION_PAYER_LOST_BLOCKER: 'Mission paused: organization is no longer available.',
  MissionPayerLostError: mocks.MissionPayerLostError,
  MissionModelRefusedError: class extends Error {},
  isInsufficientCredits: () => false,
}));
vi.mock('@bike4mind/server-utils/billing/resolveRequestPayer', () => ({ resolveSelectedBillingOrgId: mocks.selected }));
vi.mock('@bike4mind/server-utils/deepAgent/enroll', () => ({ enrollDeepAgent: mocks.enroll }));
vi.mock('@bike4mind/server-utils/deepAgent/store', () => ({
  MongoDeepAgentStore: class {
    loadCharter = mocks.loadCharter;
  },
}));
vi.mock('@bike4mind/server-utils/deepAgent/llmSteps', () => ({ LlmWakeSteps: class {} }));
vi.mock('@bike4mind/server-utils/deepAgent/toolMaterializer', () => ({
  createDeepAgentToolMaterializer: mocks.materializer,
}));
vi.mock('@bike4mind/server-utils/deepAgent/resolveBackend', () => ({
  DEFAULT_WAKE_MODEL_ID: 'wake-model',
  resolveDeepAgentBackend: mocks.resolveBackend,
}));
vi.mock('@bike4mind/server-utils/deepAgent/missions', () => ({ loadLinkedAgentContext: vi.fn() }));
vi.mock('@bike4mind/server-utils/deepAgent/missionSessionBridge', () => ({ bridgeWakeToSession: vi.fn() }));
vi.mock('@bike4mind/server-utils/utils/thinkingVisibility', () => ({ resolveThinkingVisibilityForUserId: vi.fn() }));
vi.mock('@bike4mind/agents', () => ({
  createReActRunAct: vi.fn(),
  noopRunAct: vi.fn(),
  runWakeCycle: mocks.runWakeCycle,
}));

import handler from '../spin';

const SUSPENDED = 'Your account is suspended.';

const call = async (user: unknown, body: Record<string, unknown>) => {
  const { req, res } = createMocks({ method: 'POST', body });
  (req as Record<string, unknown>).user = user;
  await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return res;
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.createTurnFeatureReporter.mockReturnValue({ onFeatureUsed: mocks.onFeatureUsed, flush: mocks.flush });
  mocks.denial.mockResolvedValue(SUSPENDED);
  mocks.loadCharter.mockResolvedValue({ identity: { ownerUserId: 'owner-1' } });
});

describe('POST /api/deep-agent/spin account standing', () => {
  it('refuses a re-wake for a restricted mission owner before any backend is built', async () => {
    const res = await call({ id: 'admin-1', isAdmin: true }, { agentId: 'agent-1' });

    expect(res._getStatusCode()).toBe(403);
    expect(res._getJSONData()).toEqual({ error: SUSPENDED });
    expect(mocks.denial).toHaveBeenCalledWith('owner-1');
    expect(mocks.resolveBackend).not.toHaveBeenCalled();
    expect(mocks.runWakeCycle).not.toHaveBeenCalled();
  });

  it('refuses a restricted caller before enrolling a new agent', async () => {
    const res = await call({ id: 'dev-1', tags: ['developer'] }, {});

    expect(res._getStatusCode()).toBe(403);
    expect(mocks.denial).toHaveBeenCalledWith('dev-1');
    expect(mocks.enroll).not.toHaveBeenCalled();
    expect(mocks.resolveBackend).not.toHaveBeenCalled();
  });

  it('lets a healthy owner through to the wake', async () => {
    mocks.denial.mockResolvedValue(null);
    mocks.resolveBackend.mockResolvedValue(null);

    const res = await call({ id: 'admin-1', isAdmin: true }, { agentId: 'agent-1' });

    expect(mocks.resolveBackend).toHaveBeenCalledTimes(1);
    expect(mocks.meter).not.toHaveBeenCalled();
    expect(res._getStatusCode()).toBe(500);
  });
});

describe('POST /api/deep-agent/spin stored payer', () => {
  const admin = { id: 'admin-1', isAdmin: true };

  beforeEach(() => {
    mocks.denial.mockResolvedValue(null);
    mocks.meter.mockReset();
    mocks.resolveBackend.mockResolvedValue(null);
  });

  it.each(['org-1', null])('uses the mission wake meter for the stored payer %s', async billingOrganizationId => {
    mocks.loadCharter.mockResolvedValue({ identity: { ownerUserId: 'owner-1' }, billingOrganizationId });
    const meter = vi.fn();
    mocks.meter.mockResolvedValue(meter);

    await call(admin, { agentId: 'agent-1' });

    expect(mocks.meter).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'agent-1', expect.anything());
    expect(mocks.resolveBackend).toHaveBeenCalledExactlyOnceWith('wake-model', expect.anything(), undefined, meter);
  });

  it('stores the payer resolved for the caller on a new agent', async () => {
    mocks.selected.mockResolvedValue('org-1');
    mocks.resolvePayer.mockResolvedValue('org-1');
    mocks.enroll.mockResolvedValue({ agentId: 'agent-new' });

    await call(admin, {});

    expect(mocks.resolvePayer).toHaveBeenCalledExactlyOnceWith(admin, 'org-1');
    expect(mocks.enroll).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ownerUserId: 'admin-1', billingOrganizationId: 'org-1' }),
      expect.anything()
    );
  });

  it('refuses an account the caller does not belong to before enrolling', async () => {
    mocks.resolvePayer.mockRejectedValueOnce(new mocks.MissionPayerLostError('no longer'));
    const res = await call(admin, {});
    expect(res._getStatusCode()).toBe(403);
    expect(mocks.enroll).not.toHaveBeenCalled();
    expect(mocks.pause).not.toHaveBeenCalled();
  });

  it('pauses an ineligible mission before building a backend', async () => {
    mocks.loadCharter.mockResolvedValue({ identity: { ownerUserId: 'owner-1' }, billingOrganizationId: 'org-1' });
    const message = 'Mission paused: organization is no longer available.';
    mocks.meter.mockRejectedValue(new mocks.MissionPayerLostError(message));

    const res = await call(admin, { agentId: 'agent-1', enableTools: true });

    expect(res._getStatusCode()).toBe(403);
    expect(res._getJSONData()).toEqual({ error: message });
    expect(mocks.pause).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'agent-1', message, expect.anything());
    expect(mocks.resolveBackend).not.toHaveBeenCalled();
    expect(mocks.runWakeCycle).not.toHaveBeenCalled();
  });
});

describe('POST /api/deep-agent/spin feature use', () => {
  const caller = { id: 'admin-1', isAdmin: true };

  beforeEach(() => {
    mocks.denial.mockResolvedValue(null);
    mocks.resolveBackend.mockResolvedValue({ llm: {}, modelId: 'wake-model' });
  });

  it('counts a completed wake, and its tools, for the caller rather than the owner', async () => {
    mocks.runWakeCycle.mockResolvedValue({
      episode: { id: 'e1' },
      handoff: { wakeCount: 1 },
      charter: { semanticMemory: [], openQuestions: [] },
      groomed: false,
    });

    const res = await call(caller, { agentId: 'agent-1', enableTools: true });

    expect(res._getStatusCode()).toBe(200);
    expect(mocks.recordRequestFeatureUsed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ user: caller }),
      'deep_agent_run'
    );
    expect(mocks.createTurnFeatureReporter).toHaveBeenCalledWith(
      { userId: 'admin-1', client: 'web' },
      expect.anything()
    );
    expect(mocks.materializer).toHaveBeenCalledWith(
      expect.objectContaining({
        onFeatureUsed: mocks.onFeatureUsed,
        startedBy: { userId: 'admin-1', client: 'web' },
      })
    );
    expect(mocks.flush).toHaveBeenCalledOnce();
  });

  it('counts no run when the wake fails', async () => {
    mocks.runWakeCycle.mockRejectedValue(new Error('model exploded'));

    const res = await call(caller, { agentId: 'agent-1' });

    expect(res._getStatusCode()).toBe(500);
    expect(mocks.recordRequestFeatureUsed).not.toHaveBeenCalled();
    expect(mocks.flush).toHaveBeenCalledOnce();
  });
});
