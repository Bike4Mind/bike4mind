/**
 * Classifies a hosted MCP `tools/call` answer for its ApiKeyUsageLog row (mcpOutcome, mcpErrorCause, mcpPage), which
 * packages/scripts report:mcp-usage reads. A tool failure is a JSON-RPC 200, so the status code alone cannot say.
 */
import type { McpCallOutcome, McpErrorCause } from '@bike4mind/common';
import { parseLiveArtifactRef, type TransportRequest } from '@bike4mind/mcp-server';

/** A route the call dispatched that answered >= 400, or `aborted` when the dispatch threw at the wait budget. */
export type DispatchFailure = { status: number; json?: unknown } | { aborted: true };

/** What the call's dispatches said: the failure still standing at the end, and the last page a dispatch named. */
export interface DispatchTrace {
  failure?: DispatchFailure;
  page?: string;
}

export interface CallUsage {
  outcome: McpCallOutcome;
  cause?: McpErrorCause;
  page?: string;
}

const hasKey = (value: unknown, key: string): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && key in value;

/**
 * Folds one dispatch into `trace`. `answer` is null when the dispatch threw. An answer below 400 clears the failure:
 * job pollers retry through 429s and 5xxs, so only the failure nothing recovered from names the cause.
 */
export function traceDispatch(
  trace: DispatchTrace,
  request: TransportRequest,
  answer: { status: number; json?: unknown } | null
): void {
  const publicId = request.params?.public_id ?? request.query?.public_id;
  if (typeof publicId === 'string' && publicId) trace.page = publicId;
  if (!answer) trace.failure = { aborted: true };
  else trace.failure = answer.status >= 400 ? { status: answer.status, json: answer.json } : undefined;
}

export function causeOf(failure: DispatchFailure): McpErrorCause {
  if ('aborted' in failure) return 'upstream';
  const { status, json } = failure;
  // The host gate names the scopes; an add-on route's own refusal says `code: missing_scope` (mcp-server bob/shared.ts).
  const scopeRefusal =
    hasKey(json, 'required_scopes') ||
    hasKey(json, 'also_required_scopes') ||
    (hasKey(json, 'code') && json.code === 'missing_scope');
  if (status === 403 && scopeRefusal) return 'missing_scope';
  if (status === 401 || status === 403) return 'unauthorized';
  if (status === 404 || status === 410) return 'not_found';
  if (status === 409 || status === 412) return 'conflict';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'upstream';
  return 'invalid';
}

/**
 * The page a live-artifact call acted on: the answer's public_id, else the last public id a dispatch named (a /p/ URL
 * resolves there, and a needs_confirmation answer carries no result), else a public id given as `page`.
 */
function pageOf(args: unknown, structured: unknown, dispatched?: string): string | undefined {
  const result = hasKey(structured, 'result') ? structured.result : undefined;
  if (hasKey(result, 'public_id') && typeof result.public_id === 'string') return result.public_id;
  if (dispatched) return dispatched;
  const page = hasKey(args, 'page') ? args.page : undefined;
  const ref = typeof page === 'string' ? parseLiveArtifactRef(page) : null;
  return ref?.kind === 'publicId' ? ref.value : undefined;
}

/**
 * `body` is the JSON-RPC answer the route sends; `trace` what the call's dispatches said. `liveArtifact` gates the
 * page lookup to the live_artifacts toolset. `scopeHidden` marks a tool the key's scopes hide: the SDK answers it as
 * an unknown tool (a JSON-RPC error or a tool error) with no dispatch behind it, so the cause is the missing scope.
 */
export function classifyToolCall(
  body: string,
  {
    args,
    trace = {},
    liveArtifact,
    scopeHidden = false,
  }: { args: unknown; trace?: DispatchTrace; liveArtifact: boolean; scopeHidden?: boolean }
): CallUsage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { outcome: 'protocol_error', cause: 'invalid' };
  }
  if (!hasKey(parsed, 'result')) return { outcome: 'protocol_error', cause: scopeHidden ? 'missing_scope' : 'invalid' };
  const result = parsed.result;
  const structured = hasKey(result, 'structuredContent') ? result.structuredContent : undefined;
  const page = liveArtifact ? pageOf(args, structured, trace.page) : undefined;
  const withPage = <T extends CallUsage>(usage: T): T => (page ? { ...usage, page } : usage);

  if (hasKey(result, 'isError') && result.isError === true) {
    if (scopeHidden) return withPage({ outcome: 'tool_error', cause: 'missing_scope' });
    return withPage({ outcome: 'tool_error', cause: trace.failure ? causeOf(trace.failure) : 'tool_refusal' });
  }
  // A Tasks-era client gets a task handle in place of the pending envelope (mcp-server jobs/tasks.ts).
  if (hasKey(result, 'resultType') && result.resultType === 'task') return withPage({ outcome: 'pending' });
  const status = hasKey(structured, 'status') ? structured.status : undefined;
  if (status === 'needs_confirmation' || status === 'pending') return withPage({ outcome: status });
  return withPage({ outcome: 'ok' });
}
