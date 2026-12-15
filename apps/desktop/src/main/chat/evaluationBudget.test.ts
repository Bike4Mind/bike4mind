import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { AxiosError, AxiosHeaders, type AxiosInstance } from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthService } from '../auth/AuthService';
import type { ChatModelOption } from '@shared/chat';
import { ChatModels } from '@bike4mind/common';
import { DatabaseSync } from 'node:sqlite';
import {
  EVALUATION_LIMITS,
  EvaluationBudget,
  assertEvaluationTool,
  evaluationContext,
  releaseEvaluationWorker,
} from './evaluationBudget';
import { runLiveEvaluation } from './liveEvaluation';
import { EvaluationBudgetExhaustedError } from './evaluationAdmission';
import { bindEvaluationModel, streamCompletion } from './completions';

const model: ChatModelOption = {
  id: 'gpt-6.1-sol',
  name: 'Pinned fixture',
  backend: 'openai',
  pricing: { 200_000: { input: 0.000001, output: 0.000004 } },
};
const request = () => ({ model: model.id, messages: [{ role: 'user' as const, content: 'Fixture' }] });
const roots: string[] = [];
const budgets: EvaluationBudget[] = [];
const runId = randomUUID();
const limits = {
  version: 1,
  maxProviderUsd: 150,
  maxTokens: EVALUATION_LIMITS.totalTokens,
  maxRequests: EVALUATION_LIMITS.requests,
  modelIds: [model.id],
};
const snapshot = (receipts: unknown[] = []) => ({
  version: 1,
  limits,
  revision: 1,
  committedProviderUsd: 0,
  committedTokens: 0,
  committedRequests: receipts.length,
  receipts,
});
const receipt = (requestId: string, revision = 2) => ({
  version: 1,
  requestId,
  attemptId: requestId,
  revision,
  status: 'complete',
  modelId: model.id,
  backend: 'openai',
  pricingRevision: 'fixed-test-rates',
  maxProviderUsd: 0.270336,
  maxTokens: 1000,
  providerUsd: 0.001,
  inputTokens: 100,
  outputTokens: 4,
  maxInputTokens: 900,
  maxOutputTokens: 100,
  cacheWrite5mTokens: 0,
  cacheWrite1hTokens: 0,
  cacheReadTokens: 50,
  reasoningTokens: 1,
  provenance: 'provider-reported-usage/catalog-rates',
  rates: [{ tier: 200_000, input: 0.000001, output: 0.000004, cacheRead: 0.000001 }],
});
const remote = () => ({
  post: vi.fn().mockResolvedValue({ data: { runId, evaluation: snapshot(), createdAt: new Date().toISOString() } }),
  get: vi.fn().mockResolvedValue({ data: snapshot() }),
});
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'evaluation-gate-'));
  roots.push(root);
  const path = join(root, 'budget.sqlite');
  const budget = new EvaluationBudget(path);
  budgets.push(budget);
  return { root, path, budget };
}
afterEach(async () => {
  for (const budget of budgets.splice(0)) budget.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe('durable evaluation admission', () => {
  it('reserves before transport, clamps output and rejects concurrent requests', async () => {
    const { budget } = await setup();
    const body = { ...request(), maxTokens: 9000 };
    const release = budget.reserve('first', body, model);
    expect(body.maxTokens).toBe(EVALUATION_LIMITS.outputTokens);
    expect(budget.report()).toMatchObject([{ status: 'unknown', reservedUsd: 0.270336 }]);
    expect(() => budget.reserve('second', request(), model)).toThrow('concurrency');
    release();
  });

  it('retains unknown holds across separate ledger connections and restart', async () => {
    const { budget, path } = await setup();
    budget.reserve('first', request(), model)();
    const restarted = new EvaluationBudget(path);
    budgets.push(restarted);
    expect(() => restarted.reserve('retry', request(), model)).toThrow('unresolved');
    expect(restarted.report()).toEqual(budget.report());
  });

  it('keeps an active ledger writable through teardown without admitting more requests', async () => {
    const { budget, path } = await setup();
    const release = budget.reserve('first', request(), model);
    budget.close();
    expect(() => budget.reserve('second', request(), model)).toThrow('closing');
    budget.record('first', [], true);
    release();
    const reopened = new EvaluationBudget(path);
    budgets.push(reopened);
    expect(reopened.report()).toMatchObject([{ status: 'failed-unknown-charge' }]);
  });

  it('folds request usage by replacement and keeps provider pricing distinct from settlement', async () => {
    const { budget } = await setup();
    budget.reserve('first', request(), model)();
    budget.record(
      'first',
      [
        { type: 'meta', requestId: 'first' },
        { type: 'content', usage: { inputTokens: 100, outputTokens: 1 } },
        { type: 'content', usage: { outputTokens: 4 } },
        { type: 'settled', requestId: 'first', usdCost: 0.01, creditsCharged: 2 },
      ],
      false
    );
    expect(budget.report()).toMatchObject([
      {
        status: 'usage-reported-charge-unverified',
        providerPricedUsd: null,
        platformUsd: 0.01,
        usage: JSON.stringify({ inputTokens: 100, outputTokens: 4 }),
      },
    ]);
    expect(() => budget.reserve('second', request(), model)).toThrow('unresolved');
  });

  it('keeps failed or mismatched charges unknown without storing error text', async () => {
    const { budget } = await setup();
    budget.reserve('first', request(), model)();
    budget.record('first', [{ type: 'settled', requestId: 'wrong', usdCost: 9, creditsCharged: 3 }], true);
    expect(budget.report()).toMatchObject([
      { status: 'failed-unknown-charge', platformUsd: null, platformCredits: null },
    ]);
  });

  it('accepts a flat price keyed 0 and refuses a negative key', async () => {
    const { budget } = await setup();
    const flat = { ...model, pricing: { 0: { input: 0.000001, output: 0.000004 } } };
    expect(() => budget.reserve('flat', request(), flat)()).not.toThrow();
    expect(() => budget.reserve('neg', request(), { ...model, pricing: { '-1': flat.pricing[0] } })).toThrow('pricing');
  });

  it('refuses unknown pricing, expensive reservations, excessive input and other models', async () => {
    const { budget } = await setup();
    expect(() => budget.reserve('a', { ...request(), maxTokens: NaN }, model)).toThrow('output bound');
    expect(() => budget.reserve('a', request(), { ...model, pricing: undefined })).toThrow('pricing');
    expect(() => budget.reserve('a', request(), { ...model, pricing: { 1: { input: NaN, output: 1 } } })).toThrow(
      'pricing'
    );
    expect(() => budget.reserve('a', request(), { ...model, pricing: { 1: { input: 1, output: 1 } } })).toThrow(
      'exhausted'
    );
    expect(() =>
      budget.reserve('a', { ...request(), messages: [{ role: 'user', content: 'x'.repeat(200_000) }] }, model)
    ).toThrow('input');
    expect(() => budget.reserve('a', { ...request(), model: 'opus' }, model)).toThrow('pinned');
    expect(budget.report()).toEqual([]);
  });

  it('gates the real completion transport before POST and retains a disconnected attempt', async () => {
    const { budget } = await setup();
    const stream = new PassThrough();
    const post = vi.fn().mockResolvedValue({ data: stream, status: 200 });
    const server = remote();
    const axios = { ...server, post } as unknown as AxiosInstance;
    await budget.connect(server as unknown as AxiosInstance, [model.id]);
    bindEvaluationModel(axios, model);
    await evaluationContext.run(budget, async () => {
      const done = streamCompletion(axios, '/api/ai/v1/completions', request(), () => {});
      await vi.waitUntil(() => post.mock.calls.length === 1);
      expect(post.mock.calls[0][1].max_tokens).toBe(EVALUATION_LIMITS.outputTokens);
      expect(post.mock.calls[0][1].evaluation).toMatchObject({ version: 1 });
      expect(post.mock.calls[0][1].run).toEqual({ runId, role: 'root', purpose: 'turn' });
      expect(budget.report()).toMatchObject([{ status: 'unknown' }]);
      stream.end();
      await done;
      await expect(streamCompletion(axios, '/api/ai/v1/completions', request(), () => {})).rejects.toThrow(
        'unresolved'
      );
      expect(post).toHaveBeenCalledTimes(1);
    });
  });

  it('denies workers and paid tools only inside the evaluator context', async () => {
    const { budget } = await setup();
    expect(() => assertEvaluationTool('session_spawn')).not.toThrow();
    evaluationContext.run(budget, () => {
      expect(() => assertEvaluationTool('session_spawn')).toThrow('worker limit');
      expect(() => assertEvaluationTool('generate_image')).toThrow('not permitted');
      expect(() => assertEvaluationTool('file_read')).not.toThrow();
    });
  });

  it('allows write tools only when the run enables them and never allows bash', async () => {
    const { budget } = await setup();
    evaluationContext.run(budget, () => {
      expect(() => assertEvaluationTool('file_write')).toThrow('not permitted');
      budget.allowWrites = true;
      for (const name of ['file_write', 'file_edit', 'task_assess'])
        expect(() => assertEvaluationTool(name)).not.toThrow();
      expect(() => assertEvaluationTool('bash')).toThrow('not permitted');
    });
  });

  it('caps workers per run and clamps the run limits to the fixed ceilings', async () => {
    const { budget } = await setup();
    budget.limitRun(10, 2);
    budget.allowWorker = true;
    evaluationContext.run(budget, () => {
      assertEvaluationTool('session_spawn');
      assertEvaluationTool('session_spawn');
      expect(() => assertEvaluationTool('session_spawn')).toThrow('worker limit');
      // A spawn that started no worker gives its slot back for a corrected retry.
      releaseEvaluationWorker();
      assertEvaluationTool('session_spawn');
      expect(() => assertEvaluationTool('session_spawn')).toThrow('worker limit');
    });
    budget.limitRun(EVALUATION_LIMITS.usd * 2, 99);
    expect(budget.capUsd).toBe(EVALUATION_LIMITS.usd);
    expect(budget.maxWorkers).toBe(4);
    expect(() => budget.limitRun(0, 1)).toThrow('invalid');
  });

  it('scopes caps and attempts to the current run and starts a fresh server run after a settled one', async () => {
    const { budget } = await setup();
    const server = remote();
    // No attempts yet: the identity is reused, so no second run is minted.
    await budget.startNewRun(server as unknown as AxiosInstance);
    expect(server.get).not.toHaveBeenCalled();
    await budget.connect(server as unknown as AxiosInstance, [model.id]);
    const id = randomUUID();
    budget.reserve(id, request(), model)();
    budget.measure(id, { ...request(), sessionId: 'old-session' });
    await expect(budget.startNewRun(server as unknown as AxiosInstance)).rejects.toThrow('not settled');
    budget.record(id, [{ type: 'settled', requestId: id, usdCost: 4, creditsCharged: 7 }], false);
    server.get.mockResolvedValue({ data: snapshot([receipt(id)]) });
    await budget.reconcile();
    expect(budget.committedUsd()).toBeGreaterThan(0);
    await budget.startNewRun(server as unknown as AxiosInstance);
    const nextRunId = randomUUID();
    const next = {
      post: vi
        .fn()
        .mockResolvedValue({ data: { runId: nextRunId, evaluation: snapshot(), createdAt: new Date().toISOString() } }),
      get: vi.fn().mockResolvedValue({ data: snapshot() }),
    };
    await budget.connect(next as unknown as AxiosInstance, [model.id]);
    const rootOf = (mock: typeof next.post) => (mock.mock.calls[0][1] as { rootSessionId: string }).rootSessionId;
    expect(server.post).toHaveBeenCalledTimes(1);
    expect(rootOf(next.post)).not.toBe(rootOf(server.post));
    expect(budget.committedUsd()).toBe(0);
    expect(budget.sessionAttempts()).toEqual([]);
    expect(budget.totals().attemptCount).toBe(0);
    expect(budget.report()).toEqual([]);
  });

  it('settles a finished run left with an open charge before starting the next, under a smaller cap', async () => {
    const { budget, path } = await setup();
    const server = remote();
    await budget.connect(server as unknown as AxiosInstance, [model.id]);
    const id = randomUUID();
    budget.reserve(id, request(), model)();
    budget.measure(id, { ...request(), sessionId: 'old-session' });
    // A later process: the old checkpoint is moved aside, the new run asks for a smaller cap.
    const later = new EvaluationBudget(path);
    budgets.push(later);
    later.limitRun(1, 1);
    const settled = { get: vi.fn().mockResolvedValue({ data: snapshot([receipt(id)]) }) };
    await later.startNewRun(settled as unknown as AxiosInstance);
    expect(settled.get.mock.calls[0][0]).toContain(runId);
    expect(later.committedUsd()).toBe(0);
    const open = new EvaluationBudget(join(dirname(path), 'open.sqlite'));
    budgets.push(open);
    await open.connect(server as unknown as AxiosInstance, [model.id]);
    open.reserve(randomUUID(), request(), model)();
    server.get.mockResolvedValue({ data: snapshot() });
    await expect(open.startNewRun(server as unknown as AxiosInstance)).rejects.toThrow('not settled');
  });

  it('tags a ledger written before runs were tagged with its own run', async () => {
    const { root } = await setup();
    const path = join(root, 'legacy.sqlite');
    const legacy = new DatabaseSync(path);
    legacy.exec(`
      CREATE TABLE attempts (id TEXT PRIMARY KEY, model TEXT NOT NULL, reservation REAL NOT NULL CHECK(reservation>0),
        status TEXT NOT NULL, usage TEXT, provider_usd REAL, platform_usd REAL, platform_credits REAL);
      CREATE TABLE identity (id INTEGER PRIMARY KEY CHECK(id=1), root_id TEXT NOT NULL, run_id TEXT);
    `);
    legacy.prepare('INSERT INTO identity VALUES (1, ?, ?)').run(randomUUID(), runId);
    legacy
      .prepare("INSERT INTO attempts(id,model,reservation,status,provider_usd) VALUES (?,?,1,'complete',2)")
      .run(randomUUID(), model.id);
    legacy.close();
    const reopened = new EvaluationBudget(path);
    budgets.push(reopened);
    expect(reopened.committedUsd()).toBe(2);
    expect(reopened.sessionAttempts()).toHaveLength(1);
  });

  it('refuses a reservation past the run spend cap', async () => {
    const { budget } = await setup();
    await budget.connect(remote() as unknown as AxiosInstance, [model.id]);
    budget.limitRun(0.000001, 1);
    expect(() => budget.reserve(randomUUID(), request(), model)).toThrow('exhausted');
    expect(budget.budgetRefusals).toBe(1);
  });

  it('counts a refused reservation as a budget refusal, and holds each cell to its request allowance', async () => {
    const { budget } = await setup();
    const server = remote();
    await budget.connect(server as unknown as AxiosInstance, [model.id]);
    budget.startCell(1);
    const id = randomUUID();
    budget.reserve(id, request(), model)();
    budget.record(id, [{ type: 'settled', requestId: id, usdCost: 4, creditsCharged: 7 }], false);
    // An unresolved charge is not a budget stop.
    expect(() => budget.reserve(randomUUID(), request(), model)).toThrow('unresolved');
    expect(budget.budgetRefusals).toBe(0);
    server.get.mockResolvedValue({ data: snapshot([receipt(id)]) });
    await budget.reconcile();
    expect(() => budget.reserve(randomUUID(), request(), model)).toThrow('cell request allowance');
    expect(budget.budgetRefusals).toBe(1);
    budget.startCell(1);
    budget.reserve(randomUUID(), request(), model)();
  });

  it('mints the server run with the narrowed spend cap', async () => {
    const { budget } = await setup();
    budget.limitRun(10, 1);
    const narrowed = { ...snapshot(), limits: { ...limits, maxProviderUsd: 10 } };
    const server = {
      post: vi.fn().mockResolvedValue({ data: { runId, evaluation: narrowed, createdAt: new Date().toISOString() } }),
      get: vi.fn().mockResolvedValue({ data: narrowed }),
    };
    await budget.connect(server as unknown as AxiosInstance, [model.id]);
    expect(server.post).toHaveBeenCalledWith(
      '/api/v1/completion-runs',
      expect.objectContaining({ evaluation: expect.objectContaining({ maxProviderUsd: 10 }) }),
      expect.anything()
    );
    server.get.mockResolvedValue({ data: snapshot() });
    await expect(budget.reconcile()).rejects.toThrow('exceeds local authorization');
  });

  it('keeps the session id for the runner but out of the shared report', async () => {
    const { budget } = await setup();
    await budget.connect(remote() as unknown as AxiosInstance, [model.id]);
    const id = randomUUID();
    budget.reserve(id, request(), model)();
    budget.measure(id, { ...request(), sessionId: 'session-fixture', reasoningEffort: 'high' });
    expect(budget.sessionAttempts()).toEqual([
      expect.objectContaining({ sessionId: 'session-fixture', reasoningEffort: 'high', model: model.id, usage: null }),
    ]);
    expect(JSON.stringify(budget.report())).not.toContain('session-fixture');
    expect(budget.committedUsd()).toBeGreaterThan(0);
  });

  describe('session attempt usage from the receipt', () => {
    async function settled(receiptOverride: Record<string, unknown>) {
      const { budget } = await setup();
      const server = remote();
      await budget.connect(server as unknown as AxiosInstance, [model.id]);
      const id = randomUUID();
      budget.reserve(id, request(), model)();
      budget.record(
        id,
        [
          { type: 'content', usage: { inputTokens: 999, outputTokens: 999 } },
          { type: 'settled', requestId: id, usdCost: 4, creditsCharged: 7 },
        ],
        false
      );
      server.get.mockResolvedValue({ data: snapshot([{ ...receipt(id), ...receiptOverride }]) });
      await budget.reconcile();
      return budget.sessionAttempts()[0];
    }

    it('prefers the receipt over the stream and subtracts cached input from inputTokens', async () => {
      const row = await settled({
        inputTokens: 100,
        cacheReadTokens: 50,
        cacheWrite5mTokens: 6,
        cacheWrite1hTokens: 4,
      });
      expect(row.usage).toEqual({
        inputTokens: 40,
        outputTokens: 4,
        cacheReadInputTokens: 50,
        cacheCreationInputTokens: 10,
        reasoningTokens: 1,
      });
    });

    it('keeps the stream usage when the receipt is not a complete provider-reported one', async () => {
      const row = await settled({ status: 'unknown', providerUsd: undefined });
      expect(row.usage).toEqual({ inputTokens: 999, outputTokens: 999 });
    });
  });

  it('stops the transport with the first budget refusal and keeps it', async () => {
    const { budget } = await setup();
    const exhausted = new EvaluationBudgetExhaustedError();
    expect(() => budget.assertTransportOpen()).not.toThrow();
    budget.refuseBudget(exhausted);
    expect(budget.budgetRefusals).toBe(1);
    expect(() => budget.assertTransportOpen()).toThrow(exhausted);
    budget.refuseBudget(new EvaluationBudgetExhaustedError('second'));
    expect(budget.budgetExhaustion).toBe(exhausted);
  });

  it('does nothing without opt-in and records missing signed-in authorization without paid dispatch', async () => {
    const { root } = await setup();
    const getSessionBoundApiClient = vi.fn(() => null);
    const auth = { getSessionBoundApiClient } as unknown as AuthService;
    await runLiveEvaluation(auth, root, false);
    await expect(readFile(join(root, 'report.json'))).rejects.toThrow();
    expect(getSessionBoundApiClient).not.toHaveBeenCalled();
    await runLiveEvaluation(auth, root, true);
    const report = JSON.parse(await readFile(join(root, 'report.json'), 'utf8'));
    expect(report.status).toBe('stopped-recovery-or-authorization-required');
    expect(report.attempts).toEqual([]);
    expect(getSessionBoundApiClient).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(report)).not.toContain(root);
  });

  it('releases only authoritative receipts and recovers the same server run after restart', async () => {
    const { budget, path } = await setup();
    const server = remote();
    await budget.connect(server as unknown as AxiosInstance, [model.id]);
    const id = randomUUID();
    budget.reserve(id, request(), model)();
    budget.record(id, [{ type: 'settled', requestId: id, usdCost: 4, creditsCharged: 7 }], false);
    expect(() => budget.reserve(randomUUID(), request(), model)).toThrow('unresolved');
    server.get.mockResolvedValue({ data: snapshot([receipt(id)]) });
    await budget.reconcile();
    await budget.reconcile();
    expect(budget.totals()).toMatchObject({
      attemptCount: 1,
      unresolvedAttempts: 0,
      providerPricedUsd: 0.001,
      platformUsd: 4,
    });
    const exported = JSON.stringify(budget.report());
    expect(exported).not.toContain(id);
    expect(exported).toContain('provider-reported-usage/catalog-rates');
    expect(exported).toContain('cacheReadTokens');
    const reopened = new EvaluationBudget(path);
    budgets.push(reopened);
    await reopened.connect(server as unknown as AxiosInstance, [model.id]);
    expect(server.post).toHaveBeenCalledTimes(1);
    expect(reopened.wire(randomUUID()).run.runId).toBe(runId);
    reopened.reserve(randomUUID(), request(), model)();
  });

  it('retains unknown receipts, rejects conflicting revisions and sanitizes measured blocks', async () => {
    const { budget } = await setup();
    const server = remote();
    await budget.connect(server as unknown as AxiosInstance, [model.id]);
    const id = randomUUID();
    budget.reserve(id, request(), model)();
    budget.measure(id, { ...request(), messages: [{ role: 'system', content: '/private/fixture-secret' }] });
    server.get.mockResolvedValue({ data: snapshot([{ ...receipt(id), status: 'unknown', providerUsd: undefined }]) });
    await budget.reconcile();
    expect(() => budget.reserve(randomUUID(), request(), model)).toThrow('unresolved');
    expect(JSON.stringify(budget.report())).not.toContain('fixture-secret');
    expect(JSON.stringify(budget.report())).not.toContain('sha256');
    server.get.mockResolvedValue({ data: snapshot([receipt(id)]) });
    await expect(budget.reconcile()).rejects.toThrow('revision conflict');
  });

  it('releases only a zero-bound not-dispatched rejection and admits the next attempt', async () => {
    const { budget } = await setup();
    const server = remote();
    await budget.connect(server as unknown as AxiosInstance, [model.id]);
    const id = randomUUID();
    budget.reserve(id, request(), model)();
    const rejected = {
      ...receipt(id),
      status: 'rejected-before-dispatch',
      backend: 'not-dispatched',
      pricingRevision: 'not-dispatched',
      maxProviderUsd: 0,
      maxTokens: 0,
      maxInputTokens: 0,
      maxOutputTokens: 0,
      providerUsd: undefined,
      rates: [],
    };
    server.get.mockResolvedValue({ data: snapshot([{ ...rejected, maxTokens: 1 }]) });
    await expect(budget.reconcile()).rejects.toThrow('Invalid evaluation rejection');
    expect(() => budget.reserve(randomUUID(), request(), model)).toThrow('unresolved');
    server.get.mockResolvedValue({ data: snapshot([rejected]) });
    await budget.reconcile();
    expect(budget.totals()).toMatchObject({ unresolvedAttempts: 0, providerPricedUsd: 0 });
    budget.reserve(randomUUID(), request(), model)();
  });

  it('allows retry after administrative refusal and idempotently recovers ambiguous run creation', async () => {
    const { budget } = await setup();
    const server = remote();
    server.post.mockRejectedValueOnce({ isAxiosError: true, response: { status: 403 } });
    await expect(budget.connect(server as unknown as AxiosInstance, [model.id])).rejects.toBeDefined();
    await budget.connect(server as unknown as AxiosInstance, [model.id]);
    expect(server.post).toHaveBeenCalledTimes(2);
    const other = await setup();
    server.post.mockRejectedValueOnce(new Error('connection lost'));
    await expect(other.budget.connect(server as unknown as AxiosInstance, [model.id])).rejects.toThrow(
      'connection lost'
    );
    await other.budget.connect(server as unknown as AxiosInstance, [model.id]);
    expect(server.post).toHaveBeenCalledTimes(4);
    expect(server.post.mock.calls[2][1]).toEqual(server.post.mock.calls[3][1]);
  });

  it('imports a known ownership-checked run without minting and refuses replacing it', async () => {
    const { budget } = await setup();
    const server = remote();
    await budget.connect(server as unknown as AxiosInstance, [model.id], runId);
    expect(server.post).not.toHaveBeenCalled();
    expect(budget.wire(randomUUID()).run.runId).toBe(runId);
    await expect(budget.connect(server as unknown as AxiosInstance, [model.id], randomUUID())).rejects.toThrow(
      'Cannot replace'
    );
  });

  it('fences late auxiliary requests before receipt lookup or dispatch during teardown', async () => {
    const { budget } = await setup();
    const server = remote();
    budget.pauseDispatch();
    await evaluationContext.run(budget, async () => {
      await expect(
        streamCompletion(server as unknown as AxiosInstance, '/api/ai/v1/completions', request(), () => {})
      ).rejects.toThrow('transport is stopped');
    });
    expect(server.get).not.toHaveBeenCalled();
    expect(server.post).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'runs actual ChatService including worker=%s through authoritative receipts',
    async workers => {
      const { root } = await setup();
      const receipts: ReturnType<typeof receipt>[] = [];
      let completions = 0;
      const opus = { ...model, id: ChatModels.CLAUDE_5_5_OPUS, name: 'Opus fixture', backend: 'anthropic' };
      const activeLimits = { ...limits, modelIds: workers ? [model.id] : [model.id, opus.id] };
      const activeSnapshot = () => ({ ...snapshot(receipts), limits: activeLimits });
      const readSessions = new Set<string>();
      const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
      const axios = {
        get: vi.fn(async () => ({ data: activeSnapshot() })),
        post: vi.fn(
          async (
            url: string,
            body: {
              model: string;
              evaluation: { requestId: string };
              messages: unknown[];
              sessionId: string;
              run: { runId: string };
            }
          ) => {
            if (url === '/api/v1/completion-runs')
              return { data: { runId, createdAt: new Date().toISOString(), evaluation: activeSnapshot() } };
            completions++;
            expect(body.run.runId).toBe(runId);
            const id = body.evaluation.requestId;
            receipts.push({
              ...receipt(id),
              modelId: body.model,
              backend: body.model === opus.id ? 'anthropic' : 'openai',
            });
            const stream = new PassThrough();
            setTimeout(() => {
              if (!readSessions.has(body.sessionId)) {
                readSessions.add(body.sessionId);
                const text = JSON.stringify(body.messages);
                const directory = text.match(/Working directory[^\n]*?([^\s"\\]+\/project)/i)?.[1];
                if (!directory) {
                  stream.end(frame({ type: 'error', message: 'fixture path missing' }));
                  return;
                }
                stream.write(
                  frame({
                    type: 'tool_use',
                    tools: [
                      {
                        id: 'read-ledger',
                        name: 'file_read',
                        arguments: JSON.stringify({ path: join(directory, 'ledger.json') }),
                      },
                    ],
                  })
                );
              } else stream.write(frame({ type: 'content', text: '21' }));
              stream.end('data: [DONE]\n\n');
            }, 10);
            return { data: stream, status: 200 };
          }
        ),
      };
      const api = {
        getAxiosInstance: () => axios,
        get: async (url: string) =>
          url === '/api/models'
            ? {
                models: [model, opus].map(option => ({
                  ...option,
                  type: 'text',
                  contextWindow: 131072,
                  max_tokens: 2048,
                  supportsTools: true,
                })),
              }
            : {},
      };
      const auth = {
        getSessionBoundApiClient: () => api,
        getState: () => ({ environment: { url: 'https://fixture.invalid' } }),
      } as unknown as AuthService;
      const config = join(root, 'config.json');
      await writeFile(
        config,
        JSON.stringify({
          version: 1,
          arms: ['reference'],
          warm: false,
          longLoop: false,
          toolChange: false,
          workers,
          ...(!workers ? { finalModelId: opus.id } : {}),
        })
      );
      await runLiveEvaluation(auth, root, true, config, { workerQuietMs: 50 });
      const report = JSON.parse(await readFile(join(root, 'report.json'), 'utf8'));
      expect(report.status).toBe('complete');
      expect(report.accepted, JSON.stringify({ outcomes: report.outcomes, attempts: report.attempts })).toBe(
        workers ? 2 : 1
      );
      expect(report.attempts.length).toBeGreaterThanOrEqual(workers ? 5 : 2);
      expect(report.providerPricedUsd).toBeCloseTo(completions * 0.001);
      expect(report.costPerAcceptedResultUsd).toBeCloseTo((completions * 0.001) / report.accepted);
      expect(JSON.stringify(report)).not.toContain(root);
      expect(JSON.stringify(report)).not.toContain('ledger.json');
      if (!workers) {
        const beforeFinal = completions;
        await runLiveEvaluation(auth, root, true, config);
        expect(completions).toBe(beforeFinal);
        expect(receipts.every(item => item.modelId === model.id)).toBe(true);
        await runLiveEvaluation(auth, root, true, config, { finalPhase: true });
        const finalReport = JSON.parse(await readFile(join(root, 'report-final.json'), 'utf8'));
        expect(finalReport.status).toBe('complete');
        expect(finalReport.accepted, JSON.stringify(finalReport)).toBe(1);
        expect(receipts.at(-1)?.modelId).toBe(opus.id);
        expect(axios.post.mock.calls.filter(call => call[0] === '/api/v1/completion-runs')).toHaveLength(1);
        const checkpointPath = join(root, 'checkpoint.json');
        const checkpoint = JSON.parse(await readFile(checkpointPath, 'utf8'));
        checkpoint.outcomes = checkpoint.outcomes.map((outcome: Record<string, unknown>) => ({
          ...outcome,
          accepted: false,
        }));
        await writeFile(checkpointPath, JSON.stringify(checkpoint));
        const beforeRejectedFinal = completions;
        await runLiveEvaluation(auth, root, true, config, { finalPhase: true });
        expect(completions).toBe(beforeRejectedFinal);
        expect(JSON.parse(await readFile(join(root, 'report-final.json'), 'utf8')).status).toBe(
          'stopped-recovery-or-authorization-required'
        );
      }
    }
  );

  it('stops the controlled-cost run on the first completion a model allowlist refuses', async () => {
    const { root } = await setup();
    let completions = 0;
    const axios = {
      get: vi.fn(async () => ({ data: snapshot() })),
      post: vi.fn(async (url: string) => {
        if (url === '/api/v1/completion-runs')
          return { data: { runId, createdAt: new Date().toISOString(), evaluation: snapshot() } };
        completions++;
        throw new AxiosError('Request failed with status code 400', 'ERR_BAD_REQUEST', undefined, undefined, {
          status: 400,
          statusText: '',
          headers: {},
          config: { headers: new AxiosHeaders() },
          data: new PassThrough().end(
            JSON.stringify({ error: 'Evaluation model is not enabled in the evaluationModelIds admin setting.' })
          ),
        });
      }),
    };
    const api = {
      getAxiosInstance: () => axios,
      get: async (url: string) =>
        url === '/api/models'
          ? { models: [{ ...model, type: 'text', contextWindow: 131072, max_tokens: 2048, supportsTools: true }] }
          : {},
    };
    const auth = {
      getSessionBoundApiClient: () => api,
      getState: () => ({ environment: { url: 'https://fixture.invalid' } }),
    } as unknown as AuthService;
    const config = join(root, 'config.json');
    // Two paid stages, so a run that ignores the refusal would send a second completion.
    await writeFile(
      config,
      JSON.stringify({ version: 1, arms: ['reference'], warm: true, longLoop: false, toolChange: false })
    );
    const outcome = await runLiveEvaluation(auth, root, true, config, { workerQuietMs: 50 });
    expect(completions).toBe(1);
    expect(outcome).toEqual({
      status: 'server-administrative-authorization-required',
      reason: expect.stringContaining('Controlled Evaluation: Allowed Model IDs'),
    });
    const report = JSON.parse(await readFile(join(root, 'report.json'), 'utf8'));
    expect(report.outcomes).toEqual([
      { arm: 'reference', stage: 'fresh', accepted: null, status: 'admission-refused' },
    ]);
    expect(report.byArm[0].rejected).toBe(0);
  });
});
