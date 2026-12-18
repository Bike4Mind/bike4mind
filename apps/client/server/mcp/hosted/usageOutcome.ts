/**
 * Classifies a hosted MCP `tools/call` answer for its ApiKeyUsageLog row (mcpOutcome, mcpErrorCause, mcpPage), which
 * packages/scripts report:mcp-usage reads. A tool failure is a JSON-RPC 200, so the status code alone cannot say.
 */
import type { McpCallOutcome, McpErrorCause } from '@bike4mind/common';
import { parseLiveArtifactRef } from '@bike4mind/mcp-server';

/** A route the call dispatched that answered >= 400. */
export interface DispatchFailure {
  status: number;
  json?: unknown;
}

export interface CallUsage {
  outcome: McpCallOutcome;
  cause?: McpErrorCause;
  page?: string;
}

const hasKey = (value: unknown, key: string): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && key in value;

export function causeOf({ status, json }: DispatchFailure): McpErrorCause {
  if (status === 403 && hasKey(json, 'required_scopes')) return 'missing_scope';
  if (status === 401 || status === 403) return 'unauthorized';
  if (status === 404 || status === 410) return 'not_found';
  if (status === 409 || status === 412) return 'conflict';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'upstream';
  return 'invalid';
}

/** The page a live-artifact call acted on: the answer's public_id, else a public id given as `page`. */
function pageOf(args: unknown, structured: unknown): string | undefined {
  const result = hasKey(structured, 'result') ? structured.result : undefined;
  if (hasKey(result, 'public_id') && typeof result.public_id === 'string') return result.public_id;
  const page = hasKey(args, 'page') ? args.page : undefined;
  const ref = typeof page === 'string' ? parseLiveArtifactRef(page) : null;
  return ref?.kind === 'publicId' ? ref.value : undefined;
}

/**
 * `body` is the JSON-RPC answer the route sends; `lastFailure` the last failing route the call dispatched, which names
 * the cause of a tool error. `liveArtifact` gates the page lookup to the live_artifacts toolset.
 */
export function classifyToolCall(
  body: string,
  { args, lastFailure, liveArtifact }: { args: unknown; lastFailure?: DispatchFailure; liveArtifact: boolean }
): CallUsage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { outcome: 'protocol_error', cause: 'invalid' };
  }
  if (!hasKey(parsed, 'result')) return { outcome: 'protocol_error', cause: 'invalid' };
  const result = parsed.result;
  const structured = hasKey(result, 'structuredContent') ? result.structuredContent : undefined;
  const page = liveArtifact ? pageOf(args, structured) : undefined;
  const withPage = <T extends CallUsage>(usage: T): T => (page ? { ...usage, page } : usage);

  if (hasKey(result, 'isError') && result.isError === true) {
    return withPage({ outcome: 'tool_error', cause: lastFailure ? causeOf(lastFailure) : 'tool_refusal' });
  }
  const status = hasKey(structured, 'status') ? structured.status : undefined;
  if (status === 'needs_confirmation' || status === 'pending') return withPage({ outcome: status });
  return withPage({ outcome: 'ok' });
}
