// @vitest-environment node
/**
 * Route tests for /api/studio/compositions/[id]/actions. `baseApi`, CSRF, rate limiting, the feature flag, the AI
 * access guard, the composition service, the billing-org resolver, the tool config and the production tools are
 * stubbed; the route's parsing, action mapping (server/studio/productionActions.ts) and response shaping run for real.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { NotFoundError } from '@bike4mind/common';

type Mw = (req: unknown, res: MockRes, next: () => void) => unknown;
type MockRes = { status: (code: number) => { json: (body: unknown) => unknown } };

const mocks = vi.hoisted(() => ({
  order: [] as string[],
  flag: { open: true, features: [] as string[] },
  assertAiAccessAllowed: vi.fn(),
  getComposition: vi.fn(),
  resolveOrg: vi.fn(),
  buildConfig: vi.fn(),
  generateShot: vi.fn(),
  addAudio: vi.fn(),
  implementation: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const used: Mw[] = [];
    const routes: Record<string, Mw[]> = {};
    const dispatch = async (req: { method: string }, res: MockRes) => {
      for (const handler of [...used, ...(routes[req.method] ?? [])]) {
        let advanced = false;
        await handler(req, res, () => {
          advanced = true;
        });
        if (!advanced) return;
      }
    };
    const chain = Object.assign(dispatch, {
      use: (mw: Mw) => {
        used.push(mw);
        return chain;
      },
      post: (...handlers: Mw[]) => {
        routes.POST = handlers;
        return chain;
      },
    });
    return chain;
  },
}));
const step = (name: string) => () => (_req: unknown, _res: unknown, next: () => void) => {
  mocks.order.push(name);
  next();
};
vi.mock('@server/middlewares/asyncHandler', () => ({ asyncHandler: (fn: unknown) => fn }));
vi.mock('@server/middlewares/perUserRateLimit', () => ({ perUserRateLimit: step('rateLimit') }));
vi.mock('@server/middlewares/csrfProtection', () => ({ csrfProtection: step('csrf') }));
vi.mock('@bike4mind/server-utils/middlewares/studioFeatureFlag', () => ({
  requireStudioFeature: (feature: string) => {
    mocks.flag.features.push(feature);
    return (_req: unknown, res: MockRes, next: () => void) => {
      mocks.order.push('flag');
      return mocks.flag.open ? next() : res.status(403).json({ error: 'FEATURE_DISABLED' });
    };
  },
}));
vi.mock('@bike4mind/server-utils/auth/assertAiAccessAllowed', () => ({
  assertAiAccessAllowed: mocks.assertAiAccessAllowed,
}));
vi.mock('@bike4mind/services', () => ({ studioCompositionService: { getComposition: mocks.getComposition } }));
vi.mock('@bike4mind/services/llm/tools', () => ({
  productionGenerateShotTool: { implementation: (...args: unknown[]) => mocks.implementation('shot', ...args) },
  productionAddAudioTool: { implementation: (...args: unknown[]) => mocks.implementation('audio', ...args) },
}));
vi.mock('@server/billing/resolveMediaBillingOrgId', () => ({ resolveMediaBillingOrgId: mocks.resolveOrg }));
vi.mock('@server/studio/productionActionConfig', () => ({ buildProductionActionConfig: mocks.buildConfig }));
vi.mock('@server/studio/studioCompositionAdapters', () => ({ studioCompositionAdapters: { stub: 'adapters' } }));

const { default: handler } = await import('../[id]/actions');

const ID = 'a'.repeat(24);
const TAKE = 'b'.repeat(24);
const ORG = '0'.repeat(23) + '1';
const USER = { id: 'user-1', organizationId: ORG };
const RUN = 'run-0000-0001';
const CONFIG = { stub: 'config' };

const composition = {
  id: ID,
  brief: { summary: 'a spring sale' },
  shots: [{ id: 'shot-1', title: 'Hook', fileIds: [TAKE], chosenFileId: TAKE, prompt: 'A bottle', voiceLine: 'Hi.' }],
};

type Handler = (req: unknown, res: unknown) => Promise<void>;
const call = async (body: unknown, query: Record<string, string> = { id: ID }) => {
  const { req, res } = createMocks({ method: 'POST', body: body as Record<string, unknown>, query });
  Object.assign(req, { user: USER, logger: { error: vi.fn() } });
  await (handler as unknown as Handler)(req, res);
  const raw = res._getData();
  return { status: res._getStatusCode(), body: raw === '' ? undefined : res._getJSONData() };
};

describe('/api/studio/compositions/[id]/actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.order.length = 0;
    mocks.flag.open = true;
    mocks.getComposition.mockResolvedValue(composition);
    mocks.resolveOrg.mockResolvedValue(ORG);
    mocks.buildConfig.mockResolvedValue(CONFIG);
    mocks.implementation.mockImplementation((tool: string) => ({
      toolFn: tool === 'shot' ? mocks.generateShot : mocks.addAudio,
    }));
    mocks.generateShot.mockResolvedValue(JSON.stringify({ shots: [{ id: 'shot-1' }] }));
    mocks.addAudio.mockResolvedValue(JSON.stringify({ added: { voice: 1 } }));
  });

  it('checks the Productions flag, then CSRF, then the rate limit, and runs nothing when the flag is off', async () => {
    expect(mocks.flag.features).toEqual(['productions']);
    await call({ action: { kind: 'change_music' }, runId: RUN });
    expect(mocks.order).toEqual(['flag', 'csrf', 'rateLimit']);

    mocks.flag.open = false;
    expect((await call({ action: { kind: 'change_music' }, runId: RUN })).status).toBe(403);
    expect(mocks.getComposition).toHaveBeenCalledTimes(1);
  });

  it("runs the action's tool for the caller, billing their resolved organization", async () => {
    const { status, body } = await call({ action: { kind: 'animate_shot', shotId: 'shot-1' }, runId: RUN });

    expect(status).toBe(200);
    expect(body).toEqual({ status: 'done' });
    expect(mocks.assertAiAccessAllowed).toHaveBeenCalledWith(USER);
    expect(mocks.getComposition).toHaveBeenCalledWith(USER.id, { stub: 'adapters' }, ID);
    expect(mocks.buildConfig).toHaveBeenCalledWith({
      userId: USER.id,
      runId: RUN,
      organizationId: ORG,
      origin: { client: 'web' },
      needs: { image: false, video: true, music: false, audio: false },
    });
    const [[tool, context, config]] = mocks.implementation.mock.calls;
    expect(tool).toBe('shot');
    expect(context).toMatchObject({ userId: USER.id, user: USER, organizationId: ORG });
    expect(config).toBe(CONFIG);
    expect(mocks.generateShot).toHaveBeenCalledWith({
      compositionId: ID,
      shotIds: ['shot-1'],
      animate: true,
      reanimate: true,
    });
  });

  it('bills personal credits when no organization resolves', async () => {
    mocks.resolveOrg.mockResolvedValue(undefined);
    await call({ action: { kind: 'regenerate_voiceover' }, runId: RUN });
    const [[, context]] = mocks.implementation.mock.calls;
    expect(context).not.toHaveProperty('organizationId');
  });

  it('answers pending, and a follow-up with the same runId scopes the same jobs', async () => {
    mocks.addAudio.mockResolvedValueOnce(JSON.stringify({ pending: true }));
    const first = await call({ action: { kind: 'change_music' }, runId: RUN });
    const second = await call({ action: { kind: 'change_music' }, runId: RUN });

    expect(first.body).toEqual({ status: 'pending' });
    expect(second.body).toEqual({ status: 'done' });
    expect(mocks.buildConfig.mock.calls.map(([input]) => input.runId)).toEqual([RUN, RUN]);
    expect(mocks.addAudio.mock.calls[0]).toEqual(mocks.addAudio.mock.calls[1]);
  });

  it('propagates a not-found composition, so a non-owner gets the 404 and nothing runs', async () => {
    mocks.getComposition.mockRejectedValue(new NotFoundError('Composition not found'));
    await expect(call({ action: { kind: 'change_music' }, runId: RUN })).rejects.toBeInstanceOf(NotFoundError);
    expect(mocks.buildConfig).not.toHaveBeenCalled();
    expect(mocks.implementation).not.toHaveBeenCalled();
  });

  it('answers 422 when the production is not ready, before any config or job', async () => {
    const { status, body } = await call({ action: { kind: 'regenerate_shot', shotId: 'gone' }, runId: RUN });
    expect(status).toBe(422);
    expect(body).toEqual({ error: 'That shot is no longer in the production.' });
    expect(mocks.buildConfig).not.toHaveBeenCalled();
  });

  it('answers 422 with the tool error text', async () => {
    mocks.generateShot.mockResolvedValue('Error: video generation is not available');
    const { status, body } = await call({ action: { kind: 'animate_shot', shotId: 'shot-1' }, runId: RUN });
    expect(status).toBe(422);
    expect(body).toEqual({ error: 'video generation is not available' });
  });

  it.each([
    ['an unknown action', { action: { kind: 'delete_everything' }, runId: RUN }],
    ['a malformed run id', { action: { kind: 'change_music' }, runId: 'x' }],
    ['a missing run id', { action: { kind: 'change_music' } }],
  ])('answers 400 for %s', async (_label, body) => {
    const { status } = await call(body);
    expect(status).toBe(400);
    expect(mocks.getComposition).not.toHaveBeenCalled();
  });

  it('answers 404 for a malformed composition id', async () => {
    const { status } = await call({ action: { kind: 'change_music' }, runId: RUN }, { id: 'nope' });
    expect(status).toBe(404);
    expect(mocks.getComposition).not.toHaveBeenCalled();
  });
});
