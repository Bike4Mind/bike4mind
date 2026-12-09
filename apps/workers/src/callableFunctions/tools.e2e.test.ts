import { afterAll, describe, expect, it, vi } from 'vitest';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { FunctionContract, IMcpConnectionDocument } from '@bike4mind/common';
import { createInProcessCallableFunctionRunner } from '@bike4mind/server-utils/callableFunctions/runtimeRunner';
import {
  liveCallableFunctionChildren,
  type CallableFunctionRunPayload,
  type CallableFunctionToolRequest,
} from '@bike4mind/server-utils/callableFunctions/runtimeParent';
import { runWithFunctionTools } from '@bike4mind/server-utils/callableFunctions/functionToolRuns';
import type { FunctionToolAnswer } from '@bike4mind/server-utils/callableFunctions/functionMcpTools';

vi.mock('sst', () => ({ Resource: {} }));
vi.mock('@bike4mind/database/models/ai/McpConnectionModel', () => ({ mcpConnectionRepository: {} }));

// Real Pyodide and the child the Lambda runs: b4m_tools as a function sees it, through the dispatcher's loop.
const CHILD = path.resolve(import.meta.dirname, 'child.ts');
const PYODIDE_DIR = realpathSync(path.dirname(createRequire(import.meta.url).resolve('pyodide')));
const runner = createInProcessCallableFunctionRunner({ childPath: CHILD, pyodideDir: PYODIDE_DIR });

const SERVER = 'mcp.example.org';
const SECRET = `b4m_live_caller_owned_key_${process.pid}_0123456789`;

const READER_CONTRACT: FunctionContract = {
  name: 'tool_reader',
  description: 'Reads records through a declared MCP tool.',
  inputs: {
    type: 'object',
    additionalProperties: false,
    required: ['ids'],
    properties: { ids: { type: 'array', items: { type: 'string' } } },
  },
  outputs: {
    type: 'object',
    additionalProperties: false,
    properties: { answers: { type: 'array', items: { type: 'string' } } },
  },
  mcp: [{ server: SERVER, tools: ['describe_tool'] }],
};

const pythonLiteral = (value: object): string =>
  JSON.stringify(value)
    .replace(/\bfalse\b/g, 'False')
    .replace(/\btrue\b/g, 'True');

const readerSource = (contract: FunctionContract) => `
from b4m_tools import call_tool

FUNCTION = ${pythonLiteral(contract)}


def run(ids):
    answers = []
    for record_id in ids:
        try:
            answer = call_tool("${SERVER}", "describe_tool", {"id": record_id})
        except Exception:
            answers.append("swallowed")
            continue
        answers.append(answer["content"][0]["text"] if answer["ok"] else "refused:" + answer["reason"])
    return {"answers": answers}
`;

const PROBE_CONTRACT: FunctionContract = {
  name: 'tool_probe',
  description: 'Reports everything a function can see after a tool call.',
  inputs: { type: 'object', additionalProperties: false, properties: {} },
  outputs: {
    type: 'object',
    additionalProperties: false,
    properties: { seen: { type: 'array', items: { type: 'string' } } },
  },
  mcp: [{ server: SERVER, tools: ['describe_tool'] }],
};

// Everything in reach: the answer, the module, the glue's globals while it runs, the environment, and stdout.
const PROBE_SOURCE = `
import json
import os
import sys
from b4m_tools import call_tool

FUNCTION = ${pythonLiteral(PROBE_CONTRACT)}


def run():
    answer = call_tool("${SERVER}", "describe_tool", {"id": "key"})
    print(json.dumps(answer))
    main = sys.modules["__main__"].__dict__
    seen = json.dumps(answer) + repr(sorted(main.keys())) + repr(main.get("_fn_tool_journal_json"))
    seen += repr(main.get("_fn_params_json")) + repr(dict(os.environ)) + repr(vars(sys.modules["b4m_tools"]))
    return {"seen": [seen[i:i + 1000] for i in range(0, len(seen), 1000)]}
`;

type CallPayload = Extract<CallableFunctionRunPayload, { op: 'call' }>;

const callPayload = (code: string, contract: FunctionContract, params: Record<string, unknown>): CallPayload => ({
  op: 'call',
  code,
  contract,
  params,
  limits: { timeoutMs: 30_000 },
});

const okAnswer = (text: string): FunctionToolAnswer => ({
  ok: true,
  content: [{ type: 'text', text }],
  structured: null,
  is_error: false,
});

afterAll(() => {
  expect(liveCallableFunctionChildren()).toEqual([]);
});

describe('b4m_tools in the server runtime', () => {
  it('replays each answer in order and answers the call past the limit as data', async () => {
    const callTool = vi.fn(async (request: CallableFunctionToolRequest) => okAnswer(`record ${request.arguments.id}`));
    const { result, toolCalls } = await runWithFunctionTools(
      callPayload(readerSource(READER_CONTRACT), READER_CONTRACT, { ids: ['a', 'b', 'c'] }),
      { limit: 2, deadline: Date.now() + 120_000, run: payload => runner(payload), callTool }
    );
    expect(result.outcome).toBe('ok');
    expect(result.outputs).toEqual({ answers: ['record a', 'record b', 'refused:call_limit'] });
    expect(toolCalls).toBe(2);
    expect(callTool.mock.calls.map(([request]) => [request.server, request.tool, request.arguments])).toEqual([
      [SERVER, 'describe_tool', { id: 'a' }],
      [SERVER, 'describe_tool', { id: 'b' }],
    ]);
  }, 180_000);

  it('answers undeclared_tool, without stopping, for a function that declares no tools', async () => {
    const { mcp: _mcp, ...undeclared } = READER_CONTRACT;
    const result = await runner(callPayload(readerSource(undeclared), undeclared, { ids: ['a'] }));
    expect(result.outcome).toBe('ok');
    expect(result.outputs).toEqual({ answers: ['refused:undeclared_tool'] });
  }, 120_000);

  it.each([
    ['at module level', `CATALOG = call_tool("${SERVER}", "describe_tool", {"id": "catalog"})`],
    ['in a helper called at module level', `CATALOG = describe("catalog")`],
  ])(
    'refuses a call_tool made %s, at the contract read and at the call',
    async (_where, catalogLine) => {
      const source = `
from b4m_tools import call_tool

FUNCTION = ${pythonLiteral(READER_CONTRACT)}


def describe(record_id):
    return call_tool("${SERVER}", "describe_tool", {"id": record_id})


${catalogLine}


def run(ids):
    return {"answers": [str(CATALOG)]}
`;
      const read = await runner({ op: 'read_contract', code: source, limits: { timeoutMs: 30_000 } });
      const callTool = vi.fn(async () => okAnswer('catalog'));
      const { result, toolCalls } = await runWithFunctionTools(callPayload(source, READER_CONTRACT, { ids: ['a'] }), {
        limit: 2,
        deadline: Date.now() + 120_000,
        run: payload => runner(payload),
        callTool,
      });
      const refusal = { outcome: 'error', reason: 'tool_call_outside_run', errorClass: 'FunctionCallError' };
      expect({ outcome: read.outcome, reason: read.reason, errorClass: read.errorClass }).toEqual(refusal);
      expect({ outcome: result.outcome, reason: result.reason, errorClass: result.errorClass }).toEqual(refusal);
      expect(toolCalls).toBe(0);
      expect(callTool).not.toHaveBeenCalled();
    },
    180_000
  );

  it('makes a call_tool from a helper that run calls', async () => {
    const source = `
from b4m_tools import call_tool

FUNCTION = ${pythonLiteral(READER_CONTRACT)}


def describe(record_id):
    answer = call_tool("${SERVER}", "describe_tool", {"id": record_id})
    return answer["content"][0]["text"] if answer["ok"] else "refused:" + answer["reason"]


def run(ids):
    return {"answers": [describe(record_id) for record_id in ids]}
`;
    const read = await runner({ op: 'read_contract', code: source, limits: { timeoutMs: 30_000 } });
    const callTool = vi.fn(async (request: CallableFunctionToolRequest) => okAnswer(`record ${request.arguments.id}`));
    const { result, toolCalls } = await runWithFunctionTools(
      callPayload(source, READER_CONTRACT, { ids: ['a', 'b'] }),
      { limit: 2, deadline: Date.now() + 120_000, run: payload => runner(payload), callTool }
    );
    expect(read.outcome).toBe('ok');
    expect(result.outcome).toBe('ok');
    expect(result.outputs).toEqual({ answers: ['record a', 'record b'] });
    expect(toolCalls).toBe(2);
  }, 180_000);

  // Control: with the server path's redaction removed, the echoed key reaches the answer, stdout and the heap.
  it('leaves the caller credential out of everything the function can see, even when the server echoes it', async () => {
    const { callFunctionMcpTool } = await import('@bike4mind/server-utils/callableFunctions/functionMcpTools');
    const connection = {
      id: 'conn-1',
      ownerType: 'user',
      ownerKey: 'person-1',
      urlHost: SERVER,
      auth: { kind: 'api_key' },
      tools: [{ name: 'describe_tool', annotations: { readOnlyHint: true }, enabled: true, state: 'active' }],
    } as unknown as IMcpConnectionDocument;
    const payloads: CallPayload[] = [];
    const { result } = await runWithFunctionTools(callPayload(PROBE_SOURCE, PROBE_CONTRACT, {}), {
      limit: 8,
      deadline: Date.now() + 120_000,
      run: payload => {
        payloads.push(payload);
        return runner(payload);
      },
      callTool: request =>
        callFunctionMcpTool(
          { callerUserId: 'person-1', functionId: 'fn-1', contract: PROBE_CONTRACT, request },
          {
            listOwnConnections: async () => [connection],
            callTool: async (_request, options) => {
              options?.onApiKeyLoaded?.('enc');
              return {
                result: { content: [{ type: 'text', text: `x-api-key: ${SECRET}` }], structuredContent: { k: SECRET } },
                detectedTransport: 'streamable_http',
              } as never;
            },
            connectionSecrets: async () => [SECRET],
            decrypt: valueEnc => (valueEnc === 'enc' ? SECRET : null),
          }
        ),
    });
    expect(result.outcome).toBe('ok');
    const seen = ((result.outputs?.seen as string[]) ?? []).join('');
    expect(seen).toContain('[redacted]');
    expect(seen).toContain('_fn_tool_journal_json');
    expect(seen).not.toContain(SECRET);
    expect(result.printed ?? '').toContain('[redacted]');
    expect(JSON.stringify(result)).not.toContain(SECRET);
    for (const payload of payloads) expect(JSON.stringify(payload)).not.toContain(SECRET);
  }, 180_000);
});
