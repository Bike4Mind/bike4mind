import { describe, expect, it } from 'vitest';
import { functionCallJob, functionCallStatus } from '../../jobs/functionCall';
import { parseJob } from '../../jobs/registry';
import { connectClient, json, makeCtx, mockTransport, resultText } from '../../testUtils';
import type { OperationName } from '../../transport/operations';
import type { TransportResponse } from '../../transport/types';

const FN = '64b7f0c2a1b2c3d4e5f60718';
const CALL = '74b7f0c2a1b2c3d4e5f60719';
const routed = (routes: Partial<Record<OperationName, () => TransportResponse>>) =>
  mockTransport(async op => routes[op]?.() ?? json(500, {}));
const call = async (transport: ReturnType<typeof mockTransport>, name: string, args: Record<string, unknown>) =>
  (await connectClient(makeCtx({ transport }))).callTool({ name, arguments: args });
const upstream = {
  id: FN,
  slug: 'span',
  description: 'x',
  group: 'shared',
  review_status: 'allowed',
  trust_label: 'reviewed',
  updated_at: '2026-01-01T00:00:00.000Z',
};
const mapped = {
  id: FN,
  slug: 'span',
  untrusted_description: 'x',
  group: 'shared',
  review_status: 'allowed',
  trust_label: 'reviewed',
  updated_at: '2026-01-01T00:00:00.000Z',
};
const TOOLS = ['call_function', 'get_function', 'list_functions'];

describe('functions toolset', () => {
  it('lists its tools only with functions:invoke', async () => {
    const names = async (scopes: string[]) =>
      (await (await connectClient(makeCtx({ scopes }))).listTools()).tools.map(t => t.name);
    expect(await names(['functions:invoke'])).toEqual(expect.arrayContaining(TOOLS));
    const without = await names(['functions:author', 'notebooks:read']);
    expect(without.filter(n => TOOLS.includes(n))).toEqual([]);
  });

  it('list_functions passes the page and marks descriptions untrusted', async () => {
    const transport = routed({ listFunctions: () => json(200, { data: [upstream], next_cursor: 'c2' }) });
    const res = await call(transport, 'list_functions', { limit: 5, cursor: 'c1' });
    expect(transport.call).toHaveBeenCalledWith('listFunctions', { query: { limit: 5, cursor: 'c1' } });
    expect(res.structuredContent).toEqual({ status: 'done', result: { functions: [mapped], next_cursor: 'c2' } });
  });

  it('get_function reads by id and returns the schemas', async () => {
    const mcpTools = [{ server: 'github', tools: ['search'] }];
    const transport = routed({
      getFunction: () =>
        json(200, { data: { ...upstream, input_schema: { a: 1 }, output_schema: { b: 2 }, mcp_tools: mcpTools } }),
    });
    const res = await call(transport, 'get_function', { function_id: FN });
    expect(transport.call).toHaveBeenCalledWith('getFunction', { params: { id: FN } });
    expect(res.structuredContent).toEqual({
      status: 'done',
      result: { ...mapped, input_schema: { a: 1 }, output_schema: { b: 2 }, mcp_tools: mcpTools },
    });
  });

  it('call_function always invokes async and settles inline when the call finishes', async () => {
    const transport = routed({
      invokeFunction: () => json(202, { call_id: CALL, status: 'queued' }),
      getFunctionCall: () => json(200, { call_id: CALL, status: 'finished', outcome: 'ok', output: { n: 2 } }),
    });
    const res = await call(transport, 'call_function', { function_id: FN, input: { a: 1 } });
    expect(transport.call).toHaveBeenCalledWith('invokeFunction', {
      params: { id: FN },
      body: { input: { a: 1 }, mode: 'async' },
    });
    expect(res.structuredContent).toMatchObject({
      status: 'done',
      result: { call_id: CALL, untrusted_output: { n: 2 } },
    });
  });

  it('call_function returns a function_call job when the wait runs out', async () => {
    const transport = routed({
      invokeFunction: () => json(202, { call_id: CALL, status: 'queued' }),
      getFunctionCall: () => json(200, { call_id: CALL, status: 'running' }),
    });
    const res = await call(transport, 'call_function', { function_id: FN, input: {}, wait_seconds: 0 });
    expect(res.structuredContent).toMatchObject({ status: 'pending', job: `function_call:${CALL}` });
    expect(parseJob(`function_call:${CALL}`)).toEqual({ kind: functionCallJob, id: CALL });
  });

  it('call_function names input problems and the review refusal', async () => {
    const bad = routed({ invokeFunction: () => json(422, { error: 'bad', problems: [{ path: 'a', message: 'x' }] }) });
    expect(resultText(await call(bad, 'call_function', { function_id: FN, input: {} }))).toMatch(/"path":"a"/);
    const review = routed({
      invokeFunction: () => json(403, { error: 'Allow it first', errorCode: 'function_review_required' }),
    });
    expect(resultText(await call(review, 'call_function', { function_id: FN, input: {} }))).toMatch(/Allow it first/);
  });
});

describe('function_call job', () => {
  const signal = new AbortController().signal;
  const ctxAnswering = (status: number, body?: unknown) => {
    const transport = mockTransport(async () => json(status, body));
    return { transport, ctx: makeCtx({ transport }) };
  };

  it('maps finished outcomes', () => {
    expect(functionCallStatus({ status: 'queued' }).state).toBe('pending');
    expect(functionCallStatus({ status: 'finished', outcome: 'cancelled' }).state).toBe('cancelled');
    expect(functionCallStatus({ status: 'finished', outcome: 'error', error: 'boom' })).toEqual({
      state: 'failed',
      error: 'boom (error)',
    });
  });

  it('adds the problems to a failed call', () => {
    expect(
      functionCallStatus({
        status: 'finished',
        outcome: 'output_invalid',
        error: 'Bad output.',
        problems: [{ path: 'n', message: 'expected number' }],
      })
    ).toEqual({
      state: 'failed',
      error: 'Bad output. (output_invalid) Problems: [{"path":"n","message":"expected number"}]',
    });
    expect(functionCallStatus({ status: 'finished', outcome: 'error', problems: [] })).toEqual({
      state: 'failed',
      error: 'The function call failed. (error)',
    });
  });

  it('polls the call, failing on 404 and other refusals and throwing on a transient status', async () => {
    const { transport, ctx } = ctxAnswering(404);
    expect(await functionCallJob.poll(CALL, ctx, signal)).toEqual({
      state: 'failed',
      error: 'Function call not found; results are kept 24 hours.',
      missing: true,
    });
    expect(transport.call).toHaveBeenCalledWith('getFunctionCall', { params: { call_id: CALL }, signal });
    expect(await functionCallJob.poll(CALL, ctxAnswering(403).ctx, signal)).toEqual({
      state: 'failed',
      error: 'Function call lookup was refused with HTTP 403.',
    });
    for (const status of [408, 429, 503])
      await expect(functionCallJob.poll(CALL, ctxAnswering(status).ctx, signal)).rejects.toThrow(
        `function call lookup returned HTTP ${status}`
      );
    expect(
      await functionCallJob.poll(
        CALL,
        ctxAnswering(200, { call_id: CALL, status: 'finished', outcome: 'ok', output: { n: 2 } }).ctx,
        signal
      )
    ).toEqual({ state: 'done', result: { call_id: CALL, untrusted_output: { n: 2 } } });
  });

  it('stop cancels a running call and reports it cancelled', async () => {
    const transport = routed({
      getFunctionCall: () => json(200, { call_id: CALL, status: 'running' }),
      cancelFunctionCall: () => json(200, { call_id: CALL, status: 'finished', outcome: 'cancelled' }),
    });
    expect(await functionCallJob.stop(CALL, makeCtx({ transport }), signal)).toBe(true);
    expect(transport.call).toHaveBeenCalledWith('cancelFunctionCall', { params: { call_id: CALL }, signal });
  });

  it('stop reports a call that finished before the cancel landed as not stopped', async () => {
    const transport = routed({
      getFunctionCall: () => json(200, { call_id: CALL, status: 'running' }),
      cancelFunctionCall: () => json(200, { call_id: CALL, status: 'finished', outcome: 'ok' }),
    });
    expect(await functionCallJob.stop(CALL, makeCtx({ transport }), signal)).toBe(false);
  });

  it.each(['cancelled', 'ok', 'error'])(
    'a second stop on a call already finished %s reports not_found without cancelling',
    async outcome => {
      const transport = routed({
        getFunctionCall: () => json(200, { call_id: CALL, status: 'finished', outcome }),
        cancelFunctionCall: () => json(200, { call_id: CALL, status: 'finished', outcome: 'cancelled' }),
      });
      const res = await (
        await connectClient(makeCtx({ transport }))
      ).callTool({ name: 'stop_job', arguments: { job: `function_call:${CALL}` } });
      expect(res.structuredContent).toMatchObject({ result: { job: `function_call:${CALL}`, state: 'not_found' } });
      expect(transport.call).not.toHaveBeenCalledWith('cancelFunctionCall', expect.anything());
    }
  );

  it('stop reports a missing call as not stopped', async () => {
    const { transport, ctx } = ctxAnswering(404);
    expect(await functionCallJob.stop(CALL, ctx, signal)).toBe(false);
    expect(transport.call).toHaveBeenCalledTimes(1);
  });
});
