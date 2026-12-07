// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { FUNCTION_MCP_LIMITS, type FunctionContract, type IMcpConnectionDocument } from '@bike4mind/common';
import type { RemoteMcpCallToolResult } from '@bike4mind/mcp/remote';

vi.mock('sst', () => ({ Resource: {} }));
vi.mock('@bike4mind/database/models/ai/McpConnectionModel', () => ({ mcpConnectionRepository: {} }));
vi.mock('../security/tokenEncryption', () => ({ decryptToken: () => null }));

import { callFunctionMcpTool, type FunctionToolAnswer } from './functionMcpTools';
import {
  MAX_FUNCTION_TOOL_RUNS,
  MIN_FUNCTION_TOOL_RERUN_WAIT_MS,
  runWithFunctionTools,
  type FunctionToolRunResult,
} from './functionToolRuns';
import { parseToolRequest, type CallableFunctionRunPayload, type CallableFunctionToolRequest } from './runtimeParent';

type CallPayload = Extract<CallableFunctionRunPayload, { op: 'call' }>;

const SERVER = 'mcp.example.org';
const SECRET = 'b4m_live_caller_owned_key_0123456789';

const contract = {
  name: 'mission_check',
  description: 'Reads two published tool records.',
  inputs: { type: 'object', additionalProperties: false, properties: {} },
  outputs: { type: 'object', additionalProperties: false, properties: {} },
  mcp: [{ server: SERVER, tools: ['describe_tool'] }],
} as FunctionContract;

const payload: CallPayload = {
  op: 'call',
  code: 'FUNCTION = {}\n',
  contract,
  params: { body: 'lambert' },
  limits: { timeoutMs: 5_000, outputBytes: 1024 },
};

const toolRequest = (id: string): CallableFunctionToolRequest =>
  parseToolRequest(JSON.stringify({ arguments: { id }, server: SERVER, tool: 'describe_tool' }))!;

const pending = (toolCall: CallableFunctionToolRequest): FunctionToolRunResult => ({
  outcome: 'refused',
  reason: 'tool_call_pending',
  toolCall,
  durationMs: 5,
});

/** Stands in for the glue: asks for each id in turn, then returns every answer it was given. */
function scriptedRuntime(ids: string[]) {
  const payloads: CallPayload[] = [];
  const run = vi.fn(async (sent: CallPayload): Promise<FunctionToolRunResult> => {
    payloads.push(structuredClone(sent));
    const journal = sent.tools?.journal ?? [];
    if (journal.length < ids.length) return pending(toolRequest(ids[journal.length]!));
    return { outcome: 'ok', outputs: { answers: journal.map(entry => JSON.parse(entry.answer)) }, durationMs: 5 };
  });
  return { run, payloads };
}

const okAnswer = (text: string): FunctionToolAnswer => ({
  ok: true,
  content: [{ type: 'text', text }],
  structured: null,
  is_error: false,
});

const deadline = () => Date.now() + 30_000;

describe('runWithFunctionTools', () => {
  it('makes each call a run asks for and runs again with every answer so far, in order', async () => {
    const { run, payloads } = scriptedRuntime(['a', 'b']);
    const callTool = vi.fn(async (request: CallableFunctionToolRequest) => okAnswer(`record ${request.arguments.id}`));
    const { result, toolCalls } = await runWithFunctionTools(payload, {
      limit: FUNCTION_MCP_LIMITS.callsPerCall,
      deadline: deadline(),
      run,
      callTool,
    });
    expect(result.outcome).toBe('ok');
    expect(result.outputs).toEqual({ answers: [okAnswer('record a'), okAnswer('record b')] });
    expect(toolCalls).toBe(2);
    expect(callTool.mock.calls.map(([request]) => request.arguments.id)).toEqual(['a', 'b']);
    expect(payloads.map(sent => sent.tools?.journal.length)).toEqual([0, 1, 2]);
    expect(payloads[2]!.tools!.journal[0]!.request).toBe(toolRequest('a').request);
  });

  // Control: removing the limit check executes every request a runtime sends, however many.
  it('executes no more calls than the limit when a runtime keeps asking, and refuses the call past it', async () => {
    let asked = 0;
    const run = vi.fn(async () => pending(toolRequest(`n${asked++}`)));
    const callTool = vi.fn(async () => okAnswer('again'));
    const limit = 3;
    const { result, toolCalls } = await runWithFunctionTools(payload, { limit, deadline: deadline(), run, callTool });
    expect(callTool).toHaveBeenCalledTimes(limit);
    expect(toolCalls).toBe(limit);
    expect(result).toMatchObject({ outcome: 'refused', reason: 'tool_call_limit' });
    expect(result.toolCall).toBeUndefined();
    expect(run).toHaveBeenCalledTimes(limit + 1);
  });

  it('never runs more than its run cap even at the full limit', async () => {
    const run = vi.fn(async () => pending(toolRequest('x')));
    const callTool = vi.fn(async () => okAnswer('again'));
    await runWithFunctionTools(payload, { limit: 99, deadline: deadline(), run, callTool });
    expect(callTool).toHaveBeenCalledTimes(FUNCTION_MCP_LIMITS.callsPerCall);
    expect(run.mock.calls.length).toBeLessThanOrEqual(MAX_FUNCTION_TOOL_RUNS);
  });

  // Control: giving each rerun the caller's whole time limit, or starting one with too little wait left for its start,
  // fails this.
  it('spends one time limit across all runs and starts no rerun without the wait to finish its start', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const limitMs = 10_000;
      const startMs = 1_000;
      const deadline = Date.now() + limitMs + 4 * startMs;
      const limits: number[] = [];
      let guestMs = 0;
      let asked = 0;
      // Each run spends most of the time limit it is given, plus its start.
      const run = vi.fn(async (sent: CallPayload): Promise<FunctionToolRunResult> => {
        const given = sent.limits!.timeoutMs!;
        const spent = Math.floor(given * 0.9);
        limits.push(given);
        guestMs += spent;
        vi.setSystemTime(Date.now() + startMs + spent);
        return { ...pending(toolRequest(`n${asked++}`)), startMs, durationMs: startMs + spent };
      });
      const callTool = vi.fn(async () => okAnswer('record'));
      const { result } = await runWithFunctionTools(
        { ...payload, limits: { ...payload.limits, timeoutMs: limitMs } },
        { limit: FUNCTION_MCP_LIMITS.callsPerCall, deadline, run, callTool }
      );
      expect(result).toMatchObject({ outcome: 'timeout', reason: 'wait_exceeded' });
      expect(limits).toEqual([10_000, 1_000, 100]);
      expect(run).toHaveBeenCalledTimes(3);
      expect(guestMs).toBeLessThanOrEqual(limitMs);
      expect(deadline - Date.now()).toBeLessThan(MIN_FUNCTION_TOOL_RERUN_WAIT_MS);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends as a timeout, without another run, once the runs have spent the whole time limit', async () => {
    const run = vi.fn(async (sent: CallPayload): Promise<FunctionToolRunResult> => ({
      ...pending(toolRequest('a')),
      startMs: 100,
      durationMs: 100 + sent.limits!.timeoutMs! + 1,
    }));
    const { result } = await runWithFunctionTools(payload, {
      limit: 8,
      deadline: deadline(),
      run,
      callTool: async () => okAnswer('record'),
    });
    expect(result.outcome).toBe('timeout');
    expect(result.reason).toBeUndefined();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('ends at the deadline when a tool call does not answer', async () => {
    const { run } = scriptedRuntime(['a']);
    const callTool = vi.fn(() => new Promise<FunctionToolAnswer>(() => {}));
    const { result } = await runWithFunctionTools(payload, { limit: 8, deadline: Date.now() + 50, run, callTool });
    expect(result).toMatchObject({ outcome: 'timeout', reason: 'wait_exceeded' });
  });

  it('journals an oversize answer as a refusal', async () => {
    const { run, payloads } = scriptedRuntime(['a']);
    const callTool = vi.fn(async () => okAnswer('x'.repeat(FUNCTION_MCP_LIMITS.answerBytes)));
    await runWithFunctionTools(payload, { limit: 8, deadline: deadline(), run, callTool });
    expect(JSON.parse(payloads[1]!.tools!.journal[0]!.answer)).toEqual({ ok: false, reason: 'response_too_large' });
  });

  // Control: the credential stays out of every payload the runtime receives, and out of the result, even when the
  // MCP server echoes it back. Removing the redaction in callFunctionMcpTool fails this.
  it('sends the runtime nothing that carries the caller credential, through the real server path', async () => {
    const { run, payloads } = scriptedRuntime(['a', 'b']);
    const connection = {
      id: 'conn-1',
      ownerType: 'user',
      ownerKey: 'person-1',
      urlHost: SERVER,
      auth: { kind: 'api_key' },
      tools: [{ name: 'describe_tool', annotations: { readOnlyHint: true }, enabled: true, state: 'active' }],
    } as unknown as IMcpConnectionDocument;
    const invoke = vi.fn(
      async (_request: unknown, options?: { onApiKeyLoaded?: (valueEnc: string | null) => void }) => {
        options?.onApiKeyLoaded?.('enc');
        return {
          result: {
            content: [{ type: 'text', text: `you sent x-api-key: ${SECRET}` }],
            structuredContent: { key: SECRET },
          },
          detectedTransport: 'streamable_http',
        } as unknown as RemoteMcpCallToolResult;
      }
    );
    const callTool = (request: CallableFunctionToolRequest) =>
      callFunctionMcpTool(
        { callerUserId: 'person-1', functionId: 'fn-1', contract, request },
        {
          listOwnConnections: async () => [connection],
          callTool: invoke,
          connectionSecrets: async () => [SECRET],
          decrypt: valueEnc => (valueEnc === 'enc' ? SECRET : null),
        }
      );
    const { result } = await runWithFunctionTools(payload, { limit: 8, deadline: deadline(), run, callTool });

    expect(invoke).toHaveBeenCalledTimes(2);
    expect(payloads).toHaveLength(3);
    for (const sent of payloads) {
      expect(Object.keys(sent).sort()).toEqual(['code', 'contract', 'limits', 'op', 'params', 'tools']);
      expect(JSON.stringify(sent)).not.toContain(SECRET);
    }
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(JSON.stringify(payloads[2]!.tools!.journal)).toContain('[redacted]');
  });
});
