import { ApiKeyScope } from '@bike4mind/common';
import { z } from 'zod';
import { WAIT_BUDGET_SECONDS } from '../../context';
import { isObjectId, objectIdSchema } from '../../ids';
import { functionCallJob } from '../../jobs/functionCall';
import { budgetSeconds, pollJobs } from '../../jobs/tools';
import { inlineBudgetMs, settleInline, startRefusal } from '../../refusal';
import { CURSOR_HINT, envelope, fail, ok, paginationInput, UNTRUSTED_NOTE } from '../../results';
import { defineTool } from '../../tool';
import { httpFailure, nextCursor, str, strOrNull } from '../http';

const SCOPE = ApiKeyScope.FUNCTIONS_INVOKE;
const NOT_FOUND = 'No function with that id is visible to this key. Call list_functions for ids.';

const functionSchema = z.object({
  id: z.string(),
  slug: z.string(),
  untrusted_description: z.string(),
  group: z.string().describe('own, shared (by another person) or platform.'),
  review_status: z
    .string()
    .nullable()
    .describe('On a shared function: only allowed can be called; the owner allows it in Bike4Mind.'),
  trust_label: z.string().nullable(),
  updated_at: z.string().nullable(),
});

// PublicFunctionSchema in @bike4mind/common (schemas/functionsPublic.ts).
const toFunction = (f: Record<string, unknown>): z.infer<typeof functionSchema> => ({
  id: str(f.id),
  slug: str(f.slug),
  untrusted_description: str(f.description),
  group: str(f.group),
  review_status: strOrNull(f.review_status),
  trust_label: strOrNull(f.trust_label),
  updated_at: strOrNull(f.updated_at),
});

export const listFunctions = defineTool({
  name: 'list_functions',
  title: 'List functions',
  description:
    'Lists the live functions this key can call: your own, ones shared with you and platform ones. Read one with ' +
    `get_function for its input schema before calling it. Paginated. ${UNTRUSTED_NOTE}`,
  toolset: 'functions',
  scope: SCOPE,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: { ...paginationInput },
  outputSchema: envelope(z.object({ functions: z.array(functionSchema), next_cursor: z.string().nullable() })),
  async handler({ limit, cursor }, ctx) {
    const res = await ctx.transport.call('listFunctions', { query: { limit, cursor } });
    if (res.status === 422) return fail(CURSOR_HINT);
    if (res.status !== 200) return fail(httpFailure(res, 'Listing functions', SCOPE));
    const body = (res.json ?? {}) as { data?: Record<string, unknown>[]; next_cursor?: unknown };
    return ok({ functions: (body.data ?? []).map(toFunction), next_cursor: nextCursor(body) });
  },
});

export const getFunction = defineTool({
  name: 'get_function',
  title: 'Get a function',
  description:
    "Returns one function with its input and output schemas and the MCP tools it may call on the user's " +
    `connections. ${UNTRUSTED_NOTE}`,
  toolset: 'functions',
  scope: SCOPE,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: { function_id: objectIdSchema.describe('A function id from list_functions.') },
  outputSchema: envelope(
    functionSchema.extend({
      input_schema: z.unknown(),
      output_schema: z.unknown(),
      mcp_tools: z.array(z.object({ server: z.string(), tools: z.array(z.string()) })),
    })
  ),
  async handler({ function_id }, ctx) {
    const res = await ctx.transport.call('getFunction', { params: { id: function_id } });
    if (res.status === 404) return fail(NOT_FOUND);
    if (res.status !== 200) return fail(httpFailure(res, 'Reading the function', SCOPE));
    const f = ((res.json ?? {}) as { data?: Record<string, unknown> }).data ?? {};
    return ok({
      ...toFunction(f),
      input_schema: f.input_schema ?? null,
      output_schema: f.output_schema ?? null,
      mcp_tools: Array.isArray(f.mcp_tools) ? (f.mcp_tools as { server: string; tools: string[] }[]) : [],
    });
  },
});

export const callFunction = defineTool({
  name: 'call_function',
  title: 'Call a function',
  description:
    "Runs a function with inputs that fit its input_schema (from get_function). Runs on the user's account and " +
    'may call the MCP tools get_function lists. Waits up to wait_seconds; a call still running then comes back as ' +
    `a job for wait_for_job, and stop_job cancels it. Results are kept 24 hours. ${UNTRUSTED_NOTE}`,
  toolset: 'functions',
  scope: SCOPE,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    function_id: objectIdSchema.describe('A function id from list_functions.'),
    input: z.record(z.string(), z.unknown()).describe('The inputs, as input_schema describes them.'),
    wait_seconds: z.number().int().min(0).max(WAIT_BUDGET_SECONDS.stdio).default(20),
  },
  outputSchema: envelope(
    z.object({ call_id: z.string(), untrusted_output: z.record(z.string(), z.unknown()).optional() })
  ),
  async handler({ function_id, input, wait_seconds }, ctx) {
    const startedAt = Date.now();
    // Always async: the route's sync mode holds the request up to 45 s, past the hosted wait budget.
    const res = await ctx.transport.call('invokeFunction', {
      params: { id: function_id },
      body: { input, mode: 'async' },
    });
    if (res.status === 404) return fail(NOT_FOUND);
    if (res.status === 422) {
      const problems = (res.json as { problems?: unknown } | undefined)?.problems;
      return fail(
        `The input does not fit the function's input_schema${Array.isArray(problems) ? `: ${JSON.stringify(problems)}` : '.'}`
      );
    }
    if (res.status !== 202) return startRefusal(res, ctx, 'call the function');
    const id = (res.json as { call_id?: unknown } | undefined)?.call_id;
    if (!isObjectId(id)) return fail('The call was queued but its id was not returned. Try again shortly.');

    const [status] = await pollJobs(
      [{ kind: functionCallJob, id }],
      inlineBudgetMs(budgetSeconds(wait_seconds, ctx), startedAt),
      ctx
    );
    return settleInline(`function_call:${id}`, status, { call_id: id });
  },
});

export const functionTools = [listFunctions, getFunction, callFunction];
