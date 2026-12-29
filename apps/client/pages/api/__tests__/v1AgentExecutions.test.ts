// @vitest-environment node
/**
 * Route tests for the public agent-execution endpoints.
 *
 * `baseApi` is stubbed (no DB connect, no auth chain) but `nextRouteForContract` is
 * NOT: the contract's own prelude - path-param validation, body validation, and the
 * non-prod response drift check - runs for real, so a handler response that stops
 * matching the published schema shows up here. What is under test is the part this
 * PR owns: how a `startAgentExecution` outcome maps onto HTTP, and how the internal
 * step shape is projected onto the published one.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { AgentExecutionAckSchema, AgentExecutionStatusResponseSchema, ApiKeyScope } from '@bike4mind/common';

const { mockStart, mockLoadTrace, mockLoadWithTrace, mockResolveCallerDefaultModel, mockAbort } = vi.hoisted(() => ({
  mockStart: vi.fn(),
  mockLoadWithTrace: vi.fn(),
  mockAbort: vi.fn(),
  mockResolveCallerDefaultModel: vi.fn(async (model: string) => model),
  mockLoadTrace: vi.fn(),
}));

// Strip the middleware chain but keep next-connect's registrar shape, so
// nextRouteForContract's prelude (validation + drift check) still composes and runs.
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const compose =
      (...handlers: ((req: unknown, res: unknown, next: () => void) => unknown)[]) =>
      async (req: unknown, res: unknown) => {
        for (const handler of handlers) {
          let advanced = false;
          await handler(req, res, () => {
            advanced = true;
          });
          if (!advanced) return;
        }
      };
    const chain: Record<string, unknown> = {};
    chain.use = () => chain;
    chain.get = compose;
    chain.post = compose;
    return chain;
  },
}));

vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('@bike4mind/server-utils/utils/userRateTier', () => ({ resolveUserRateLimitPerMin: () => 60 }));
vi.mock('@server/utils/startAgentExecution', () => ({ startAgentExecution: mockStart }));
vi.mock('@server/utils/loadAgentExecutionTrace', () => ({
  loadAgentExecutionTrace: mockLoadTrace,
  loadAgentExecutionWithTrace: mockLoadWithTrace,
}));
vi.mock('@bike4mind/database', () => ({ adminSettingsRepository: {} }));
// The stop and its cascade are covered by server/utils/abortAgentExecution.test.ts.
vi.mock('@server/utils/abortAgentExecution', () => ({ abortAgentExecution: mockAbort }));
// The quota itself is covered by v1/agent-executions/__tests__/index.quota.test.ts.
vi.mock('@bike4mind/server-utils/utils/untrustedCompletionQuota', () => ({
  admitRequestCompletion: async () => ({ release: async () => {} }),
}));
vi.mock('@bike4mind/utils', () => ({ getSettingsMap: async () => ({}), getSettingsValue: () => 'claude-opus-5' }));
vi.mock('@bike4mind/server-utils/utils/chatCompletionDefaults', () => ({
  resolveDefaultChatModel: async () => ({ model: 'default-model' }),
  isChatModelUsable: () => true,
}));
// Passthrough: the free-tier default fallback has its own tests (server/utils/callerModelList.test.ts).
vi.mock('@server/utils/callerModelList', () => ({
  resolveCallerDefaultModel: (...a: unknown[]) => mockResolveCallerDefaultModel(...a),
}));

const { default: startHandler } = await import('@pages/api/v1/agent-executions/index');
const { default: getHandler } = await import('@pages/api/v1/agent-executions/[id]/index');
const { default: cancelHandler } = await import('@pages/api/v1/agent-executions/[id]/cancel');

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

function post(body: Record<string, unknown>) {
  const { req, res } = createMocks({ method: 'POST', body });
  Object.assign(req, { user: { id: 'u1' }, logger });
  return { req, res };
}

function cancel(id: string, userId = 'u1') {
  const { req, res } = createMocks({ method: 'POST', query: { id }, body: {} });
  Object.assign(req, { user: { id: userId }, logger });
  return { req, res };
}

function get(id: string) {
  const { req, res } = createMocks({ method: 'GET', query: { id } });
  Object.assign(req, { user: { id: 'u1' }, logger });
  return { req, res };
}

/** node-mocks-http surfaces a thrown error only if the caller catches it. */
async function statusOf(run: Promise<unknown>): Promise<number> {
  try {
    await run;
  } catch (err) {
    return (err as { statusCode?: number }).statusCode ?? 500;
  }
  throw new Error('expected the handler to throw');
}

beforeEach(() => {
  vi.clearAllMocks();
  mockStart.mockResolvedValue({ ok: true, executionId: 'exec1', questId: 'quest1' });
});

describe('POST /api/v1/agent-executions', () => {
  it('returns a 202 job resource matching the published ack schema', async () => {
    const { req, res } = post({ session_id: 's1', message: 'go' });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (startHandler as any)(req, res);

    expect(res._getStatusCode()).toBe(202);
    const body = res._getJSONData();
    expect(AgentExecutionAckSchema.safeParse(body).success).toBe(true);
    expect(body.tracking_info).toEqual({
      execution_id: 'exec1',
      quest_id: 'quest1',
      poll_url: '/api/v1/agent-executions/exec1',
    });
  });

  it('dispatches headless, with the message as the query and the session as the back-reference', async () => {
    const { req, res } = post({ session_id: 's1', message: 'go', max_iterations: 7, tools: ['web_search'] });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (startHandler as any)(req, res);

    expect(mockStart).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'u1',
        sessionId: 's1',
        questId: 's1',
        query: 'go',
        connectionId: 'headless',
        maxIterations: 7,
        enabledTools: ['web_search'],
      }),
      logger
    );
    // No routingSource: the field records which UI signal routed a send to the agent
    // pipeline, and its Quest-schema enum has no value for a direct API call.
    expect(mockStart.mock.calls[0][0]).not.toHaveProperty('routingSource');
  });

  it.each([
    ['the desktop app', { 'user-agent': 'b4m-desktop/1.4.2' }, {}, { client: 'desktop' }],
    ['an API key', {}, { apiKeyInfo: { keyId: 'k1', scopes: [ApiKeyScope.AI_CHAT] } }, { client: 'api' }],
    [
      'an impersonated session',
      {},
      { user: { id: 'u1', impersonatedBy: 'admin' } },
      { client: 'web', impersonated: true },
    ],
  ])('passes on where a start from %s came from', async (_name, headers, extra, origin) => {
    const { req, res } = post({ session_id: 's1', message: 'go' });
    Object.assign(req, { headers, ...extra });

    await (startHandler as unknown as (req: unknown, res: unknown) => Promise<unknown>)(req, res);

    expect(mockStart).toHaveBeenCalledWith(expect.objectContaining(origin), logger);
  });

  it('falls back to the deployment default model when none is supplied', async () => {
    const { req, res } = post({ session_id: 's1', message: 'go' });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (startHandler as any)(req, res);

    expect(mockStart).toHaveBeenCalledWith(expect.objectContaining({ model: 'default-model' }), logger);
    expect(res._getJSONData().model).toBe('default-model');
  });

  it('starts on the caller-specific default model when it differs from the deployment default', async () => {
    mockResolveCallerDefaultModel.mockResolvedValueOnce('allowlisted-model');
    const { req, res } = post({ session_id: 's1', message: 'go' });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (startHandler as any)(req, res);

    expect(mockResolveCallerDefaultModel).toHaveBeenCalledWith('default-model', req.user, logger, {
      organizationId: null,
      viaApiKey: false,
    });
    expect(mockStart).toHaveBeenCalledWith(expect.objectContaining({ model: 'allowlisted-model' }), logger);
    expect(res._getJSONData().model).toBe('allowlisted-model');
  });

  it('omits quest_id when the dispatch-time Quest write failed', async () => {
    mockStart.mockResolvedValue({ ok: true, executionId: 'exec1' });
    const { req, res } = post({ session_id: 's1', message: 'go' });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (startHandler as any)(req, res);

    expect(res._getJSONData().tracking_info.quest_id).toBeUndefined();
    expect(AgentExecutionAckSchema.safeParse(res._getJSONData()).success).toBe(true);
  });

  it('forwards the requested billing organization for the service to authorize', async () => {
    const { req, res } = post({ session_id: 's1', message: 'go', organization_id: 'org1' });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (startHandler as any)(req, res);

    expect(mockStart).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org1' }), logger);
  });

  it.each([
    [false, 'an explicit opt-out'],
    [true, 'an explicit opt-in'],
  ] as const)('forwards %s as the caller artifact intent (%s)', async value => {
    const { req, res } = post({ session_id: 's1', message: 'go', enable_artifacts: value });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (startHandler as any)(req, res);

    expect(mockStart).toHaveBeenCalledWith(expect.objectContaining({ enableArtifacts: value }), logger);
  });

  it('leaves the artifact intent absent when the caller omits it, rather than coercing to false', async () => {
    const { req, res } = post({ session_id: 's1', message: 'go' });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (startHandler as any)(req, res);

    // Absence must stay absence: `false` is a hard opt-out that strips artifacts even
    // where the deployment wants them, so the admin setting has to remain the only gate.
    // Asserted on the value because `objectContaining` would accept either shape.
    expect(mockStart.mock.calls[0][0].enableArtifacts).toBeUndefined();
  });

  it.each([
    ['session_not_found', 404],
    ['organization_not_found', 404],
    ['concurrent_limit', 409],
    ['dispatch_failed', 502],
  ] as const)('maps a %s outcome to %i', async (reason, status) => {
    mockStart.mockResolvedValue({ ok: false, reason, message: 'nope' });
    const { req, res } = post({ session_id: 's1', message: 'go' });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(await statusOf((startHandler as any)(req, res))).toBe(status);
  });

  it('maps billing_organization_mismatch to a 403 carrying the billing_organization_mismatch errorCode', async () => {
    mockStart.mockResolvedValue({ ok: false, reason: 'billing_organization_mismatch', message: 'wrong payer' });
    const { req, res } = post({ session_id: 's1', message: 'go', organization_id: 'org2' });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const error = await (startHandler as any)(req, res).catch((err: unknown) => err);

    expect(error).toMatchObject({
      statusCode: 403,
      message: 'wrong payer',
      additionalInfo: { errorCode: 'billing_organization_mismatch' },
    });
  });

  it('maps billing_key_stale to a 400', async () => {
    mockStart.mockResolvedValue({ ok: false, reason: 'billing_key_stale', message: 'key is stale' });
    const { req, res } = post({ session_id: 's1', message: 'go' });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const error = await (startHandler as any)(req, res).catch((err: unknown) => err);

    expect(error).toMatchObject({ statusCode: 400, message: 'key is stale' });
  });

  it('forwards confidence_overrides for the service to authorize', async () => {
    const { req, res } = post({ session_id: 's1', message: 'go', confidence_overrides: [0.9, 0.1] });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (startHandler as any)(req, res);

    expect(mockStart).toHaveBeenCalledWith(expect.objectContaining({ confidenceOverrides: [0.9, 0.1] }), logger);
  });

  it('maps confidence_overrides_forbidden to a 403', async () => {
    mockStart.mockResolvedValue({ ok: false, reason: 'confidence_overrides_forbidden', message: 'admins only' });
    const { req, res } = post({ session_id: 's1', message: 'go', confidence_overrides: [0.1] });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const error = await (startHandler as any)(req, res).catch((err: unknown) => err);

    expect(error).toMatchObject({ statusCode: 403, message: 'admins only' });
  });

  it.each([
    ['a score above 1', [1.5]],
    ['a negative score', [-0.1]],
    ['an empty script', []],
  ])('rejects confidence_overrides with %s before dispatching anything', async (_label, confidence_overrides) => {
    const { req, res } = post({ session_id: 's1', message: 'go', confidence_overrides });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect((startHandler as any)(req, res)).rejects.toThrow();
    expect(mockStart).not.toHaveBeenCalled();
  });

  it("forwards an org-billed key's billing fields so startAgentExecution can bill its org", async () => {
    const keyInfo = {
      keyId: 'key-1',
      scopes: [ApiKeyScope.AI_CHAT],
      billingOwnerType: 'organization',
      organizationId: 'key-org',
    };
    const { req, res } = post({ session_id: 's1', message: 'go' });
    Object.assign(req, { apiKeyInfo: keyInfo });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (startHandler as any)(req, res);

    expect(mockStart.mock.calls[0][0].apiKeyInfo).toBe(keyInfo);
    expect(mockStart.mock.calls[0][0].organizationId).toBeUndefined();
  });

  // Scope denials are derived inside startAgentExecution (covered there); the door's job is to
  // forward the credential, and only from the request's apiKeyInfo.
  it('forwards the authenticating key as apiKeyInfo, never an id from the body', async () => {
    const keyInfo = { keyId: 'key-1', scopes: [ApiKeyScope.AI_CHAT] };
    const keyed = post({
      session_id: 's1',
      message: 'go',
      apiKeyId: 'spoofed',
      apiKeyInfo: { keyId: 'spoofed', scopes: Object.values(ApiKeyScope) },
    });
    Object.assign(keyed.req, { apiKeyInfo: keyInfo });
    const session = post({ session_id: 's1', message: 'go' });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (startHandler as any)(keyed.req, keyed.res);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (startHandler as any)(session.req, session.res);

    expect(mockStart.mock.calls[0][0].apiKeyInfo).toBe(keyInfo);
    expect(mockStart.mock.calls[0][0]).not.toHaveProperty('apiKeyId');
    expect(mockStart.mock.calls[1][0].apiKeyInfo).toBeUndefined();
  });

  it('rejects a body with no message before dispatching anything', async () => {
    const { req, res } = post({ session_id: 's1' });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect((startHandler as any)(req, res)).rejects.toThrow();
    expect(mockStart).not.toHaveBeenCalled();
  });
});

describe('GET /api/v1/agent-executions/{id}', () => {
  const trace = {
    id: 'exec1',
    status: 'completed' as const,
    sessionId: 's1',
    answer: 'done',
    error: null,
    steps: [
      { type: 'thought' as const, content: 'thinking', metadata: { timestamp: 1, iteration: 0 } },
      { type: 'action' as const, content: 'calling', metadata: { timestamp: 2, iteration: 1, toolName: 'web_search' } },
      { type: 'final_answer' as const, content: 'done' },
    ],
    totalIterations: 2,
    stepProgress: null,
    createdAt: new Date('2026-08-24T00:00:00.000Z'),
    updatedAt: new Date('2026-08-24T00:01:00.000Z'),
  };

  it('projects the internal trace onto the published shape', async () => {
    mockLoadTrace.mockResolvedValue(trace);
    const { req, res } = get('exec1');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (getHandler as any)(req, res);

    const body = res._getJSONData();
    expect(AgentExecutionStatusResponseSchema.safeParse(body).success).toBe(true);
    expect(body).toEqual({
      id: 'exec1',
      status: 'completed',
      session_id: 's1',
      answer: 'done',
      error: null,
      steps: [
        { type: 'thought', content: 'thinking', iteration: 0 },
        { type: 'action', content: 'calling', iteration: 1, tool_name: 'web_search' },
        { type: 'final_answer', content: 'done' },
      ],
      total_iterations: 2,
      step_progress: null,
      created_at: '2026-08-24T00:00:00.000Z',
      updated_at: '2026-08-24T00:01:00.000Z',
    });
  });

  it('publishes step_progress for a run with a known total, inside the published schema', async () => {
    mockLoadTrace.mockResolvedValue({ ...trace, status: 'running' as const, stepProgress: { completed: 1, total: 3 } });
    const { req, res } = get('exec1');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (getHandler as any)(req, res);

    const body = res._getJSONData();
    expect(AgentExecutionStatusResponseSchema.safeParse(body).success).toBe(true);
    expect(body.step_progress).toEqual({ completed: 1, total: 3 });
  });

  it('strips think spans from the answer and the final_answer step, leaving thought steps raw', async () => {
    mockLoadTrace.mockResolvedValue({
      ...trace,
      answer: '<think>weighing options</think>The answer is 4.',
      steps: [
        { type: 'thought' as const, content: '<think>raw reasoning</think>', metadata: { timestamp: 1, iteration: 0 } },
        { type: 'final_answer' as const, content: '<think>weighing options</think>The answer is 4.' },
      ],
    });
    const { req, res } = get('exec1');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (getHandler as any)(req, res);

    const body = res._getJSONData();
    expect(AgentExecutionStatusResponseSchema.safeParse(body).success).toBe(true);
    expect(body.answer).toBe('The answer is 4.');
    expect(body.steps).toEqual([
      { type: 'thought', content: '<think>raw reasoning</think>', iteration: 0 },
      { type: 'final_answer', content: 'The answer is 4.' },
    ]);
  });

  it('drops the empty <think></think> pair a run with redacted reasoning leaves at the start', async () => {
    mockLoadTrace.mockResolvedValue({
      ...trace,
      answer: '<think></think>\n\ndone',
      steps: [{ type: 'final_answer' as const, content: '<think></think>\n\ndone' }],
    });
    const { req, res } = get('exec1');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (getHandler as any)(req, res);

    const body = res._getJSONData();
    expect(body.answer).toBe('done');
    expect(body.steps[0].content).toBe('done');
  });

  it('publishes an empty string, not null, when the stored answer is only reasoning', async () => {
    mockLoadTrace.mockResolvedValue({
      ...trace,
      answer: '<think>truncated',
      steps: [{ type: 'final_answer' as const, content: '<think>truncated' }],
    });
    const { req, res } = get('exec1');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (getHandler as any)(req, res);

    const body = res._getJSONData();
    expect(AgentExecutionStatusResponseSchema.safeParse(body).success).toBe(true);
    expect(body.status).toBe('completed');
    expect(body.answer).toBe('');
    expect(body.steps[0].content).toBe('');
  });

  it('publishes the failure reason so a failed run is not an opaque null answer', async () => {
    mockLoadTrace.mockResolvedValue({
      ...trace,
      status: 'failed' as const,
      answer: null,
      error: 'Execution stopped: tool "delegate_to_agent" requires approval',
    });
    const { req, res } = get('exec1');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (getHandler as any)(req, res);

    const body = res._getJSONData();
    expect(AgentExecutionStatusResponseSchema.safeParse(body).success).toBe(true);
    expect(body.status).toBe('failed');
    expect(body.answer).toBeNull();
    expect(body.error).toContain('requires approval');
  });

  it('404s when the run is missing or not visible to the caller', async () => {
    mockLoadTrace.mockResolvedValue(null);
    const { req, res } = get('exec1');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(await statusOf((getHandler as any)(req, res))).toBe(404);
  });
});

describe('POST /api/v1/agent-executions/{id}/cancel', () => {
  const trace = {
    id: 'exec1',
    status: 'paused' as const,
    sessionId: 's1',
    isOwner: true,
    answer: null,
    error: null,
    steps: [],
    totalIterations: 1,
    stepProgress: null,
    createdAt: new Date('2026-08-24T00:00:00.000Z'),
    updatedAt: new Date('2026-08-24T00:01:00.000Z'),
  };

  type Status = 'pending' | 'paused' | 'running' | 'aborted' | 'completed';
  const loaded = (status: Status, overrides: { userId?: string; isOwner?: boolean } = {}) => ({
    execution: { id: 'exec1', userId: overrides.userId ?? 'u1', status },
    trace: { ...trace, status, isOwner: overrides.isOwner ?? true },
  });

  beforeEach(() => {
    mockLoadWithTrace.mockReset().mockResolvedValue(loaded('paused'));
    mockLoadTrace.mockReset();
    mockAbort.mockReset().mockResolvedValue({ alreadyTerminal: false, backgroundChildrenAborted: 0 });
  });

  it('returns 200 and the aborted run when the stop took effect at once', async () => {
    mockLoadTrace.mockResolvedValue({ ...trace, status: 'aborted' as const });
    const { req, res } = cancel('exec1');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (cancelHandler as any)(req, res);

    expect(res._getStatusCode()).toBe(200);
    const body = res._getJSONData();
    expect(AgentExecutionStatusResponseSchema.safeParse(body).success).toBe(true);
    expect(body.status).toBe('aborted');
    expect(mockAbort).toHaveBeenCalledWith(expect.objectContaining({ id: 'exec1' }), logger);
  });

  it('returns 202 while a live executor has yet to reach its next iteration boundary', async () => {
    mockLoadWithTrace.mockResolvedValue(loaded('running'));
    mockLoadTrace.mockResolvedValue({ ...trace, status: 'running' as const });
    const { req, res } = cancel('exec1');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (cancelHandler as any)(req, res);

    expect(res._getStatusCode()).toBe(202);
    const body = res._getJSONData();
    expect(AgentExecutionStatusResponseSchema.safeParse(body).success).toBe(true);
    expect(body.status).toBe('running');
    expect(mockAbort).toHaveBeenCalledTimes(1);
  });

  it('returns 202 for a pending run, which stays pending until the abandoned-run sweep ends it', async () => {
    mockLoadWithTrace.mockResolvedValue(loaded('pending'));
    mockLoadTrace.mockResolvedValue({ ...trace, status: 'pending' as const });
    const { req, res } = cancel('exec1');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (cancelHandler as any)(req, res);

    expect(res._getStatusCode()).toBe(202);
    expect(res._getJSONData().status).toBe('pending');
  });

  it('returns a finished run unchanged with 200, without reloading it', async () => {
    mockLoadWithTrace.mockResolvedValue(loaded('aborted'));
    mockAbort.mockResolvedValue({ alreadyTerminal: true, backgroundChildrenAborted: 0 });
    const first = cancel('exec1');
    const second = cancel('exec1');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (cancelHandler as any)(first.req, first.res);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (cancelHandler as any)(second.req, second.res);

    expect(first.res._getStatusCode()).toBe(200);
    expect(second.res._getStatusCode()).toBe(200);
    expect(second.res._getJSONData()).toEqual(first.res._getJSONData());
    expect(mockLoadWithTrace).toHaveBeenCalledTimes(2);
    expect(mockLoadTrace).not.toHaveBeenCalled();
  });

  it('returns 200 with the finished run when it completes between the read and the abort', async () => {
    mockLoadWithTrace.mockResolvedValue(loaded('running'));
    mockLoadTrace.mockResolvedValue({ ...trace, status: 'completed' as const });
    const { req, res } = cancel('exec1');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (cancelHandler as any)(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData().status).toBe('completed');
    expect(mockAbort).toHaveBeenCalledTimes(1);
    expect(mockLoadWithTrace).toHaveBeenCalledTimes(1);
    expect(mockLoadTrace).toHaveBeenCalledTimes(1);
  });

  it('lets the starter cancel even when the run is no longer visible through its session', async () => {
    mockLoadTrace.mockResolvedValue({ ...trace, status: 'aborted' as const });
    const { req, res } = cancel('exec1');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (cancelHandler as any)(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(mockLoadWithTrace).toHaveBeenCalledWith('exec1', 'u1', { starterBypassesSession: true });
    expect(mockLoadTrace).toHaveBeenCalledWith('exec1', 'u1', { starterBypassesSession: true });
  });

  it('404s, without stopping anything, when the run is missing or not visible to the caller', async () => {
    mockLoadWithTrace.mockResolvedValue(null);
    const { req, res } = cancel('exec1');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(await statusOf((cancelHandler as any)(req, res))).toBe(404);
    expect(mockAbort).not.toHaveBeenCalled();
    expect(mockLoadWithTrace).toHaveBeenCalledWith('exec1', 'u1', { starterBypassesSession: true });
  });

  it('403s, without stopping anything, when the caller can read the run but did not start it', async () => {
    mockLoadWithTrace.mockResolvedValue(loaded('running', { userId: 'session-owner', isOwner: false }));
    const { req, res } = cancel('exec1');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(await statusOf((cancelHandler as any)(req, res))).toBe(403);
    expect(mockAbort).not.toHaveBeenCalled();
    expect(mockLoadWithTrace).toHaveBeenCalledWith('exec1', 'u1', { starterBypassesSession: true });
  });
});
