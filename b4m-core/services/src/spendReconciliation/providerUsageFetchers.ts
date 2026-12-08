/**
 * Fetch hourly token usage per model from provider admin usage APIs.
 *
 * Unlike providerSpendFetchers.ts (daily billed cost), these report tokens per model in hourly
 * buckets within minutes of the call, so a spend signal can be derived the same hour. Every page goes
 * through fetchSpendJson (spendFetchRetry.ts), which retries timeouts, network errors, 5xx and 429
 * until one deadline shared by all pages; a read that still fails throws, so the caller can tell a
 * failed read from an idle hour.
 *
 * With a scope (providerSpendScope.ts) the report is also grouped by the scoped dimensions and every
 * row is tagged `inScope`, so one read yields both the scoped and the organization-wide usage.
 */

import {
  anthropicRowInScope,
  openAIRowInScope,
  type AnthropicSpendScope,
  type OpenAISpendScope,
} from './providerSpendScope';
import { fetchSpendJson, type ProviderSpendFetchOptions } from './spendFetchRetry';

/** Used when the caller gives no deadline (ms); the hourly poller always passes its own. */
const DEFAULT_USAGE_DEADLINE_MS = 90_000;

/** Upper bound on pages for one window; an hourly window grouped by model needs one or two. */
const MAX_PAGES = 20;

/** One model's token usage in one hourly bucket. `inputTokens` excludes cache reads and writes. */
export interface ProviderHourlyUsage {
  bucketStart: Date;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** False for usage outside the configured scope; always true without one. */
  inScope: boolean;
}

export interface ProviderUsageFetchOptions extends ProviderSpendFetchOptions {
  fetchFn?: typeof fetch;
}

// -- Anthropic Admin API ------------------------------------------------

/**
 * Anthropic Usage Report: GET /v1/organizations/usage_report/messages
 * Requires an Admin API key. Cache writes are the 5-minute plus 1-hour ephemeral creations.
 */
export async function fetchAnthropicHourlyUsage(
  adminApiKey: string,
  startIso: string,
  endIso: string,
  scope?: AnthropicSpendScope,
  options: ProviderUsageFetchOptions = {}
): Promise<ProviderHourlyUsage[]> {
  const { fetchFn, requestOptions } = resolveFetchOptions(options);
  const rows: ProviderHourlyUsage[] = [];
  let page: string | undefined;
  let pages = 0;

  do {
    if (++pages > MAX_PAGES) throw new Error(`Anthropic usage: exceeded ${MAX_PAGES} page limit (stuck cursor?)`);
    const url = new URL('https://api.anthropic.com/v1/organizations/usage_report/messages');
    url.searchParams.set('starting_at', startIso);
    url.searchParams.set('ending_at', endIso);
    url.searchParams.set('bucket_width', '1h');
    url.searchParams.append('group_by[]', 'model');
    if (scope?.workspaceIds) url.searchParams.append('group_by[]', 'workspace_id');
    if (scope?.apiKeyIds) url.searchParams.append('group_by[]', 'api_key_id');
    url.searchParams.set('limit', '168');
    if (page) url.searchParams.set('page', page);

    const data = await fetchSpendJson<AnthropicUsageResponse>(
      'Anthropic',
      url.toString(),
      { headers: { 'x-api-key': adminApiKey, 'anthropic-version': '2023-06-01' } },
      fetchFn,
      requestOptions
    );

    for (const bucket of data.data ?? []) {
      const bucketStart = new Date(bucket.starting_at ?? startIso);
      for (const item of bucket.results ?? []) {
        rows.push({
          bucketStart,
          model: typeof item.model === 'string' && item.model ? item.model : 'unknown',
          inputTokens: count(item.uncached_input_tokens),
          outputTokens: count(item.output_tokens),
          cacheReadTokens: count(item.cache_read_input_tokens),
          cacheWriteTokens:
            count(item.cache_creation?.ephemeral_5m_input_tokens) +
            count(item.cache_creation?.ephemeral_1h_input_tokens),
          inScope: anthropicRowInScope(scope, item),
        });
      }
    }

    page = data.has_more && data.next_page ? data.next_page : undefined;
  } while (page);

  return rows;
}

interface AnthropicUsageItem {
  model?: unknown;
  workspace_id?: unknown;
  api_key_id?: unknown;
  uncached_input_tokens?: unknown;
  cache_creation?: { ephemeral_5m_input_tokens?: unknown; ephemeral_1h_input_tokens?: unknown };
  cache_read_input_tokens?: unknown;
  output_tokens?: unknown;
}

interface AnthropicUsageResponse {
  data?: Array<{ starting_at?: string; ending_at?: string; results?: AnthropicUsageItem[] }>;
  has_more?: boolean;
  next_page?: string | null;
}

// -- OpenAI Usage API ---------------------------------------------------

/**
 * OpenAI: GET /v1/organization/usage/completions
 * Requires an admin API key. `input_tokens` includes cached reads, so they are subtracted here.
 */
export async function fetchOpenAIHourlyUsage(
  adminApiKey: string,
  startUnix: number,
  endUnix: number,
  scope?: OpenAISpendScope,
  options: ProviderUsageFetchOptions = {}
): Promise<ProviderHourlyUsage[]> {
  const { fetchFn, requestOptions } = resolveFetchOptions(options);
  const rows: ProviderHourlyUsage[] = [];
  let page: string | undefined;
  let pages = 0;

  do {
    if (++pages > MAX_PAGES) throw new Error(`OpenAI usage: exceeded ${MAX_PAGES} page limit (stuck cursor?)`);
    const url = new URL('https://api.openai.com/v1/organization/usage/completions');
    url.searchParams.set('start_time', String(startUnix));
    url.searchParams.set('end_time', String(endUnix));
    url.searchParams.set('bucket_width', '1h');
    url.searchParams.append('group_by[]', 'model');
    if (scope?.projectIds) url.searchParams.append('group_by[]', 'project_id');
    if (scope?.apiKeyIds) url.searchParams.append('group_by[]', 'api_key_id');
    url.searchParams.set('limit', '168');
    if (page) url.searchParams.set('page', page);

    const data = await fetchSpendJson<OpenAIUsageResponse>(
      'OpenAI',
      url.toString(),
      { headers: { Authorization: `Bearer ${adminApiKey}` } },
      fetchFn,
      requestOptions
    );

    for (const bucket of data.data ?? []) {
      const bucketStart = new Date((bucket.start_time ?? startUnix) * 1000);
      for (const item of bucket.results ?? []) {
        const input = count(item.input_tokens);
        const cached = Math.min(count(item.input_cached_tokens), input);
        rows.push({
          bucketStart,
          model: typeof item.model === 'string' && item.model ? item.model : 'unknown',
          inputTokens: input - cached,
          outputTokens: count(item.output_tokens),
          cacheReadTokens: cached,
          cacheWriteTokens: 0,
          inScope: openAIRowInScope(scope, item),
        });
      }
    }

    page = data.has_more && data.next_page ? data.next_page : undefined;
  } while (page);

  return rows;
}

interface OpenAIUsageItem {
  model?: unknown;
  project_id?: unknown;
  api_key_id?: unknown;
  input_tokens?: unknown;
  input_cached_tokens?: unknown;
  output_tokens?: unknown;
}

interface OpenAIUsageResponse {
  data?: Array<{ start_time?: number; end_time?: number; results?: OpenAIUsageItem[] }>;
  has_more?: boolean;
  next_page?: string | null;
}

// -- Helpers ------------------------------------------------------------

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Fixes the deadline once per read, so every page and every retry share it. */
function resolveFetchOptions({ fetchFn, deadlineMs, onDiagnostic }: ProviderUsageFetchOptions): {
  fetchFn: typeof fetch;
  requestOptions: ProviderSpendFetchOptions;
} {
  return {
    fetchFn: fetchFn ?? fetch,
    requestOptions: { deadlineMs: deadlineMs ?? Date.now() + DEFAULT_USAGE_DEADLINE_MS, onDiagnostic },
  };
}
