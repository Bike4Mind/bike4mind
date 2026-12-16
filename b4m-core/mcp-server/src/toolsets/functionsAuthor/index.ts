import {
  CreateFunctionRequestSchema,
  MCP_TOOL_APPROVAL_MODES,
  RunFunctionTestsRequestSchema,
  SetFunctionExamplesRequestSchema,
  SetFunctionSourcesRequestSchema,
  ShareFunctionRequestSchema,
} from '@bike4mind/common';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { CURSOR_HINT, envelope, fail, ok, paginationInput, UNTRUSTED_NOTE } from '../../results';
import { defineTool } from '../../tool';
import { confirmationResult } from '../liveArtifacts/shared';
import { httpFailure, nextCursor } from '../http';
import {
  authorCall,
  authorFailure,
  detailSchema,
  functionIdInput,
  functionSchema,
  HOSTED_TIMEOUT_NOTE,
  SCOPE,
  toAuthored,
  toDetail,
} from './shared';
import type { ToolContext } from '../../context';

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const codeInput = {
  code: CreateFunctionRequestSchema.shape.code,
  contract: CreateFunctionRequestSchema.shape.contract,
};
const functionOut = envelope(functionSchema);
const detailOut = envelope(detailSchema);

/** A settled `{ data }` function as the tool's answer, or the route's refusal. */
const answer = async (call: ReturnType<typeof authorCall>, map = toAuthored): Promise<CallToolResult> => {
  const out = await call;
  return 'error' in out ? out.error : ok(map(out.data));
};

/** Not an error: the hosted transport stopped waiting, and a run's passes are kept server-side. */
const timedOut = (): CallToolResult => {
  const body = { status: 'pending', note: HOSTED_TIMEOUT_NOTE };
  return { structuredContent: body, content: [{ type: 'text', text: JSON.stringify(body) }] };
};

/**
 * Runs a 45 s route; on the hosted transport an abort from the shorter wait budget becomes `timedOut`. An abort that
 * came before the call (the request never went out) and any other throw stay errors.
 */
async function longCall(ctx: ToolContext, run: () => Promise<CallToolResult>): Promise<CallToolResult> {
  if (ctx.signal?.aborted) throw ctx.signal.reason ?? new Error('Aborted');
  try {
    return await run();
  } catch (error) {
    if (ctx.kind === 'http' && ctx.signal?.aborted) return timedOut();
    throw error;
  }
}

export const createFunction = defineTool({
  name: 'create_function',
  title: 'Create a function',
  description:
    'Saves Python code (a FUNCTION contract and a run function) as a new draft function of yours. Run its tests ' +
    `with run_function_tests, then promote_function to make it live. The contract name is fixed. ${UNTRUSTED_NOTE}`,
  toolset: 'functions_author',
  scope: SCOPE,
  annotations: { ...WRITE, idempotentHint: false },
  inputSchema: codeInput,
  outputSchema: detailOut,
  handler: async ({ code, contract }, ctx) =>
    answer(authorCall(ctx, 'createFunction', { body: { code, contract } }, 'Creating the function', 201), toDetail),
});

export const listMyFunctions = defineTool({
  name: 'list_my_functions',
  title: 'List your functions',
  description: `Lists your own functions in every state (draft, live, off), without their code. Paginated. ${UNTRUSTED_NOTE}`,
  toolset: 'functions_author',
  scope: SCOPE,
  annotations: READ,
  inputSchema: { ...paginationInput },
  outputSchema: envelope(z.object({ functions: z.array(functionSchema), next_cursor: z.string().nullable() })),
  async handler({ limit, cursor }, ctx) {
    const res = await ctx.transport.call('listAuthoredFunctions', { query: { limit, cursor } });
    if (res.status === 422) return fail(CURSOR_HINT);
    if (res.status !== 200) return fail(httpFailure(res, 'Listing your functions', SCOPE));
    const body = (res.json ?? {}) as { data?: Record<string, unknown>[]; next_cursor?: unknown };
    return ok({ functions: (body.data ?? []).map(toAuthored), next_cursor: nextCursor(body) });
  },
});

export const getFunctionSource = defineTool({
  name: 'get_function_source',
  title: 'Read your function with its code',
  description: `Returns one of your functions with its pinned code, contract, examples, data, sources and share. ${UNTRUSTED_NOTE}`,
  toolset: 'functions_author',
  scope: SCOPE,
  annotations: READ,
  inputSchema: { function_id: functionIdInput },
  outputSchema: detailOut,
  handler: async ({ function_id }, ctx) =>
    answer(authorCall(ctx, 'getAuthoredFunction', { params: { id: function_id } }, 'Reading the function'), toDetail),
});

export const saveFunctionCode = defineTool({
  name: 'save_function_code',
  title: 'Save new code for your function',
  description:
    'Saves new code and pins it, which returns the function to draft; a live one stays callable at its last ' +
    'promotion. Pass the pin_version you read; a 409 means read it again. The name cannot change. ' +
    UNTRUSTED_NOTE,
  toolset: 'functions_author',
  scope: SCOPE,
  annotations: { ...WRITE, idempotentHint: false },
  inputSchema: {
    function_id: functionIdInput,
    ...codeInput,
    pin_version: z.number().int().min(1).describe('pin_version from get_function_source.'),
  },
  outputSchema: detailOut,
  handler: async ({ function_id, code, contract, pin_version }, ctx) =>
    answer(
      authorCall(
        ctx,
        'saveFunctionCode',
        { params: { id: function_id }, body: { code, contract, pin_version } },
        'Saving the code'
      ),
      toDetail
    ),
});

export const updateFunction = defineTool({
  name: 'update_function',
  title: 'Turn your function on or off',
  description:
    'Sets one setting: enabled (false turns it off; it stays saved and shared) or approval (when chat asks before ' +
    `calling it). ${UNTRUSTED_NOTE}`,
  toolset: 'functions_author',
  scope: SCOPE,
  annotations: WRITE,
  inputSchema: {
    function_id: functionIdInput,
    enabled: z.boolean().optional(),
    approval: z.enum(MCP_TOOL_APPROVAL_MODES).optional(),
  },
  outputSchema: functionOut,
  async handler({ function_id, enabled, approval }, ctx) {
    if ((enabled === undefined) === (approval === undefined)) return fail('Pass exactly one of enabled or approval.');
    const body = enabled === undefined ? { approval } : { enabled };
    return answer(authorCall(ctx, 'updateFunction', { params: { id: function_id }, body }, 'Updating the function'));
  },
});

export const deleteFunction = defineTool({
  name: 'delete_function',
  title: 'Delete your function',
  description:
    'Deletes your function with its pinned code, data files and shares; its artifact stays. With an MCP key it ' +
    'returns needs_confirmation and nothing is deleted until the owner approves at confirm_url. Show it to them, ' +
    'then wait_for_job. A connector cannot delete functions.',
  toolset: 'functions_author',
  scope: SCOPE,
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  inputSchema: { function_id: functionIdInput },
  outputSchema: envelope(z.object({ function_id: z.string(), deleted: z.boolean() })),
  async handler({ function_id }, ctx) {
    const res = await ctx.transport.call('deleteFunction', { params: { id: function_id } });
    const confirm = confirmationResult(res);
    if (confirm) return confirm;
    if (res.status !== 204) return fail(authorFailure(res, 'Deleting the function'));
    return ok({ function_id, deleted: true });
  },
});

export const setFunctionExamples = defineTool({
  name: 'set_function_examples',
  title: 'Replace the worked examples of your function',
  description:
    'Saves every worked example, replacing the ones saved; each is checked against the contract. One passing ' +
    `cited example makes a promotion verified. ${UNTRUSTED_NOTE}`,
  toolset: 'functions_author',
  scope: SCOPE,
  annotations: WRITE,
  inputSchema: { function_id: functionIdInput, examples: SetFunctionExamplesRequestSchema.shape.examples },
  outputSchema: functionOut,
  handler: async ({ function_id, examples }, ctx) =>
    answer(
      authorCall(ctx, 'setFunctionExamples', { params: { id: function_id }, body: { examples } }, 'Saving examples')
    ),
});

export const runFunctionTests = defineTool({
  name: 'run_function_tests',
  title: 'Run the tests of your function',
  description:
    'Runs the tests the pinned code declares on the server, within 45 s. Passes are kept for the next promotion; ' +
    'cases the budget did not reach come back not_run, so name them in tests to run them. The hosted server waits ' +
    'less than 45 s, so name a few tests at a time there.',
  toolset: 'functions_author',
  scope: SCOPE,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  inputSchema: { function_id: functionIdInput, tests: RunFunctionTestsRequestSchema.shape.tests },
  outputSchema: envelope(
    z.object({
      function_id: z.string(),
      passed: z.number(),
      failed: z.number(),
      not_run: z.number(),
      results: z.array(z.unknown()),
    })
  ),
  handler: async ({ function_id, tests }, ctx) =>
    longCall(ctx, async () => {
      const out = await authorCall(
        ctx,
        'runFunctionTests',
        { params: { id: function_id }, body: tests ? { tests } : {} },
        'Running the tests'
      );
      if ('error' in out) return out.error;
      const d = out.data;
      return ok({
        function_id: String(d.function_id ?? function_id),
        passed: Number(d.passed) || 0,
        failed: Number(d.failed) || 0,
        not_run: Number(d.not_run) || 0,
        results: Array.isArray(d.results) ? d.results : [],
      });
    }),
});

export const pinFunctionData = defineTool({
  name: 'pin_function_data',
  title: 'Pin a data file to your function',
  description: `Copies a file you uploaded into the function, read at /data/<name> on every call. Returns it to draft. ${UNTRUSTED_NOTE}`,
  toolset: 'functions_author',
  scope: SCOPE,
  annotations: { ...WRITE, idempotentHint: false },
  inputSchema: {
    function_id: functionIdInput,
    file_id: z.string().min(1).max(200).describe('A file you uploaded (upload_file or list_files).'),
    name: z.string().min(1).max(64).describe('The name the function reads it under.'),
  },
  outputSchema: functionOut,
  handler: async ({ function_id, file_id, name }, ctx) =>
    answer(
      authorCall(ctx, 'pinFunctionData', { params: { id: function_id }, body: { file_id, name } }, 'Pinning the file')
    ),
});

export const unpinFunctionData = defineTool({
  name: 'unpin_function_data',
  title: 'Unpin a data file from your function',
  description: `Removes a pinned data file by name, which returns the function to draft. The uploaded file stays. ${UNTRUSTED_NOTE}`,
  toolset: 'functions_author',
  scope: SCOPE,
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  inputSchema: { function_id: functionIdInput, name: z.string().min(1).max(64) },
  outputSchema: functionOut,
  handler: async ({ function_id, name }, ctx) =>
    answer(authorCall(ctx, 'unpinFunctionData', { params: { id: function_id, name } }, 'Unpinning the file')),
});

export const setFunctionSources = defineTool({
  name: 'set_function_sources',
  title: 'Replace the sources of your function',
  description:
    'Saves every source, replacing the ones saved: an https URL on an allowed origin, read at /data/<name>. A live ' +
    'source is fetched on each call, a pinned one once at promotion. Returns the function to draft. ' +
    UNTRUSTED_NOTE,
  toolset: 'functions_author',
  scope: SCOPE,
  annotations: WRITE,
  inputSchema: { function_id: functionIdInput, sources: SetFunctionSourcesRequestSchema.shape.sources },
  outputSchema: functionOut,
  handler: async ({ function_id, sources }, ctx) =>
    answer(authorCall(ctx, 'setFunctionSources', { params: { id: function_id }, body: { sources } }, 'Saving sources')),
});

export const promoteFunction = defineTool({
  name: 'promote_function',
  title: 'Promote your function to live',
  description:
    'Makes the function live once every test and worked example passed on this pin; earlier passes are reused and ' +
    'the rest run within 45 s. On cases_left, call it again. Anyone it is shared with calls the new promotion. ' +
    UNTRUSTED_NOTE,
  toolset: 'functions_author',
  scope: SCOPE,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  inputSchema: { function_id: functionIdInput },
  outputSchema: envelope(z.object({ function: functionSchema, run: z.unknown() })),
  handler: async ({ function_id }, ctx) =>
    longCall(ctx, async () => {
      const out = await authorCall(
        ctx,
        'promoteFunction',
        { params: { id: function_id }, body: {} },
        'Promoting the function'
      );
      if ('error' in out) return out.error;
      return ok({ function: toAuthored((out.data.function ?? {}) as Record<string, unknown>), run: out.data.run });
    }),
});

const shareOut = envelope(
  z.object({
    share: z.unknown().nullable(),
    people: z.array(z.object({ id: z.string(), untrusted_name: z.string() })),
  })
);

export const getFunctionShare = defineTool({
  name: 'get_function_share',
  title: 'Read the share of your function',
  description: `Returns who your function is shared with, and the display names of the people named. ${UNTRUSTED_NOTE}`,
  toolset: 'functions_author',
  scope: SCOPE,
  annotations: READ,
  inputSchema: { function_id: functionIdInput },
  outputSchema: shareOut,
  async handler({ function_id }, ctx) {
    const out = await authorCall(ctx, 'getFunctionShare', { params: { id: function_id } }, 'Reading the share');
    if ('error' in out) return out.error;
    return ok({
      share: out.data.share ?? null,
      people: Array.isArray(out.data.people)
        ? (out.data.people as { id: string; name: string }[]).map(p => ({ id: p.id, untrusted_name: p.name }))
        : [],
    });
  },
});

export const shareFunction = defineTool({
  name: 'share_function',
  title: 'Share your function',
  description:
    'Replaces the share of a live function: people by id (find_function_recipient), and a project or organization ' +
    `you belong to. Each person reviews it before calling it. ${UNTRUSTED_NOTE}`,
  toolset: 'functions_author',
  scope: SCOPE,
  annotations: WRITE,
  inputSchema: { function_id: functionIdInput, ...ShareFunctionRequestSchema.shape },
  outputSchema: functionOut,
  handler: async ({ function_id, ...share }, ctx) =>
    answer(authorCall(ctx, 'shareFunction', { params: { id: function_id }, body: share }, 'Sharing the function')),
});

export const unshareFunction = defineTool({
  name: 'unshare_function',
  title: 'Stop sharing your function',
  description: `Removes every person, project and organization from the share of your function, and their reviews. ${UNTRUSTED_NOTE}`,
  toolset: 'functions_author',
  scope: SCOPE,
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  inputSchema: { function_id: functionIdInput },
  outputSchema: functionOut,
  handler: async ({ function_id }, ctx) =>
    answer(authorCall(ctx, 'unshareFunction', { params: { id: function_id } }, 'Unsharing the function')),
});

export const findFunctionRecipient = defineTool({
  name: 'find_function_recipient',
  title: 'Find a person to share with',
  description:
    'Returns the id and display name of the account holding exactly this email, for share_function; null when ' +
    `none does. Limited to 20 lookups a minute. ${UNTRUSTED_NOTE}`,
  toolset: 'functions_author',
  scope: SCOPE,
  annotations: READ,
  inputSchema: { function_id: functionIdInput, email: z.string().min(1).max(320) },
  outputSchema: envelope(z.object({ person: z.object({ id: z.string(), untrusted_name: z.string() }).nullable() })),
  async handler({ function_id, email }, ctx) {
    const res = await ctx.transport.call('findFunctionRecipient', { params: { id: function_id }, query: { email } });
    if (res.status !== 200) return fail(authorFailure(res, 'Looking up the person'));
    const found = ((res.json ?? {}) as { data?: { id: string; name: string } | null }).data ?? null;
    return ok({ person: found && { id: found.id, untrusted_name: found.name } });
  },
});

export const functionAuthorTools = [
  createFunction,
  listMyFunctions,
  getFunctionSource,
  saveFunctionCode,
  updateFunction,
  deleteFunction,
  setFunctionExamples,
  runFunctionTests,
  pinFunctionData,
  unpinFunctionData,
  setFunctionSources,
  promoteFunction,
  getFunctionShare,
  shareFunction,
  unshareFunction,
  findFunctionRecipient,
];
