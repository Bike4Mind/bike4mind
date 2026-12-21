import { ApiKeyScope } from '@bike4mind/common';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { ToolContext } from '../../context';
import { objectIdSchema } from '../../ids';
import { fail } from '../../results';
import type { OperationName } from '../../transport/operations';
import type { TransportRequest, TransportResponse } from '../../transport/types';
import { apiError, httpFailure, str, strOrNull } from '../http';

export const SCOPE = ApiKeyScope.FUNCTIONS_AUTHOR;
export const NOT_FOUND = 'No function of yours has that id. Call list_my_functions for ids.';
export const functionIdInput = objectIdSchema.describe('One of your function ids, from list_my_functions.');

// The fix a model can act on, per `code` the authoring routes return (functionsAuthoring.contract.ts).
const FIXES: Record<string, string> = {
  version_changed: 'The function changed since you read it. Call get_function_source and resend with its pin_version.',
  name_changed: 'The name in the contract is fixed at create. Keep the original name.',
  breaking_change: 'The contract would break callers of the live function. Keep the promoted inputs and outputs.',
  not_live: 'Only a live function can be shared. Run promote_function first.',
  cases_left: 'Some cases did not fit the time budget; passes are kept. Call promote_function again.',
  no_tests: 'The code declares no tests. Add tests to its FUNCTION contract and save it.',
  no_cases: 'The function has no tests or worked examples. Add one, then promote.',
  runtime_unavailable: 'No function runtime is available on this deployment.',
  runtime_starting: 'The function runtime is starting. Try again in a minute.',
  data_name_taken: 'That data or source name is in use on this function. Choose another name.',
};

/**
 * The route's refusal in words a model can act on: 404 as NOT_FOUND, an authoring `code` with its fix and any
 * `problems`, else the shared httpFailure text.
 */
export function authorFailure(res: TransportResponse, action: string): string {
  if (res.status === 404) return NOT_FOUND;
  const body = (res.json ?? {}) as { code?: unknown; problems?: unknown };
  const code = typeof body.code === 'string' ? body.code : null;
  if (code || res.status === 409 || res.status === 503) {
    const problems = Array.isArray(body.problems) && body.problems.length ? ` ${JSON.stringify(body.problems)}` : '';
    const fix = code && FIXES[code] ? ` ${FIXES[code]}` : '';
    return `${action} was refused${code ? ` (${code})` : ''}: ${apiError(res, `HTTP ${res.status}`)}.${problems}${fix}`;
  }
  return httpFailure(res, action, SCOPE);
}

/** One call to an authoring route that answers `okStatus` with `{ data }`; anything else is the tool's failure. */
export async function authorCall(
  ctx: ToolContext,
  op: OperationName,
  request: TransportRequest,
  action: string,
  okStatus = 200
): Promise<{ data: Record<string, unknown> } | { error: CallToolResult }> {
  const res = await ctx.transport.call(op, request);
  if (res.status !== okStatus) return { error: fail(authorFailure(res, action)) };
  return { data: ((res.json ?? {}) as { data?: Record<string, unknown> }).data ?? {} };
}

export const functionSchema = z.object({
  id: z.string(),
  slug: z.string(),
  untrusted_description: z.string(),
  state: z.string().describe('draft until promoted; any edit returns it to draft.'),
  status: z.string().describe('state, or disabled when turned off, or source_deleted.'),
  enabled: z.boolean(),
  approval: z.string(),
  trust_label: z.string().nullable(),
  pin_version: z.number().describe('Pass it back as pin_version to save_function_code and set_function_examples.'),
  pin_seq: z.number().nullable(),
  data: z.array(z.object({ name: z.string(), bytes: z.number() })),
  untrusted_sources: z.array(z.unknown()),
  untrusted_examples: z.array(z.unknown()),
  share: z.unknown().nullable(),
  updated_at: z.string().nullable(),
});

// AuthoredFunctionSchema in @bike4mind/common (schemas/functionsAuthoring.ts).
export const toAuthored = (f: Record<string, unknown>): z.infer<typeof functionSchema> => ({
  id: str(f.id),
  slug: str(f.slug),
  untrusted_description: str(f.description),
  state: str(f.state),
  status: str(f.status),
  enabled: f.enabled === true,
  approval: str(f.approval),
  trust_label: strOrNull(f.trust_label),
  pin_version: typeof f.pin_version === 'number' ? f.pin_version : 0,
  pin_seq: typeof f.pin_seq === 'number' ? f.pin_seq : null,
  data: Array.isArray(f.data)
    ? (f.data as Record<string, unknown>[]).map(d => ({ name: str(d.name), bytes: Number(d.bytes) || 0 }))
    : [],
  untrusted_sources: Array.isArray(f.sources) ? f.sources : [],
  untrusted_examples: Array.isArray(f.examples) ? f.examples : [],
  share: f.share ?? null,
  updated_at: strOrNull(f.updated_at),
});

export const detailSchema = functionSchema.extend({
  untrusted_code: z.string(),
  untrusted_contract: z.record(z.string(), z.unknown()),
  last_server_run: z.unknown().nullable(),
});

export const toDetail = (f: Record<string, unknown>): z.infer<typeof detailSchema> => ({
  ...toAuthored(f),
  untrusted_code: str(f.code),
  untrusted_contract: (f.contract ?? {}) as Record<string, unknown>,
  last_server_run: f.last_server_run ?? null,
});

/** The hosted wait budget is shorter than the 45 s test and promote routes; passes the server reached are kept. */
export const HOSTED_TIMEOUT_NOTE =
  'The call ran out of time before the server answered. The run may still be going, and passes are kept: call ' +
  'it again, or name fewer tests.';
