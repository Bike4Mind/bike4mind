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

describe('functions toolset', () => {
  it('list_functions marks descriptions untrusted', async () => {
    const transport = routed({
      listFunctions: () => json(200, { data: [{ id: FN, slug: 'span', description: 'x', group: 'own' }] }),
    });
    const res = await call(transport, 'list_functions', {});
    expect(res.structuredContent).toMatchObject({ result: { functions: [{ id: FN, untrusted_description: 'x' }] } });
  });

  it('get_function returns the schemas', async () => {
    const transport = routed({
      getFunction: () => json(200, { data: { id: FN, input_schema: { a: 1 }, mcp_tools: [] } }),
    });
    const res = await call(transport, 'get_function', { function_id: FN });
    expect(res.structuredContent).toMatchObject({ result: { input_schema: { a: 1 }, mcp_tools: [] } });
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
    expect(typeof parseJob(`function_call:${CALL}`)).toBe('object');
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
  it('maps finished outcomes', () => {
    expect(functionCallStatus({ status: 'queued' }).state).toBe('pending');
    expect(functionCallStatus({ status: 'finished', outcome: 'cancelled' }).state).toBe('cancelled');
    expect(functionCallStatus({ status: 'finished', outcome: 'error', error: 'boom' })).toEqual({
      state: 'failed',
      error: 'boom (error)',
    });
  });

  it('stop reports cancelled only when the call was', async () => {
    const ctx = (outcome: string) =>
      makeCtx({ transport: routed({ cancelFunctionCall: () => json(200, { status: 'finished', outcome }) }) });
    const signal = new AbortController().signal;
    expect(await functionCallJob.stop(CALL, ctx('cancelled'), signal)).toBe(true);
    expect(await functionCallJob.stop(CALL, ctx('ok'), signal)).toBe(false);
  });
});
