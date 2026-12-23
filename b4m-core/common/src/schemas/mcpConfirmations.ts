import { z } from 'zod';
import {
  PENDING_ACTION_ALREADY_RESOLVED_ERROR_CODE,
  PENDING_ACTION_EXPIRED_ERROR_CODE,
  type ApiErrorCode,
} from '../apiErrorCodes';
import { ApiErrorSchema } from './chat';

/**
 * Wire schemas for a publish action an API key asked for above its exposure ceiling (`/api/v1/mcp-confirmations`).
 * The key gets `202 needs_confirmation` from the publish route, polls the action here, and its owner approves or
 * denies it from a signed-in browser session.
 */

export const NeedsConfirmationResponseSchema = z.object({
  status: z.literal('needs_confirmation'),
  confirmation_id: z.string().describe('Poll it at `GET /api/v1/mcp-confirmations/{id}`.'),
  confirm_url: z.string().describe('Where the key owner approves or denies the action, signed in.'),
  expires_at: z.string().describe('When the action lapses unanswered (ISO 8601).'),
});

export const NEEDS_CONFIRMATION_202 = {
  description:
    "Above the API key's exposure ceiling, and for every unpublish: nothing was done yet. The action waits for its " +
    'owner to approve it at `confirm_url`; poll `GET /api/v1/mcp-confirmations/{id}` for the outcome.',
  schema: NeedsConfirmationResponseSchema,
} as const;

// Any non-empty id: a malformed one names no action, so it is a 404 like a missing one (CONVENTIONS.md).
export const McpConfirmationParamSchema = z.object({ id: z.string().min(1) });

export const MCP_CONFIRMATION_STATUSES = [
  'pending',
  'executing',
  'approved',
  'failed',
  'declined',
  'expired',
  'withdrawn',
] as const;

export const McpConfirmationResourceSchema = z.object({
  id: z.string(),
  status: z.enum(MCP_CONFIRMATION_STATUSES),
  operation: z
    .string()
    .describe(
      'The action that waits, e.g. `updateSettings`, `finalize`, `unpublish`, `deleteSession` (a notebook), ' +
        '`startAgentExecution` (an agent run that names outbound tools; its `result` carries `execution_id`), ' +
        '`deleteFunction` (a function), or `addDataLakeFile` (a file added to a shared data lake; its `result` ' +
        'carries `lake_id`, `file_id`, `file_count` and `total_size_bytes`).'
    ),
  public_id: z.string().nullable(),
  summary: z
    .object({
      title: z.string().optional(),
      subject: z.string().optional().describe('With `addDataLakeFile`: the name of the file the action adds.'),
      from: z.string().optional(),
      to: z.string(),
      to_organization: z
        .string()
        .optional()
        .describe('With `to: organization` on a page: the name of the organization the page is shared with.'),
      from_organization: z
        .string()
        .optional()
        .describe('With `to_organization`: the organization the page was shared with before, when it changes.'),
    })
    .describe(
      'The page (or notebook, function or data lake) and the audience the action opens it to; `private` for a delete.'
    ),
  expires_at: z.string(),
  result: z.record(z.string(), z.unknown()).optional().describe('With `approved`: what the action produced.'),
  error_code: z
    .string()
    .optional()
    .describe(
      'With `failed`: the machine-readable reason, e.g. `credential_revoked` (the key can no longer act), ' +
        '`confirmation_stale` (the page changed after it was confirmed), `outcome_unknown` (the run was ' +
        'interrupted and may or may not have taken effect), or the `errorCode` the publish route would return.'
    ),
  error: z.string().optional().describe('With `failed`: why the approved action did not run, for a person.'),
});
export type McpConfirmationResource = z.infer<typeof McpConfirmationResourceSchema>;

export const MCP_CONFIRMATION_ERROR_CODES = [
  PENDING_ACTION_EXPIRED_ERROR_CODE,
  PENDING_ACTION_ALREADY_RESOLVED_ERROR_CODE,
] as const satisfies readonly ApiErrorCode[];

export const McpConfirmationErrorSchema = ApiErrorSchema.extend({
  errorCode: z.enum(MCP_CONFIRMATION_ERROR_CODES).optional(),
  status: z
    .enum(MCP_CONFIRMATION_STATUSES)
    .optional()
    .describe('With `action_already_resolved`: the status the action already has.'),
});
