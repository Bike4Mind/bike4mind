import type { CallToolResult } from '@modelcontextprotocol/server';
import type { ToolContext } from './context';
import type { JobStatus } from './jobs/types';
import { rateLimitMessage } from './rateLimit';
import { fail, ok, pending, type ResourceLink } from './results';
import type { TransportResponse } from './transport/types';

const CREDIT_CODES = new Set(['insufficient_credits', 'run_budget_exhausted']);

/**
 * The billing or spend-freeze fix for an error code, else null. Shared by start refusals and by work that fails on
 * the same codes after it was accepted (a chat turn's quest `errorCode`).
 */
export function billingRefusal(code: string | null, baseUrl: string, what: string): string | null {
  const base = baseUrl.replace(/\/+$/, '');
  if (code && CREDIT_CODES.has(code))
    return `Not enough credits to ${what}. The user can add credits at ${base}; then try again.`;
  if (code === 'spend_frozen')
    return `Spending is paused on this account, so it cannot ${what}. The user should contact support at ${base}.`;
  return null;
}

/**
 * The fix a model can act on when a credit-spending route refuses a start: ApiErrorSchema's `error` and `errorCode`
 * (@bike4mind/common), with the billing and spend-freeze cases spelled out.
 */
export function startRefusal(res: TransportResponse, ctx: ToolContext, what: string): CallToolResult {
  const body = (res.json ?? {}) as { error?: unknown; errorCode?: unknown };
  const code = typeof body.errorCode === 'string' ? body.errorCode : null;
  // The wrappers below add the closing period, so drop the server's own.
  const message = typeof body.error === 'string' && body.error ? body.error.replace(/\.+$/, '') : null;
  const billing = billingRefusal(code, ctx.baseUrl, what);
  if (billing) return fail(billing);
  if (res.status === 429) return fail(rateLimitMessage(res));
  if (res.status === 401 || (res.status === 403 && !code))
    return fail(`This key cannot ${what}: ${message?.replace(/\.$/, '') ?? `HTTP ${res.status}`}.`);
  const detail = message ?? `HTTP ${res.status}`;
  return fail(`Could not ${what}: ${detail}${code ? ` (${code})` : ''}.`);
}

/** The tool result for a job started inline: its outcome when it settled within the wait, else the job to wait on. */
export function settleInline(job: string, status: JobStatus, pendingResult: unknown, links?: ResourceLink[]) {
  if (status.state === 'done') return ok(status.result, links);
  if (status.state === 'failed') return fail(status.error ?? 'The job failed.');
  if (status.state === 'cancelled') return fail('The job was cancelled.');
  return pending(job, pendingResult);
}

/** Wait time left for an inline poll after the start call, keeping a margin under the transport's wait cap. */
export const inlineBudgetMs = (budgetSeconds: number, startedAt: number) =>
  budgetSeconds * 1000 - (Date.now() - startedAt) - 2000;
